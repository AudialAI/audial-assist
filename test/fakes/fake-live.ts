// A stand-in for Live's Audial control surface: newline-delimited JSON over TCP with the hello/token handshake,
// request/response by id, and pushed {"event":"state"} lines to connections that subscribed.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

type Handler = (args: any, conn: Conn) => any;
interface Conn { sock: net.Socket; authed: boolean; client?: string; subscribed: boolean }

export class FakeLive {
  server: net.Server | null = null;
  port = 0;
  token = crypto.randomBytes(12).toString("hex");
  conns = new Set<Conn>();
  calls: { op: string; args: any; client?: string }[] = [];
  data: Record<string, unknown> = {};
  /** The set mirror: lines the next mirror.changes reports (what "the producer" changed by hand), then clears. */
  mirrorLines: string[] = [];
  /** Lines mirror.turn_end finds (the producer's edits while the assistant worked), and those kept for the next message. */
  duringAtTurnEnd: string[] = [];
  mirrorDuring: string[] = [];
  /** The control surface's version, and the one dev.reload brings (null: the reload doesn't take). */
  scriptVersion: string | null = null; // null: dev.stats says nothing, so the app leaves the control surface alone
  reloadsTo: string | null = null;
  state: any = {
    tempo: 120, playing: false, position: null, signature: [4, 4], file_path: "", name: "", set_id: null,
    selected_track: null, detail_clip: null, turn: { open: null, last: null },
  };
  handlers: Record<string, Handler> = {};
  silent = new Set<string>(); // ops this fake never answers
  turnSeq = 0;
  /** The arrangement for the Align picker: tracks by index (track.info / clip.info answer from it). */
  tracks: { ref: number; name: string; kind: "audio" | "midi" | "group"; clips: [number, number][]; clipNames?: string[] }[] = [];
  /** The set as undo.apply finds it: each value by "<track name>/<path>", the place a recorded change names. One that
   * isn't here can't be found (a conflict Undo anyway can't override). */
  values: Record<string, unknown> = {};
  /** What undo.kept lists (Assist's muted tracks and switched-off devices); undo.purge_kept removes from it. */
  kept: { tracks: any[]; devices: any[] } = { tracks: [], devices: [] };
  /** The next undo.apply puts the values back, then fails with this (PARTLY, NOT_RECORDED: Live stopped or couldn't read). */
  applyFails: { code: string; message: string; data?: unknown } | null = null;

  constructor(public sessionFile: string) {
    this.handlers = {
      ping: () => ({ pong: true }),
      "events.subscribe": (_a, c) => { c.subscribed = true; return this.state; },
      "turn.config": (a) => ({ auto: !!a.auto, open: null, last: this.state.turn.last }),
      "turn.end": () => {
        const id = this.state.turn.open;
        if (!id) return { id: null, changed: false, writes: 0 };
        this.state.turn = { open: null, last: { id, changed: true, undone: false } };
        this.push();
        return { id, changed: true, writes: 1 };
      },
      "turn.undo": (a) => {
        const last = this.state.turn.last;
        if (!last || last.id !== a.id || last.undone) throw { code: "NO_TURN", message: "only the latest turn" };
        last.undone = true;
        return { id: a.id, undone: true };
      },
      "set.ident": (a) => {
        if (!this.state.set_id && a.create) { this.state.set_id = crypto.randomBytes(6).toString("hex"); this.push(); }
        return { set_id: this.state.set_id, file_path: this.state.file_path, name: this.state.name };
      },
      "lom.call": (a) => {
        if (a.method === "set_data") { this.data[a.args[0]] = a.args[1]; return null; }
        if (a.method === "get_data") return this.data[a.args[0]] ?? a.args[1] ?? null;
        return null;
      },
      "dev.reload": () => { if (this.reloadsTo) this.scriptVersion = this.reloadsTo; return { reloading: true }; },
      "dev.stats": () => ({ script_version: this.scriptVersion }),
      // around an undo (hold, keep) what is kept to be said stays, as ops_mirror.py does
      "mirror.mark": (a) => { if (!a.hold && !a.keep) this.mirrorDuring = []; return { version: 0, tracks: 0 }; },
      "mirror.turn_end": () => {
        this.mirrorDuring = [...this.mirrorDuring, ...this.duringAtTurnEnd];
        this.duringAtTurnEnd = [];
        return { during: this.mirrorDuring, version: 0 };
      },
      "mirror.changes": () => {
        const lines = this.mirrorLines;
        this.mirrorLines = [];
        return { baseline: true, lines, during: this.mirrorDuring, count: lines.length, version: 0, read_id: 1 };
      },
      "mirror.accept": () => { this.mirrorDuring = []; return { accepted: true, version: 0 }; },
      "track.info": (a) => this.trackInfo(a.track),
      "clip.info": (a) => {
        const ref = a.clip?.$obj;
        for (const t of this.tracks) {
          const j = t.clips.findIndex((_c, k) => t.ref * 100 + k === ref);
          if (j >= 0) return { ref, name: t.clipNames?.[j] ?? "clip", is_midi_clip: t.kind === "midi", is_arrangement_clip: true, start_time: t.clips[j][0], end_time: t.clips[j][1] };
        }
        throw { code: "NOT_FOUND", message: "no clip" };
      },
      "context.get": () => ({ ...this.state, clip_notes: null }),
      "undo.begin": (a) => ({ action: a.action }),
      "undo.end": () => ({ changes: [], units: 0, untracked: 0 }),
      "undo.apply": (a) => this.undoApply(a),
      "undo.kept": () => this.kept,
      "undo.purge_kept": (a) => {
        const same = (x: any) => (y: any) => JSON.stringify(x) === JSON.stringify(y);
        const out = { removed: [] as any[], gone: [] as any[] };
        for (const x of a.items ?? []) {
          const list = "device" in x ? this.kept.devices : this.kept.tracks;
          const i = list.findIndex(same(x));
          if (i >= 0) { list.splice(i, 1); out.removed.push(x); } else out.gone.push(x);
        }
        return out;
      },
      batch: (a) => ({
        steps: Object.fromEntries((a.steps as any[]).map((s, i) => {
          let r: unknown = null;
          if (s.op === "track.info") { try { r = this.trackInfo(s.args.track); } catch { r = null; } }
          return [String(s.id ?? i), r];
        })),
      }),
    };
  }

