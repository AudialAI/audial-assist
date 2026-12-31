// OpenCode 2's chat adapter: runs `opencode serve` (its own server, local HTTP + SSE under /api, Basic auth) and turns
// its events into ChatEvents. Every call is made from here; the password never leaves the process. OpenCode 2 starts a
// folder's plugin and tool servers lazily, on the first call made for that folder: the adapter makes one (GET /api/mcp)
// as soon as the chat is open, and asks again until each of the app's tool servers has connected or failed.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { toolLabel, type ChatDecision, type ChatEvent, type ChatInput, type ChatModel } from "../../shared/chat";
import type { LaunchSpec, Speed } from "../../shared/types";
import { SERVER_NAMES } from "../agents/permissions";
import { ResumeFailedError, type ChatAdapter, type ToolServer } from "./adapter";
import { CANT_ASK, LISTENING, PID_FILE, RECONNECT_MS, removePidFile, sleep, splitModel, START_TIMEOUT_MS, stopStale, VARIANT_ORDER } from "./opencode";
import { readSse } from "./sse";
import { clip, imageMime, onLines, spawnAgent, stopChild } from "./util";

/** How long the adapter keeps asking about tool servers that are still starting (OpenCode gives each 60 s). */
const TOOLS_WAIT_MS = 70_000;
const TOOLS_POLL_MS = 500;
const DEFAULT_MODEL_WAIT_MS = 3000;
const PLUGIN_POLL_MS = 200;
/** Assist's plugin (the fence) is Assist's own OpenCode plugin id (resources/opencode-plugin.js). */
const PLUGIN_ID = "audial.assist";
export const PLUGIN_NOT_STARTED = "Assist's OpenCode plugin didn't start, so nothing was sent: without it Assist can't make sure every "
  + "change can be undone. Install OpenCode 2.7.0, then restart the assistant.";
const TURN_ENDS = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

