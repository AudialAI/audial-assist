// The app's own connection to Live's Audial control surface: state events, turn control and the set's data.
// It reconnects by itself (Live closed, restarted with a new port and token, or the surface switched off).
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { AgentId, CardTarget, LiveState } from "../../shared/types";

export class LiveCallError extends Error {
  constructor(public code: string, message: string, public data?: unknown) {
    super(message);
  }
}

interface Pending { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

const CHATS_KEY = "audial.chats";

export class LiveConnection extends EventEmitter {
  state: LiveState = { connected: false };
  /** What the last Live to connect said about itself at hello (kept after it goes away, for Report a problem). */
  seen: { liveVersion: string | null; surfaceVersion: string | null } = { liveVersion: null, surfaceVersion: null };
  private sock: net.Socket | null = null;
  private buf = "";
  private ids = 1;
  private pending = new Map<number, Pending>();
  private running = false;
  private retry: NodeJS.Timeout | null = null;
  private identing = false;
  private lastSet: string | null = null;
  /** A hash of the last Live session's token (never the token): a new one means Live restarted. */
  private lastToken: string | null = null;
  private tokenFile?: string;
  private sessionFile: string;
  private retryMs: number;

  /** `tokenFile`: where the app remembers which Live session it last saw, so a Live restarted while the app was
   * closed is noticed too (track ids and undo turns belong to one Live session). */
  constructor(opts: { sessionFile: string; retryMs?: number; tokenFile?: string }) {
    super();
    this.sessionFile = opts.sessionFile;
    this.retryMs = opts.retryMs ?? 1000;
    this.tokenFile = opts.tokenFile;
    if (this.tokenFile) {
      try { this.lastToken = fs.readFileSync(this.tokenFile, "utf8").trim() || null; } catch { /* first launch */ }
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  stop(): void {
    this.running = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.sock?.destroy();
  }

  private schedule(): void {
    if (!this.running || this.retry) return;
    this.retry = setTimeout(() => { this.retry = null; void this.connect(); }, this.retryMs);
  }

  private readSession(): { port: number; token: string } | null {
    try {
      const s = JSON.parse(fs.readFileSync(this.sessionFile, "utf8"));
      if (s.pid) process.kill(Number(s.pid), 0); // throws if Live isn't running
      return typeof s.port === "number" && typeof s.token === "string" ? s : null;
    } catch {
      return null;
    }
  }

  private async connect(): Promise<void> {
    if (!this.running || this.sock) return;
    const s = this.readSession();
    if (!s) { this.setDisconnected(); this.schedule(); return; }
    const sock = net.connect({ host: "127.0.0.1", port: s.port });
    sock.setNoDelay(true);
    this.sock = sock;
    this.buf = "";
    sock.on("data", (d: Buffer | string) => this.onData(typeof d === "string" ? Buffer.from(d) : d));
    sock.on("error", () => { /* close follows */ });
    sock.on("close", () => {
      if (this.sock === sock) this.sock = null;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new LiveCallError("NOT_RUNNING", "Live closed the connection")); }
      this.pending.clear();
      this.setDisconnected();
      this.schedule();
    });
    try {
      await new Promise<void>((resolve, reject) => { sock.once("connect", resolve); sock.once("error", reject); });
      const hello = await this.send("hello", { token: s.token, client: "audial-app" }, 5000);
      const str = (v: unknown) => (typeof v === "string" && v ? v : null);
      this.seen = { liveVersion: str(hello?.live_version), surfaceVersion: str(hello?.script_version) };
      // A new token is a new Live (restarted): its undo history and turn ids start over.
      const seen = crypto.createHash("sha256").update(s.token).digest("hex");
      if (this.lastToken !== null && this.lastToken !== seen) this.emit("live-restarted");
      if (this.lastToken !== seen && this.tokenFile) {
        try {
          fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
          fs.writeFileSync(this.tokenFile, seen + "\n", { mode: 0o600 });
        } catch { /* then a restart is noticed only while the app runs */ }
      }
      this.lastToken = seen;
      const st = await this.send("events.subscribe", {}, 5000);
      await this.send("turn.config", { auto: true }, 5000);
      this.state = { ...st, connected: true, liveVersion: hello?.live_version };
      this.emit("state", this.state);
      await this.ensureSetId();
      this.announceSet();
    } catch {
      sock.destroy();
    }
  }