  /** Live's undo.apply for set changes: each value must be as Assist left it (else a conflict, which only force
   * overrides), then goes back, newest first. The reply is the undo's own changes, so applying those is Redo. */
  private undoApply(a: any): any {
    const changes: any[] = a.changes ?? [];
    const key = (c: any) => `${c.at?.track?.name}/${c.path}`;
    const what = (c: any) => `${c.at?.track?.name}: ${c.path === "mixer_device.volume.value" ? "volume" : c.path}`;
    const conflicts = changes.flatMap((c) => {
      if (!(key(c) in this.values)) return [{ what: what(c), why: "Assist can't find it now, so it can't put it back.", forceable: false, path: c.path }];
      const now = this.values[key(c)];
      return now === c.after ? [] : [{ what: what(c), why: `it's ${now} now, not ${c.after} as Assist left it`, forceable: true, path: c.path }];
    });
    const forceable = conflicts.every((c) => c.forceable);
    if (conflicts.length && (!forceable || a.check || !a.force)) {
      throw { code: "CHANGED", message: "What this would undo changed since, so nothing was undone.", data: { conflicts, forceable } };
    }
    if (a.check) return { ok: true, changes: null };
    const out = [...changes].reverse().map((c) => {
      const now = this.values[key(c)];
      this.values[key(c)] = c.before;
      return { ...c, before: now, after: c.before };
    });
    const fails = this.applyFails;
    this.applyFails = null;
    if (fails) throw fails;
    return { ok: true, changes: out };
  }

  private trackInfo(i: number): any {
    const t = this.tracks[i];
    if (!t) throw { code: "NOT_FOUND", message: "no track" };
    return { ref: t.ref, name: t.name, kind: t.kind, index: i,
      arrangement_clips: t.clips.map(([start, end], k) => ({ index: k, ref: t.ref * 100 + k, name: "clip", start, end })) };
  }

  async start(port = 0): Promise<void> {
    this.server = net.createServer((sock) => this.onConn(sock));
    await new Promise<void>((r) => this.server!.listen(port, "127.0.0.1", r));
    this.port = (this.server.address() as net.AddressInfo).port;
    fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true });
    fs.writeFileSync(this.sessionFile, JSON.stringify({ port: this.port, token: this.token, pid: process.pid }));
  }

  async stop(): Promise<void> {
    for (const c of this.conns) c.sock.destroy();
    this.conns.clear();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
    try { fs.unlinkSync(this.sessionFile); } catch { /* gone */ }
  }

  /** Live restarting: new port and token. */
  async restart(): Promise<void> {
    await this.stop();
    this.token = crypto.randomBytes(12).toString("hex");
    await this.start();
  }

  setState(patch: any): void {
    this.state = { ...this.state, ...patch };
    this.push();
  }

  push(): void {
    for (const c of this.conns) if (c.subscribed) c.sock.write(JSON.stringify({ event: "state", data: this.state }) + "\n");
  }

  subscribers(): number {
    return [...this.conns].filter((c) => c.subscribed).length;
  }

  private onConn(sock: net.Socket): void {
    const c: Conn = { sock, authed: false, subscribed: false };
    this.conns.add(c);
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this.onMsg(c, JSON.parse(line));
      }
    });
    sock.on("close", () => this.conns.delete(c));
    sock.on("error", () => this.conns.delete(c));
  }

  private onMsg(c: Conn, msg: any): void {
    const reply = (m: any) => c.sock.write(JSON.stringify({ id: msg.id, ...m }) + "\n");
    if (!c.authed) {
      if (msg.op !== "hello" || msg.args?.token !== this.token) { reply({ ok: false, error: { code: "AUTH", message: "bad token" } }); c.sock.end(); return; }
      c.authed = true;
      c.client = msg.args.client;
      reply({ ok: true, result: { script_version: "0.1.0", live_version: "12.4.16", features: {} } });
      return;
    }
    this.calls.push({ op: msg.op, args: msg.args, client: c.client });
    if (this.silent.has(msg.op)) return;
    const h = this.handlers[msg.op];
    if (!h) { reply({ ok: false, error: { code: "UNKNOWN_OP", message: `unknown op ${msg.op}` } }); return; }
    try {
      reply({ ok: true, result: h(msg.args || {}, c) });
    } catch (e: any) {
      reply({ ok: false, error: { code: e.code ?? "LIVE_ERROR", message: e.message ?? String(e), data: e.data } });
    }
  }
}