/** Does an "Allow always" pattern (OpenCode's own `save` form: `*` any text, a trailing ` *` also nothing) cover this? */
export function patternCovers(pattern: string, value: string): boolean {
  const body = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}$`, "s").test(value) || (pattern.endsWith(" *") && patternCovers(pattern.slice(0, -2), value));
}

/** answered: the server has taken an answer (its permission.replied may come after). */
interface Pending { session: string; action: string; resources: string[]; save: string[]; answered?: boolean }

export class OpenCode2Chat extends EventEmitter implements ChatAdapter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private base = "";
  private auth = "";
  private cwd = "";
  private pidFile: string | null = null;
  private sessionId = "";
  private model: string | null = null;
  private killed = false;
  private exited = false;
  private posted = false;
  private abortAfterPost = false;
  private failStart: ((e: Error) => void) | null = null;
  private running = false;
  private stopped = false;
  private retried = false;
  private abort = new AbortController();
  /** Each tool call's name: only its first event carries it. */
  private calls = new Map<string, string>();
  private pending = new Map<string, Pending>();
  /**
   * Denials waiting to be sent. OpenCode 2 turns down every open request of a session at once when it is told "reject",
   * so a Deny waits until the other open requests of its session have been answered; it is shown as denied at once.
   */
  private held = new Map<string, { session: string; message: string }>();
  /** "Allow always" answers, for as long as this server runs: OpenCode 2's own would be saved for good, in the
   * user's OpenCode, so the adapter answers "once" itself to every later request they cover. */
  private always: { action: string; patterns: string[] }[] = [];
  /** Requests answered that way: never shown, so their answer isn't either. */
  private quiet = new Set<string>();
  /** Sessions a sub-agent runs in (their parent is ours, or another of these): their requests are ours. */
  private children = new Set<string>();
  private refused = new Set<string>();
  private speed: Speed = "thorough";
  private modelList: Promise<any[]> | null = null;
  /** Whether Assist's plugin started in this folder (it is the fence: no message goes without it). */
  private pluginOk: Promise<boolean> = Promise.resolve(false);
  private pluginWaitMs = 20_000;

  async start(spec: LaunchSpec, baseEnv: Record<string, string>): Promise<void> {
    this.cwd = spec.cwd;
    this.speed = spec.chat?.speed ?? "thorough";
    const config = spec.env.OPENCODE_CONFIG;
    this.pidFile = config ? path.join(path.dirname(config), PID_FILE) : null;
    if (this.pidFile) await stopStale(this.pidFile);
    if (this.killed) throw new Error("OpenCode was stopped");

    const password = randomBytes(16).toString("hex");
    this.auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
    // OPENCODE_PASSWORD is OpenCode 2's name for it; it still reads the old one.
    const child = spawnAgent({ ...spec, env: { ...spec.env, OPENCODE_SERVER_PASSWORD: password, OPENCODE_PASSWORD: password } }, baseEnv);
    this.child = child;
    if (this.pidFile && child.pid) {
      try { fs.writeFileSync(this.pidFile, String(child.pid)); } catch { /* the server still works without it */ }
    }
    child.stdin.on("error", () => {});
    child.stderr.resume();
    child.on("exit", (code) => this.onExit(code));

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
    const kept = resumeId ? await this.resume(resumeId) : null;
    const id = resumeId ?? await this.create(spec.chat?.title ?? "");
    this.sessionId = id;
    this.emit("chat-id", id);
    // Starts the folder's plugin and tool servers.
    void this.watchTools();
    this.pluginOk = this.checkPlugin(spec);
    this.model = kept?.model ?? await this.defaultModel();
    // The session keeps its variant: Fast's, or none for Thorough.
    if (this.model && (this.speed === "fast" || (kept?.variant && kept.variant !== "default"))) await this.selectModel(this.model).catch(() => {});
    this.emitEvent({ type: "ready", model: this.model });
  }

  /** The saved session, and the model (and variant) it last used. */
  /**
   * Did Assist's plugin start, from the file the app wrote? OpenCode 2 lists each plugin with its state (GET
   * /api/plugin): none until the folder has started, then pending, then active or failed. A plugin that failed is left
   * out of everything it would have done, the fence included, while OpenCode runs on: no message is sent then.
   */
  private async checkPlugin(spec: LaunchSpec): Promise<boolean> {
    const dir = spec.env.OPENCODE_CONFIG_DIR;
    if (!dir) return false;
    const want = realLocation(path.join(dir, "plugins", "audial.js"));
    const until = Date.now() + this.pluginWaitMs;
    for (;;) {
      try {
        const list = (await (await this.call("GET", "/api/plugin", undefined, undefined, true)).json())?.data;
        const ours = Array.isArray(list) ? list.filter((p: any) => p?.id === PLUGIN_ID) : [];
        const status = ours.length === 1 ? ours[0]?.state?.status : null;
        if (ours.length > 1) return false;
        if (status === "active") {
          const file = ours[0]?.source?.path;
          return typeof file === "string" && realLocation(file) === want;
        }
        if (status && status !== "pending") return false; // failed, or gone
      } catch { /* asked again */ }
      if (Date.now() > until || this.killed || this.exited) return false;
      await sleep(PLUGIN_POLL_MS);
    }
  }

  private async resume(id: string): Promise<{ model: string | null; variant: string | null }> {
    const res = await this.call("GET", `/api/session/${encodeURIComponent(id)}`);
    if (res.status === 404) throw new ResumeFailedError("OpenCode no longer has that chat");
    if (!res.ok) throw new Error(`OpenCode refused the chat (${res.status})`);
    try {
      const m = (await res.json())?.data?.model;
      const ok = typeof m?.providerID === "string" && typeof m?.id === "string" && m.providerID && m.id;
      return { model: ok ? `${m.providerID}/${m.id}` : null, variant: ok && typeof m.variant === "string" ? m.variant : null };
    } catch { return { model: null, variant: null }; }
  }

  /** A new session in the set's folder, titled with the set's name. The title isn't in OpenCode 2.7's API description:
   * if it is refused, the session starts untitled and the title is set afterwards, if that works. */
  private async create(title: string): Promise<string> {
    const location = { directory: this.cwd };
    let res = await this.call("POST", "/api/session", { location, ...(title ? { title } : {}) });
    let retitle = false;
    if (res.status === 400 && title) { res = await this.call("POST", "/api/session", { location }); retitle = true; }
    if (!res.ok) throw new Error(`OpenCode could not start a chat (${res.status})`);
    const id = (await res.json())?.data?.id;
    if (typeof id !== "string") throw new Error("OpenCode could not start a chat");
    if (retitle) void this.call("PATCH", `/api/session/${encodeURIComponent(id)}`, { title }).catch(() => {});
    return id;
  }

  /** OpenCode's default model for the folder. Until the folder has started (the first calls for it), OpenCode says it
   * has none: asked again for up to DEFAULT_MODEL_WAIT_MS. */
  private async defaultModel(): Promise<string | null> {
    const until = Date.now() + DEFAULT_MODEL_WAIT_MS;
    for (;;) {
      try {
        const m = (await (await this.call("GET", "/api/model/default", undefined, undefined, true)).json())?.data;
        if (typeof m?.providerID === "string" && typeof m?.id === "string") return `${m.providerID}/${m.id}`;
      } catch { /* asked again */ }
      if (Date.now() > until || this.killed || this.exited) return null;
      await sleep(200);
    }
  }

  /** `located`: a call about the set's folder (OpenCode 2's location routes), which names it. */
  private call(method: string, route: string, body?: unknown, signal?: AbortSignal, located = false): Promise<Response> {
    const url = located ? `${this.base}${route}${route.includes("?") ? "&" : "?"}location%5Bdirectory%5D=${encodeURIComponent(this.cwd)}` : `${this.base}${route}`;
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
        let reopened = false;
        for (;;) {
          if (this.killed || this.abort.signal.aborted) { if (first) reject(new Error("OpenCode was stopped")); return; }
          try {
            const res = await this.call("GET", "/api/event", undefined, this.abort.signal);
            if (!res.ok) throw new Error(`events ${res.status}`);
            await readSse(res, (j) => {
              if (j && j.type === "server.connected") {
                if (first) { first = false; resolve(); }
                if (reopened) { reopened = false; void this.replayPermissions(); void this.checkTools(); }
                return;
              }
              this.onEvent(j);
            }, this.abort.signal);
            if (first) throw new Error("OpenCode closed its event stream before it was ready");
          } catch (e) {
            if (first) { reject(e instanceof Error ? e : new Error(String(e))); return; }
          }
          if (this.killed || this.abort.signal.aborted) return;
          reopened = true;
          await sleep(RECONNECT_MS);
        }
      };
      void loop();
    });
  }

  /** After a reconnect: requests asked while the stream was down. */
  private async replayPermissions(): Promise<void> {
    for (const sid of [this.sessionId, ...this.children]) {
      try {
        const list = (await (await this.call("GET", `/api/session/${encodeURIComponent(sid)}/permission`)).json())?.data;
        if (Array.isArray(list)) for (const p of list) if (!this.pending.has(p?.id) && !this.held.has(p?.id)) this.onPermission(p);
      } catch { /* the next reconnect tries again */ }
    }
  }

  private ours(sessionId: unknown): boolean {
    return typeof sessionId === "string" && (sessionId === this.sessionId || this.children.has(sessionId));
  }

  private emitEvent(e: ChatEvent): void { this.emit("event", e); }

  private onPermission(p: any): void {
    if (!p || !this.ours(p.sessionID) || typeof p.id !== "string") return;
    const action = String(p.action ?? "");
    const resources: string[] = Array.isArray(p.resources) ? p.resources.map(String) : [];
    const save: string[] = Array.isArray(p.save) ? p.save.map(String) : resources;
    this.pending.set(p.id, { session: p.sessionID, action, resources, save });
    if (this.always.some((a) => a.action === action && resources.every((r) => a.patterns.some((pt) => patternCovers(pt, r))))) {
      this.quiet.add(p.id);
      this.reply(p.id, "once");
      return;
    }
    const input = p.metadata?.input;
    const detail = action === "shell" ? resources.join("; ")
      : input && typeof input === "object" && Object.keys(input).length ? clip(JSON.stringify(input), 200)
      : resources.filter((r) => r !== "*").join(", ");
    const toolId = typeof p.source?.id === "string" ? p.source.id : undefined;
    this.emitEvent({ type: "permission", id: p.id, title: "Allow: " + toolTitle(action), detail, canAlways: !isAudialTool(action), tool: action,
      ...(toolId ? { toolId } : {}) });
  }

  /** A form (a tool server asking for input) has no card here yet: it is cancelled, so the turn goes on. */
  private onForm(f: any): void {
    if (!f || !this.ours(f.sessionID) || typeof f.id !== "string" || this.refused.has(f.id)) return;
    this.refused.add(f.id);
    this.emitEvent({ type: "error", text: CANT_ASK });
    const msg = encodeURIComponent("This app can't show forms yet.");
    void this.call("DELETE", `/api/session/${encodeURIComponent(f.sessionID)}/form/${encodeURIComponent(f.id)}?message=${msg}`).catch(() => {});
  }

  private onEvent(ev: any): void {
    const d = ev?.data;
    if (!d || typeof ev.type !== "string") return;
    switch (ev.type) {
      case "session.created":
        if (typeof d.sessionID === "string" && this.ours(d.parentID)) this.children.add(d.sessionID);
        return;
      // A sub-agent's requests are ours to answer; the rest of its session isn't drawn.
      case "permission.asked": this.onPermission(d); return;
      case "form.created": this.onForm(d.form); return;
      case "permission.replied": {
        const id = d.requestID;
        if (this.held.delete(id)) return; // shown as denied already
        if (!this.pending.delete(id) || this.quiet.delete(id)) return;
        this.emitEvent({ type: "permission-done", id, status: d.reply === "reject" ? "denied" : "allowed" });
        return;
      }
      case "mcp.status.changed": void this.checkTools(); return;
    }
    if (d.sessionID !== this.sessionId) return;
    const part = (kind: string) => `${kind}:${d.assistantMessageID}:${d.ordinal}`;
    switch (ev.type) {
      case "session.text.delta":
        if (typeof d.delta === "string") this.emitEvent({ type: "text", id: part("t"), delta: d.delta });
        break;
      case "session.text.ended":
        if (typeof d.text === "string") this.emitEvent({ type: "text", id: part("t"), text: d.text });
        break;
      case "session.reasoning.delta":
        if (typeof d.delta === "string") this.emitEvent({ type: "thinking", id: part("r"), delta: d.delta });
        break;
      case "session.reasoning.ended":
        if (typeof d.text === "string") this.emitEvent({ type: "thinking", id: part("r"), text: d.text });
        break;
      case "session.tool.input.started":
        if (typeof d.id !== "string" || typeof d.name !== "string") break;
        this.calls.set(d.id, d.name);
        this.emitEvent({ type: "tool", id: d.id, name: d.name, title: toolTitle(d.name), detail: "", status: "running" });
        break;
      case "session.tool.called":
        this.toolEvent(d.id, "running", toolDetail(d.input));
        break;
      case "session.tool.success":
        this.toolEvent(d.id, "done", undefined, contentText(d.content));
        break;
      case "session.tool.failed":
        this.toolEvent(d.id, d.error?.type === "permission.rejected" ? "denied" : "error", undefined,
          typeof d.error?.message === "string" ? d.error.message : contentText(d.content));
        break;
      case "session.step.failed":
        if (d.error?.type === "aborted") this.stopped = true;
        break;
      case "session.retry.scheduled":
        // OpenCode keeps trying (the turn stays open): said once a turn.
        if (!this.retried && this.running) {
          this.retried = true;
          this.emitEvent({ type: "error", text: `OpenCode couldn't reach the model${d.error?.message ? ` (${clip(String(d.error.message), 200)})` : ""}. It keeps trying; press Stop to give up.` });
        }
        break;
      default:
        if (TURN_ENDS.has(ev.type)) this.turnEnded(ev.type, d);
    }
  }

  private toolEvent(id: unknown, status: "running" | "done" | "error" | "denied", detail?: string, output?: string): void {
    if (typeof id !== "string") return;
    const name = this.calls.get(id);
    if (!name) return;
    this.emitEvent({ type: "tool", id, name, title: toolTitle(name), ...(detail !== undefined ? { detail } : {}), status,
      ...(output !== undefined ? { output } : {}) });
  }

  private turnEnded(type: string, d: any): void {
    this.pending.clear();
    this.held.clear();
    if (!this.running) return;
    if (type === "session.execution.failed" && !this.stopped) {
      this.emitEvent({ type: "error", text: String(d.error?.message ?? "OpenCode reported an error") });
    }
    this.running = false;
    const stopped = this.stopped || type === "session.execution.interrupted";
    this.stopped = false;
    this.emitEvent({ type: "turn-end", stopped });
  }

  private onExit(code: number | null): void {
    this.exited = true;
    this.abort.abort();
    this.pending.clear();
    this.held.clear();
    if (!this.killed && this.running) {
      this.running = false;
      this.emitEvent({ type: "error", text: "The assistant stopped unexpectedly." });
      this.emitEvent({ type: "turn-end", stopped: true });
    }
    this.emit("exit", { code });
  }

  /** The app's tool servers, once each has connected or failed (OpenCode lists none until the folder has started, then
   * each as pending), or as they are after TOOLS_WAIT_MS. */
  private async watchTools(): Promise<void> {
    const until = Date.now() + TOOLS_WAIT_MS;
    while (!this.killed && !this.exited) {
      const list = await this.readTools();
      const settled = list !== null && list.length > 0 && list.every((s) => s.status !== "pending");
      if (settled || Date.now() > until) { if (list) this.emitTools(list); return; }
      await sleep(TOOLS_POLL_MS);
    }
  }

  /** `GET /api/mcp`: [{ name, status: { status: "connected" | "pending" | "failed" | …, error? } }], or null. */
  private async readTools(): Promise<{ name: string; status: string; error?: string }[] | null> {
    try {
      const res = await this.call("GET", "/api/mcp", undefined, undefined, true);
      if (!res.ok) return null;
      const data = (await res.json())?.data;
      if (!Array.isArray(data)) return null;
      return data.filter((s) => typeof s?.name === "string")
        .map((s) => ({ name: s.name, status: String(s.status?.status ?? ""), ...(s.status?.error ? { error: String(s.status.error) } : {}) }));
    } catch { return null; }
  }

  private emitTools(list: { name: string; status: string; error?: string }[]): void {
    const out: ToolServer[] = [];
    for (const s of list) {
      if (s.status === "connected") out.push({ name: s.name, ok: true });
      else if (s.status === "failed" || s.status === "needs_auth") out.push({ name: s.name, ok: false, ...(s.error ? { error: clip(s.error, 300) } : {}) });
    }
    if (out.length && !this.killed) this.emit("tools", out);
  }

  private async checkTools(): Promise<void> {
    const list = await this.readTools();
    if (list) this.emitTools(list);
  }

  /** OpenCode 2 reconnects a server in place (an experimental route: without it, the runner restarts the assistant). */
  async reconnectTools(names: string[]): Promise<"done" | "restart"> {
    for (const n of names) {
      const res = await this.call("POST", `/api/experimental/mcp/${encodeURIComponent(n)}/connect`, undefined, undefined, true).catch(() => null);
      if (res && (res.status === 404 || res.status === 405)) {
        const tag = await res.json().then((j) => j?._tag).catch(() => null);
        if (tag !== "McpServerNotFoundError") return "restart";
      }
    }
    await this.checkTools();
    return "done";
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
    this.retried = false;
    this.posted = false;
    this.abortAfterPost = false;
    try {
      if (!(await this.pluginOk)) throw new Error(PLUGIN_NOT_STARTED);
      let text = input.text;
      const files: { uri: string; name: string }[] = [];
      if (input.images.length) {
        const takesImages = await this.modelTakesImages();
        for (const img of input.images) {
          if (takesImages && imageMime(img)) files.push({ uri: pathToFileURL(img).href, name: path.basename(img) });
          else text += `${text ? "\n" : ""}"${img}"`;
        }
      }
      // The session's model and variant apply (set with POST /model); "queue": a message never cuts into a reply.
      const res = await this.call("POST", `/api/session/${encodeURIComponent(this.sessionId)}/prompt`,
        { text, ...(files.length ? { files } : {}), delivery: "queue" });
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

  /** The server's models (Model.Info: id, providerID, name, capabilities.input, variants [{ id }]), read once. */
  private allModels(): Promise<any[]> {
    if (!this.modelList) {
      const list = this.call("GET", "/api/model", undefined, undefined, true).then((r) => r.json()).then((j) => (Array.isArray(j?.data) ? j.data : []));
      this.modelList = list;
      // Not kept when it failed, or was empty (asked before the folder had started).
      list.then((l) => { if (!l.length && this.modelList === list) this.modelList = null; }, () => { if (this.modelList === list) this.modelList = null; });
    }
    return this.modelList;
  }

  private async modelInfo(model: string): Promise<any | null> {
    const { providerID, modelID } = splitModel(model);
    try { return (await this.allModels()).find((m) => m?.providerID === providerID && m?.id === modelID) ?? null; } catch { return null; }
  }

  private async modelTakesImages(): Promise<boolean> {
    if (!this.model) return false;
    const input = (await this.modelInfo(this.model))?.capabilities?.input;
    return Array.isArray(input) && input.includes("image");
  }

  /** The model's lightest reasoning variant, or null. */
  private async lightestVariant(model: string): Promise<string | null> {
    const v = (await this.modelInfo(model))?.variants;
    const offered = Array.isArray(v) ? v.map((x: any) => x?.id).filter((x: unknown) => typeof x === "string") : [];
    return VARIANT_ORDER.find((name) => offered.includes(name)) ?? null;
  }

  /** Sets the session's model, with Fast's variant (Thorough: none, OpenCode's "default"). */
  private async selectModel(model: string): Promise<void> {
    const { providerID, modelID } = splitModel(model);
    const variant = this.speed === "fast" ? await this.lightestVariant(model) : null;
    const res = await this.call("POST", `/api/session/${encodeURIComponent(this.sessionId)}/model`,
      { model: { providerID, id: modelID, ...(variant ? { variant } : {}) } });
    if (!res.ok) throw new Error(`OpenCode refused the model (${res.status})`);
  }

  interrupt(): void {
    if (!this.running) return;
    if (!this.posted) { this.abortAfterPost = true; return; }
    void this.postAbort();
  }

  private async postAbort(): Promise<void> {
    try {
      const res = await this.call("POST", `/api/session/${encodeURIComponent(this.sessionId)}/interrupt`);
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      if (this.running) this.emitEvent({ type: "error", text: "Couldn't stop the assistant." });
    }
  }

  answer(permissionId: string, decision: ChatDecision, reason?: string): void {
    const p = this.pending.get(permissionId);
    if (!p || p.answered) return;
    if (decision === "deny") {
      this.pending.delete(permissionId);
      this.held.set(permissionId, { session: p.session, message: reason ?? "The user clicked Deny." });
      this.emitEvent({ type: "permission-done", id: permissionId, status: "denied" });
      this.sendHeld(p.session);
      return;
    }
    // Never one of Audial's: the app decides each of those on its card (main/audial/gate.ts), by the user's plan then.
    if (decision === "always" && !isAudialTool(p.action)) this.always.push({ action: p.action, patterns: p.save.length ? p.save : p.resources });
    this.reply(permissionId, "once");
  }

  /** Sends a session's held denials once nothing else of that session is waiting: one "reject" turns them all down. */
  private sendHeld(session: string): void {
    if ([...this.pending.values()].some((p) => p.session === session && !p.answered)) return;
    const first = [...this.held].find(([, h]) => h.session === session);
    if (!first) return;
    const [id, h] = first;
    void this.call("POST", `/api/session/${encodeURIComponent(session)}/permission/${encodeURIComponent(id)}/reply`,
      { decision: "reject", message: h.message }).then((res) => {
      if (!res.ok && res.status !== 404) throw new Error(String(res.status));
    }).catch(() => {
      if (!this.killed && !this.exited) this.emitEvent({ type: "error", text: "Couldn't send your answer." });
    });
  }

  private reply(id: string, decision: "once"): void {
    const p = this.pending.get(id);
    if (!p || p.answered) return;
    p.answered = true;
    void this.call("POST", `/api/session/${encodeURIComponent(p.session)}/permission/${encodeURIComponent(id)}/reply`, { decision }).then((res) => {
      if (!res.ok) throw new Error(String(res.status));
      // Taken: anything denied meanwhile can go now.
      this.sendHeld(p.session);
    }).catch(() => {
      p.answered = false;
      if (!this.killed && !this.exited) this.emitEvent({ type: "error", text: "Couldn't send your answer." });
    });
  }

  private requireRunning(): void {
    if (!this.child || this.exited || this.killed) throw new Error("The assistant isn't running.");
  }

  async models(): Promise<ChatModel[]> {
    this.requireRunning();
    this.modelList = null; // sign-ins may have changed
    const [models, providers] = await Promise.all([this.allModels(),
      this.call("GET", "/api/provider", undefined, undefined, true).then((r) => r.json()).then((j) => (Array.isArray(j?.data) ? j.data : [])).catch(() => [])]);
    const names = new Map<string, string>(providers.filter((p: any) => typeof p?.id === "string").map((p: any) => [p.id, String(p.name ?? p.id)]));
    return models.filter((m) => typeof m?.id === "string" && typeof m?.providerID === "string" && m.enabled !== false)
      .map((m) => ({ id: `${m.providerID}/${m.id}`, label: `${m.name ?? m.id} (${names.get(m.providerID) ?? m.providerID})` }));
  }

  async setModel(id: string): Promise<void> {
    this.requireRunning();
    await this.selectModel(id);
    this.model = id;
    this.emitEvent({ type: "model", model: id });
  }

  /** Kept on the session (its model's variant), so it applies from the next message. */
  async setSpeed(speed: Speed): Promise<"applied"> {
    this.speed = speed;
    if (this.model && this.sessionId && !this.exited && !this.killed) await this.selectModel(this.model).catch(() => {});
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
    if (gone && this.pidFile && child.pid) removePidFile(this.pidFile, child.pid);
  }
}

function toolTitle(name: string): string {
  return name === "shell" ? "Run a command" : toolLabel(name);
}

/** A shell command, a file tool's file, a search's pattern, else the arguments (an MCP tool's). */
function toolDetail(input: unknown): string {
  const i = input && typeof input === "object" ? input as Record<string, unknown> : {};
  for (const k of ["command", "path", "pattern", "query"]) if (typeof i[k] === "string" && i[k]) return i[k] as string;
  return Object.keys(i).length ? clip(JSON.stringify(i), 200) : "";
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
  return text || undefined;
}

/** A tool of Audial's own server (OpenCode names them audial_<tool>; Live's are audial-live_<tool>). */
const isAudialTool = (action: string) => action.startsWith(`${SERVER_NAMES.audial}_`);

/** A path with its links resolved (as it is, when it can't be). */
function realLocation(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}