  private setDisconnected(): void {
    const was = this.state.connected;
    this.state = { connected: false };
    this.lastSet = null; // after a reconnect the set is announced again (Live may have opened another one)
    if (was) this.emit("state", this.state);
  }

  private async ensureSetId(): Promise<void> {
    if (this.state.set_id || this.identing) return;
    this.identing = true;
    try {
      const r = await this.send("set.ident", { create: true }, 5000);
      if (r?.set_id && !this.state.set_id) {
        this.state = { ...this.state, set_id: r.set_id };
        this.emit("state", this.state);
      }
    } catch {
      // try again on the next state event
    } finally {
      this.identing = false;
    }
  }

  private announceSet(): void {
    const id = this.state.set_id ?? null;
    if (id && id !== this.lastSet) {
      this.lastSet = id;
      this.emit("set-changed", { setId: id, name: this.state.name ?? "", filePath: this.state.file_path ?? "" });
    }
  }

  private onData(d: Buffer): void {
    this.buf += d.toString("utf8");
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event === "state" && msg.id === undefined) {
        this.state = { ...msg.data, connected: true, liveVersion: this.state.liveVersion };
        this.emit("state", this.state);
        if (!this.state.set_id) void this.ensureSetId();
        else this.announceSet();
        continue;
      }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new LiveCallError(msg.error?.code ?? "LIVE_ERROR", msg.error?.message ?? "Live refused", msg.error?.data));
    }
  }

  private send(op: string, args: object, timeoutMs: number): Promise<any> {
    const sock = this.sock;
    if (!sock || sock.destroyed) return Promise.reject(new LiveCallError("NOT_RUNNING", "Live isn't connected"));
    const id = this.ids++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new LiveCallError("TIMEOUT", `Live didn't answer ${op} in time`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      sock.write(JSON.stringify({ id, op, args }) + "\n");
    });
  }

  call(op: string, args: object = {}, timeoutMs = 30_000): Promise<any> {
    if (!this.state.connected) return Promise.reject(new LiveCallError("NOT_RUNNING", "Live isn't connected"));
    return this.send(op, args, timeoutMs);
  }

  /** Select a card's track or clip in Live (Show in Live). */
  async revealInLive(target: CardTarget): Promise<void> {
    const steps: object[] = [];
    if (target.track !== undefined) {
      steps.push({ op: "lom.set", args: { target: "song_view", props: { selected_track: { track: target.track } } } });
    }
    const c = target.clip;
    if (c) {
      const spec = c.slot !== undefined ? { track: c.track, slot: c.slot } : { track: c.track, at: c.start ?? 0 };
      steps.push({ op: "lom.set", args: { target: "song_view", props: { selected_track: { track: c.track } } } });
      steps.push({ op: "lom.set", args: { target: "song_view", props: { detail_clip: { clip: spec } } } });
      if (c.slot !== undefined) {
        steps.push({ op: "lom.set", args: { target: "song_view", props: { highlighted_clip_slot: { slot: { track: c.track, index: c.slot } } } } });
      }
    }
    if (steps.length) await this.call("batch", { steps, stop_on_error: false });
  }

  async chatsFromSet(): Promise<Partial<Record<AgentId, string>>> {
    const raw = await this.call("lom.call", { target: "song", method: "get_data", args: [CHATS_KEY, null] });
    try {
      const v = typeof raw === "string" ? JSON.parse(raw) : null;
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  }

  async saveChatInSet(agent: AgentId, chatId: string): Promise<void> {
    const chats = await this.chatsFromSet();
    chats[agent] = chatId;
    await this.call("lom.call", { target: "song", method: "set_data", args: [CHATS_KEY, JSON.stringify(chats)] });
  }

  /** New chat: the open set stops naming this assistant's old chat. */
  async forgetChatInSet(agent: AgentId): Promise<void> {
    const chats = await this.chatsFromSet();
    if (!(agent in chats)) return;
    delete chats[agent];
    await this.call("lom.call", { target: "song", method: "set_data", args: [CHATS_KEY, JSON.stringify(chats)] });
  }
}
