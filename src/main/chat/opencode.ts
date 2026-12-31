// OpenCode's chat adapter: runs `opencode serve` (local HTTP + SSE, Basic auth) and turns its events into ChatEvents.
// Every call is made from here; the password never leaves the process.
import { execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { toolLabel, type ChatDecision, type ChatEvent, type ChatInput, type ChatModel } from "../../shared/chat";
import type { LaunchSpec, Speed } from "../../shared/types";
import { ResumeFailedError, type ChatAdapter, type ToolServer } from "./adapter";
import { readSse } from "./sse";
import { clip, imageMime, killTree, onLines, spawnAgent, stopChild } from "./util";

export const START_TIMEOUT_MS = 30_000;
export const RECONNECT_MS = 1000;
export const LISTENING = /listening on http:\/\/127\.0\.0\.1:(\d+)/;
export const CANT_ASK = "The assistant asked for input this app can't show yet.";
/** OpenCode's reasoning variant names, lightest first ("none" turns reasoning off, so Fast never picks it). */
export const VARIANT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export const PID_FILE = "opencode-serve.pid";
const STALE_GRACE_MS = 2000;

/** Removes a pid file, but only while it still holds that pid (a newer server may have written its own). */
export function removePidFile(pidFile: string, pid: number): void {
  try {
    if (Number(fs.readFileSync(pidFile, "utf8").trim()) === pid) fs.rmSync(pidFile, { force: true });
  } catch { /* nothing to remove */ }
}

/** A running process's command line: `ps` on macOS, the process table (through PowerShell) on Windows. */
function commandOf(pid: number): string {
  try {
    if (process.platform !== "win32") return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
    const ps = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  } catch {
    return "";
  }
}

/**
 * Stops a server left over from an earlier run (the app quit without stopping it, or crashed), but only when the
 * pid still names an `opencode serve`: SIGTERM, then SIGKILL after 2 s.
 */
export async function stopStale(pidFile: string): Promise<void> {
  let pid: number;
  try { pid = Number(fs.readFileSync(pidFile, "utf8").trim()); } catch { return; }
  if (!Number.isInteger(pid) || pid <= 1 || !alive(pid)) { removePidFile(pidFile, pid); return; }
  const command = commandOf(pid);
  if (!command || !/opencode/i.test(command) || !/\bserve\b/.test(command)) return;
  if (process.platform === "win32") await killTree(pid); // no SIGTERM there; its children (npm's launcher's program) too
  else { try { process.kill(pid, "SIGTERM"); } catch { return; } }
  for (let i = 0; i < STALE_GRACE_MS / 50 && alive(pid); i++) await sleep(50);
  if (alive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    for (let i = 0; i < 20 && alive(pid); i++) await sleep(50);
  }
  if (!alive(pid)) removePidFile(pidFile, pid);
}

/** At app start: stops every server an earlier run left, for any set (`<agentConfig>/<set id>/opencode-serve.pid`). */
export async function sweepStaleServers(agentConfig: string): Promise<void> {
  let sets: string[];
  try { sets = fs.readdirSync(agentConfig); } catch { return; }
  await Promise.all(sets.map((d) => stopStale(path.join(agentConfig, d, PID_FILE))));
}

export class OpenCodeChat extends EventEmitter implements ChatAdapter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private base = "";
  private auth = "";
  private cwd = "";
  private pidFile: string | null = null;
  private sessionId = "";
  private model: string | null = null;
  private chosen = false;
  private killed = false;
  private exited = false;
  private posted = false;
  private abortAfterPost = false;
  private failStart: ((e: Error) => void) | null = null;
  private running = false;
  private stopped = false;
  private abort = new AbortController();
  private assistantMsgs = new Set<string>();
  private partKinds = new Map<string, "text" | "thinking">();
  private pending = new Set<string>();
  /** Sessions a `task` sub-agent runs in (their parent is ours, or another of these): their questions are ours. */
  private children = new Set<string>();
  private rejected = new Set<string>();
  private speed: Speed = "thorough";
  /** Each model's lightest reasoning variant (null: it has none), read once from the server's provider list. */
  private variants = new Map<string, Promise<string | null>>();

  async start(spec: LaunchSpec, baseEnv: Record<string, string>): Promise<void> {
    this.cwd = spec.cwd;
    this.speed = spec.chat?.speed ?? "thorough";
    const config = spec.env.OPENCODE_CONFIG;
    this.pidFile = config ? path.join(path.dirname(config), PID_FILE) : null;
    if (this.pidFile) await stopStale(this.pidFile);
    if (this.killed) throw new Error("OpenCode was stopped"); // stopped while the old server was being stopped

    const password = randomBytes(16).toString("hex");
    this.auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
    const child = spawnAgent({ ...spec, env: { ...spec.env, OPENCODE_SERVER_PASSWORD: password } }, baseEnv);
    this.child = child;
    if (this.pidFile && child.pid) {
      try { fs.writeFileSync(this.pidFile, String(child.pid)); } catch { /* the server still works without it */ }
    }
    child.stdin.on("error", () => {});
    child.stderr.resume();

    child.on("exit", (code) => this.onExit(code));

    // One deadline, a failed spawn, an exit or a kill all end start() with an Error, wherever it is waiting.
    let timer: NodeJS.Timeout | undefined;
    const dead = new Promise<never>((_, reject) => {
      this.failStart = reject;
      timer = setTimeout(() => reject(new Error("OpenCode did not start in time")), START_TIMEOUT_MS);
      child.once("error", (e) => reject(e));
      child.once("exit", (code) => reject(new Error(`OpenCode exited (${code}) before it was ready`)));
    });
    dead.catch(() => {});
    const listening = new Promise<number>((resolve) => {
      onLines(child.stdout, (l) => {
        const m = LISTENING.exec(l);
        if (m) resolve(Number(m[1]));
      });
    });
    try {
      const port = await Promise.race([listening, dead]);
      this.base = `http://127.0.0.1:${port}`;
      await Promise.race([this.connect(spec), dead]);
    } catch (e) {
      void this.kill();
      throw e;
    } finally {
      clearTimeout(timer);
      this.failStart = null;
    }
  }

  private async connect(spec: LaunchSpec): Promise<void> {
    await this.openEvents();
    const resumeId = spec.chat?.resumeId;
    // A resumed session goes on with the model it last used (OpenCode's own order): that is the model shown.
    const kept = resumeId ? await this.resume(resumeId) : null;
    const id = resumeId ?? await this.create(spec.chat?.title ?? "");
    this.sessionId = id;
    this.emit("chat-id", id);
    if (kept) this.model = kept;
    else {
      try {
        const cfg = await (await this.call("GET", "/config")).json();
        this.model = typeof cfg.model === "string" ? cfg.model : null;
      } catch { this.model = null; }
    }
    this.emitEvent({ type: "ready", model: this.model });
    void this.checkTools(); // OpenCode has tried its tool servers by now: say which ones didn't start
  }

  /** OpenCode reconnects a server in place; then the servers' state is read again. */
  async reconnectTools(names: string[]): Promise<"done"> {
    for (const n of names) await this.call("POST", `/mcp/${encodeURIComponent(n)}/connect`).catch(() => null);
    await this.checkTools();
    return "done";
  }

  /** `GET /mcp`: { name: { status: "connected" | "failed" | …, error? } }; servers it can't judge yet say nothing. */
  private async checkTools(): Promise<void> {
    let all: Record<string, { status?: string; error?: string }>;
    try {
      const res = await this.call("GET", "/mcp");
      if (!res.ok) return;
      all = await res.json();
    } catch { return; }
    const out: ToolServer[] = [];
    for (const [name, st] of Object.entries(all ?? {})) {
      if (st?.status === "connected") out.push({ name, ok: true });
      else if (st?.status === "failed" || st?.status === "needs_auth") out.push({ name, ok: false, ...(st.error ? { error: clip(String(st.error), 300) } : {}) });
    }
    if (out.length && !this.killed) this.emit("tools", out);
  }

  /** Checks the saved session is still there; returns the model it last used ("provider/model"), if it says. */
  private async resume(id: string): Promise<string | null> {
    const res = await this.call("GET", `/session/${encodeURIComponent(id)}`);
    if (res.status === 404) throw new ResumeFailedError("OpenCode no longer has that chat");
    if (!res.ok) throw new Error(`OpenCode refused the chat (${res.status})`);
    try {
      const m = (await res.json())?.model;
      return typeof m?.providerID === "string" && typeof m?.id === "string" && m.providerID && m.id ? `${m.providerID}/${m.id}` : null;
    } catch { return null; }
  }

  private async create(title: string): Promise<string> {
    const res = await this.call("POST", "/session", { title });
    if (!res.ok) throw new Error(`OpenCode could not start a chat (${res.status})`);
    return (await res.json()).id;
  }

  private call(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const url = `${this.base}${route}${route.includes("?") ? "&" : "?"}directory=${encodeURIComponent(this.cwd)}`;
    return fetch(url, {
      method, signal,
      headers: { Authorization: this.auth, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  /** Opens the event stream and resolves once the server says it is connected; keeps it open, reconnecting if it drops. */
  private openEvents(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let first = true;
      const loop = async () => {
        let reopened = !first;
        for (;;) {
          if (this.killed || this.abort.signal.aborted) { if (first) reject(new Error("OpenCode was stopped")); return; }
          try {
            const res = await this.call("GET", "/event", undefined, this.abort.signal);
            if (!res.ok) throw new Error(`events ${res.status}`);
            await readSse(res, (j) => {
              if (j && j.type === "server.connected") {
                if (first) { first = false; resolve(); }
                if (reopened) { reopened = false; void this.replayPermissions(); }
                return;
              }
              this.onEvent(j);
            }, this.abort.signal);
            if (first) throw new Error("OpenCode closed its event stream before it was ready");
          } catch (e) {
            if (first) { reject(e instanceof Error ? e : new Error(String(e))); return; }
          }
          if (this.killed || this.abort.signal.aborted) { if (first) reject(new Error("OpenCode was stopped")); return; }
          reopened = true;
          await sleep(RECONNECT_MS);
        }
      };
      void loop();
    });
  }

  private async replayPermissions(): Promise<void> {
    try {
      const list = await (await this.call("GET", "/permission")).json();
      if (Array.isArray(list)) for (const p of list) this.onPermission(p);
      const questions = await (await this.call("GET", "/question")).json();
      if (Array.isArray(questions)) for (const q of questions) this.onQuestion(q);
    } catch { /* the next reconnect tries again */ }
  }

  private ours(sessionId: unknown): boolean {
    return typeof sessionId === "string" && (sessionId === this.sessionId || this.children.has(sessionId));
  }

  private emitEvent(e: ChatEvent): void { this.emit("event", e); }

  private onPermission(p: any): void {
    if (!p || !this.ours(p.sessionID) || typeof p.id !== "string") return;
    this.pending.add(p.id);
    const what = p.permission === "bash" ? "Run a command" : toolLabel(String(p.permission ?? ""));
    const patterns: string[] = Array.isArray(p.patterns) ? p.patterns : [];
    this.emitEvent({ type: "permission", id: p.id, title: "Allow: " + what, detail: p.metadata?.command ?? patterns.join(", "), canAlways: true,
      tool: String(p.permission ?? "") });
  }

  /** The question tool has no card here yet: turn it down, so the turn goes on (or ends) instead of hanging. */
  private onQuestion(q: any): void {
    if (!q || !this.ours(q.sessionID) || typeof q.id !== "string" || this.rejected.has(q.id)) return;
    this.rejected.add(q.id);
    this.emitEvent({ type: "error", text: CANT_ASK });
    void this.call("POST", `/question/${encodeURIComponent(q.id)}/reject`).catch(() => {});
  }

  private onEvent(ev: any): void {
    const props = ev?.properties;
    if (!props || typeof ev.type !== "string") return;
    if (ev.type === "session.created" || ev.type === "session.updated") {
      const id = props.info?.id ?? props.sessionID;
      if (typeof id === "string" && this.ours(props.info?.parentID)) this.children.add(id);
      return;
    }
    const sid = props.sessionID ?? props.part?.sessionID ?? props.info?.sessionID;
    // A sub-agent's permission and question requests are ours to answer; the rest of its session isn't drawn.
    if (ev.type === "permission.asked") { this.onPermission(props); return; }
    if (ev.type === "question.asked") { this.onQuestion(props); return; }
    if (ev.type === "permission.replied" && this.ours(sid)) {
      this.pending.delete(props.requestID);
      this.emitEvent({ type: "permission-done", id: props.requestID, status: props.reply === "reject" ? "denied" : "allowed" });
      return;
    }
    if (sid !== this.sessionId) return;
    switch (ev.type) {
      case "message.updated":
        if (props.info?.role === "assistant" && typeof props.info.id === "string") this.assistantMsgs.add(props.info.id);
        break;
      case "message.part.updated": this.onPart(props.part); break;
      case "message.part.delta": {
        const kind = this.partKinds.get(props.partID);
        if (kind && props.field === "text" && typeof props.delta === "string") this.emitEvent({ type: kind, id: props.partID, delta: props.delta });
        break;
      }
      case "session.error":
        if (props.error?.name === "MessageAbortedError") this.stopped = true;
        else this.emitEvent({ type: "error", text: String(props.error?.data?.message ?? "OpenCode reported an error") });
        break;
      case "session.idle":
        this.pending.clear();
        if (this.running) {
          this.running = false;
          const stopped = this.stopped;
          this.stopped = false;
          this.emitEvent({ type: "turn-end", stopped });
        }
        break;
    }
  }

  private onPart(part: any): void {
    if (!part || !this.assistantMsgs.has(part.messageID)) return;
    if (part.type === "text" || part.type === "reasoning") {
      const kind = part.type === "text" ? "text" : "thinking";
      this.partKinds.set(part.id, kind);
      this.emitEvent({ type: kind, id: part.id, text: String(part.text ?? "") });
    } else if (part.type === "tool") {
      const st = part.state ?? {};
      const status = st.status === "completed" ? "done"
        : st.status === "error" ? (String(st.error ?? "").includes("rejected permission") ? "denied" : "error")
        : "running";
      this.emitEvent({
        type: "tool", id: part.callID, name: part.tool,
        title: part.tool === "bash" ? "Run a command" : toolLabel(String(part.tool)),
        detail: toolDetail(st), status, output: st.output,
      });
    }
  }

  private onExit(code: number | null): void {
    this.exited = true;
    this.abort.abort();
    this.pending.clear();
    if (!this.killed && this.running) {
      this.running = false;
      this.emitEvent({ type: "error", text: "The assistant stopped unexpectedly." });
      this.emitEvent({ type: "turn-end", stopped: true });
    }
    this.emit("exit", { code });
  }

  send(input: ChatInput): void {
    void this.sendAsync(input);
  }

  private async sendAsync(input: ChatInput): Promise<void> {
    if (!this.child || this.exited || this.killed) {
      this.emitEvent({ type: "error", text: "The assistant isn't running." });
      return;
    }
    this.running = true;
    this.stopped = false;
    this.posted = false;
    this.abortAfterPost = false;
    try {
      let text = input.text;
      const files: unknown[] = [];
      if (input.images.length) {
        const takesImages = await this.modelTakesImages();
        for (const img of input.images) {
          const mime = imageMime(img);
          if (takesImages && mime) files.push({ type: "file", mime, filename: path.basename(img), url: pathToFileURL(img).href });
          else text += `${text ? "\n" : ""}"${img}"`;
        }
      }
      const body: Record<string, unknown> = { parts: [{ type: "text", text }, ...files] };
      if (this.chosen && this.model) body.model = splitModel(this.model);
      // Fast: the model's lightest reasoning variant, with that model (a variant belongs to one model). Thorough sends
      // none: OpenCode doesn't carry a variant over from earlier messages, so the user's own setting applies.
      const variant = this.speed === "fast" && this.model ? await this.lightestVariant(this.model) : null;
      if (variant && this.model) { body.model = splitModel(this.model); body.variant = variant; }
      const res = await this.call("POST", `/session/${this.sessionId}/prompt_async`, body);
      if (!res.ok) throw new Error(`OpenCode refused the message (${res.status})`);
      this.posted = true;
      if (this.abortAfterPost) { this.abortAfterPost = false; await this.postAbort(); }
    } catch (e) {
      if (this.killed || !this.running) return;
      this.running = false;
      this.emitEvent({ type: "error", text: e instanceof Error ? e.message : String(e) });
      this.emitEvent({ type: "turn-end", stopped: false });
    }
  }

  /** The model's lightest reasoning variant from the server's provider list (only its names are kept), or null. */
  private lightestVariant(model: string): Promise<string | null> {
    let v = this.variants.get(model);
    if (!v) {
      v = (async () => {
        const { providerID, modelID } = splitModel(model);
        const data = await (await this.call("GET", "/provider")).json();
        const entry = (data.all ?? []).find((p: any) => p.id === providerID)?.models?.[modelID];
        const offered = Object.entries(entry?.variants ?? {}).filter(([, o]) => !(o as any)?.disabled).map(([name]) => name);
        return VARIANT_ORDER.find((name) => offered.includes(name)) ?? null;
      })().catch(() => null);
      this.variants.set(model, v);
    }
    return v;
  }

  private async modelTakesImages(): Promise<boolean> {
    if (!this.model) return false;
    try {
      const { providerID, modelID } = splitModel(this.model);
      const data = await (await this.call("GET", "/provider")).json();
      const provider = (data.all ?? []).find((p: any) => p.id === providerID);
      return provider?.models?.[modelID]?.capabilities?.input?.image === true;
    } catch { return false; }
  }

  interrupt(): void {
    if (!this.running) return;
    if (!this.posted) { this.abortAfterPost = true; return; }
    void this.postAbort();
  }

  private async postAbort(): Promise<void> {
    try {
      const res = await this.call("POST", `/session/${this.sessionId}/abort`);
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      if (this.running) this.emitEvent({ type: "error", text: "Couldn't stop the assistant." });
    }
  }

  answer(permissionId: string, decision: ChatDecision, reason?: string): void {
    if (!this.pending.delete(permissionId)) return;
    const body = decision === "deny" ? { reply: "reject", message: reason ?? "The user clicked Deny." } : { reply: decision };
    void this.call("POST", `/permission/${encodeURIComponent(permissionId)}/reply`, body).then(
      (res) => { if (!res.ok) throw new Error(String(res.status)); },
    ).catch(() => {
      if (!this.killed && !this.exited) this.emitEvent({ type: "error", text: "Couldn't send your answer." });
    });
  }

  private requireRunning(): void {
    if (!this.child || this.exited || this.killed) throw new Error("The assistant isn't running.");
  }

  async models(): Promise<ChatModel[]> {
    this.requireRunning();
    const data = await (await this.call("GET", "/config/providers")).json();
    const out: ChatModel[] = [];
    for (const p of data.providers ?? []) {
      const models = Array.isArray(p.models) ? p.models : Object.values(p.models ?? {});
      for (const m of models as any[]) out.push({ id: `${p.id}/${m.id}`, label: `${m.name ?? m.id} (${p.name ?? p.id})` });
    }
    return out;
  }

  async setModel(id: string): Promise<void> {
    this.requireRunning();
    this.model = id;
    this.chosen = true;
    this.emitEvent({ type: "model", model: id });
  }

  /** Taken per message (prompt_async's variant), so it applies from the next one. */
  async setSpeed(speed: Speed): Promise<"applied"> {
    this.speed = speed;
    return "applied";
  }

  /** SIGTERM (SIGKILL 2 s later); resolves once the server has exited, and then removes its pid file. */
  async kill(): Promise<void> {
    this.killed = true;
    this.abort.abort();
    this.failStart?.(new Error("OpenCode was stopped"));
    const child = this.child;
    if (!child) return;
    await stopChild(child);
    const gone = child.exitCode !== null || child.signalCode !== null;
    if (gone && this.pidFile && child.pid) removePidFile(this.pidFile, child.pid); // else the next start stops it
  }
}

/** A shell command, else OpenCode's own title for the call (a built-in tool's file or pattern), else the arguments: an
 * MCP tool's part has only those (`input: {"tempo":121}`, `title: ""`). */
function toolDetail(st: any): string {
  const input = st.input && typeof st.input === "object" ? st.input : {};
  if (typeof input.command === "string") return input.command;
  if (typeof st.title === "string" && st.title) return st.title;
  return Object.keys(input).length ? clip(JSON.stringify(input), 200) : "";
}

export function splitModel(id: string): { providerID: string; modelID: string } {
  const i = id.indexOf("/");
  return { providerID: id.slice(0, i), modelID: id.slice(i + 1) };
}
