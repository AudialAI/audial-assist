// Claude Code's chat adapter: drives `claude -p --input-format stream-json --output-format stream-json` over pipes
// and turns its lines into ChatEvents.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { MAX_OUTPUT, toolLabel, type ChatDecision, type ChatEvent, type ChatInput, type ChatModel } from "../../shared/chat";
import type { LaunchSpec, Speed } from "../../shared/types";
import { ResumeFailedError, type ChatAdapter, type ToolServer } from "./adapter";
import { clip, imageMime, onLines, spawnAgent, stopChild } from "./util";

const START_TIMEOUT_MS = 60_000;
/** Claude Code answers initialize before its tool servers finish connecting (a stalled one takes its 30 s timeout):
 * while any is still pending, ask again this often, this many times. */
const TOOLS_RECHECK_MS = 1000;
const TOOLS_RECHECKS = 60;
/** After stdin closes an idle Claude Code exits by itself; this long, then SIGTERM. */
const EXIT_GRACE_MS = 250;
/** What Claude Code 2.1.332 says (on stderr, and in a result line's `errors`) for a chat id it doesn't have. */
const NO_CHAT = /No conversation found/i;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const FILE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

type Json = Record<string, any>;
interface Request { resolve: (r: Json) => void; reject: (e: Error) => void }
interface Pending { input: Json; key: string }

function toolTitle(name: string): string {
  if (name === "Bash") return "Run a command";
  if (name === "Edit" || name === "Write" || name === "MultiEdit") return "Change a file";
  if (name === "Read") return "Read a file";
  return toolLabel(name);
}

function toolDetail(name: string, input: Json): string {
  if (name === "Bash") return String(input.command ?? "");
  if (FILE_TOOLS.includes(name)) return String(input.file_path ?? "");
  return clip(JSON.stringify(input ?? {}), 200);
}

/** The text of a tool_result's content, which is a string or a list of blocks. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: Json) => (b && b.type === "text" ? String(b.text ?? "") : "")).join("");
}

export class ClaudeChat extends EventEmitter implements ChatAdapter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private args: string[] = [];
  private requests = new Map<string, Request>();
  private permissions = new Map<string, Pending>();
  private always = new Set<string>();
  private hidden = new Set<string>();
  private blocks = new Map<number, { kind: "text" | "thinking"; id: string }>();
  private messageId = "m";
  private modelList: ChatModel[] = [];
  private chatIdSent = false;
  private turnRunning = false;
  private started = false;
  private exited = false;
  private killed = false;
  /** The `errors` of a result line that came before start finished (a refused resume says why there). */
  private startErrors = "";
  private counter = 0;
  private speed: Speed = "thorough";
  private toolsTimer: NodeJS.Timeout | null = null;
  /** Messages handed over mid-reply (by our uuid) that Claude Code hasn't read yet. */
  private steered = new Set<string>();

  start(spec: LaunchSpec, baseEnv: Record<string, string>): Promise<void> {
    this.args = spec.args;
    this.speed = spec.chat?.speed ?? "thorough";
    return new Promise<void>((resolve, reject) => {
      const proc = spawnAgent(spec, baseEnv);
      this.proc = proc;
      let stderr = "";
      let settled = false;
      const fail = (e: Error) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } };
      const timer = setTimeout(() => { fail(new Error("Claude Code did not start in time.")); proc.kill("SIGTERM"); }, START_TIMEOUT_MS);

      proc.stdin.on("error", () => {});
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (d: string) => { stderr = (stderr + d).slice(-2000); });
      proc.on("error", (e) => fail(e));
      onLines(proc.stdout, (line) => this.line(line));
      proc.on("close", (code) => {
        this.exited = true;
        this.steered.clear();
        if (this.toolsTimer) { clearTimeout(this.toolsTimer); this.toolsTimer = null; }
        const resuming = this.args.includes("--resume");
        for (const r of this.requests.values()) r.reject(new Error("Claude Code exited."));
        this.requests.clear();
        if (!this.started) {
          const why = clip(stderr.trim(), 300) || clip(this.startErrors, 300) || `Claude Code exited with code ${code}.`;
          // Only a chat Claude Code says it doesn't have starts a new one; any other failure keeps the set's chat.
          const refused = resuming && NO_CHAT.test(`${stderr}\n${this.startErrors}`);
          fail(refused ? new ResumeFailedError(why) : new Error(why));
          return;
        }
        if (this.turnRunning) {
          this.turnRunning = false;
          if (!this.killed) this.emit("event", { type: "error", text: "The assistant stopped unexpectedly." } satisfies ChatEvent);
          this.emit("event", { type: "turn-end", stopped: true } satisfies ChatEvent);
        }
        this.emit("exit", { code });
      });

      const id = this.argValue("--session-id") ?? this.argValue("--resume");
      if (id) this.chatId(id);
      this.request("initialize", {}, "init").then((r) => {
        if (settled) return;
        this.modelList = ((r.models as Json[] | undefined) ?? []).map((m) => ({ id: String(m.value), label: String(m.displayName ?? m.value) }));
        const def = ((r.models as Json[] | undefined) ?? []).find((m) => m.value === "default");
        this.started = true;
        settled = true;
        clearTimeout(timer);
        this.emit("event", { type: "ready", model: def?.resolvedModel ?? null } satisfies ChatEvent);
        resolve();
        void this.checkTools(); // Claude Code has tried its tool servers by now: say which ones didn't start
      }, () => {});
    });
  }

  send(input: ChatInput): void {
    if (this.exited) {
      this.emitEvent({ type: "error", text: "The assistant isn't running." });
      return;
    }
    this.turnRunning = true;
    this.write({ type: "user", message: { role: "user", content: this.content(input) }, parent_tool_use_id: null, session_id: "" });
  }

  /**
   * Claude Code queues a message written mid-reply and reads it after its current step (or, when the reply ends
   * first, runs it as the next one): exactly what its own CLI does with a message typed while it works. It echoes the
   * message (--replay-user-messages) when it reads it, under our uuid.
   */
  steer(id: string, input: ChatInput): boolean {
    if (this.exited || this.killed || !this.turnRunning) return false;
    this.steered.add(id);
    this.write({ type: "user", message: { role: "user", content: this.content(input) }, parent_tool_use_id: null, session_id: "", uuid: id });
    return true;
  }

  /**
   * cancel_async_message: Claude Code withdraws a message it hasn't read yet. Its "no" means it has read it (or is
   * reading it now): that counts as read, in case its echo was missed.
   */
  async unsteer(id: string): Promise<boolean> {
    if (!this.steered.has(id)) return false;
    const r = await this.request("cancel_async_message", { message_uuid: id }).catch(() => null);
    if (r?.cancelled === false) this.read(id);
    if (r?.cancelled !== true) return false;
    this.steered.delete(id);
    return true;
  }

  private content(input: ChatInput): string | Json[] {
    let text = input.text;
    const images: Json[] = [];
    for (const file of input.images) {
      const mime = imageMime(file);
      let data: Buffer | null = null;
      try { if (mime && fs.statSync(file).size <= MAX_IMAGE_BYTES) data = fs.readFileSync(file); } catch { /* falls back to the path */ }
      if (mime && data) images.push({ type: "image", source: { type: "base64", media_type: mime, data: data.toString("base64") } });
      else text += `\n\n"${file}"`;
    }
    return images.length ? [...(text ? [{ type: "text", text }] : []), ...images] : text;
  }

  interrupt(): void {
    this.write({ type: "control_request", request_id: this.nextId("int"), request: { subtype: "interrupt" } });
  }

  answer(permissionId: string, decision: ChatDecision, reason?: string): void {
    const p = this.permissions.get(permissionId);
    if (!p) return;
    this.permissions.delete(permissionId);
    if (decision === "deny") {
      this.respond(permissionId, { behavior: "deny", message: reason ?? "The user clicked Deny." });
      this.emit("event", { type: "permission-done", id: permissionId, status: "denied" } satisfies ChatEvent);
      return;
    }
    if (decision === "always") this.always.add(p.key);
    this.respond(permissionId, { behavior: "allow", updatedInput: p.input });
    this.emit("event", { type: "permission-done", id: permissionId, status: "allowed" } satisfies ChatEvent);
  }

  async models(): Promise<ChatModel[]> {
    return this.modelList;
  }

  async setModel(id: string): Promise<void> {
    const r = await this.request("set_model", { model: id });
    this.emit("event", { type: "model", model: (r.model as string | undefined) ?? null } satisfies ChatEvent);
  }

  /**
   * Fast: the effort goes down for the rest of the session with a control request (no model call; Claude Code
   * 2.1.332 keeps the app's settings file and adds effortLevel to it). Thorough can't be done mid-session: clearing
   * the level (null, or /effort auto) gives Claude Code's default, not the user's own setting, so it needs a restart
   * without --effort.
   */
  async setSpeed(speed: Speed): Promise<"applied" | "restart"> {
    if (speed === this.speed) return "applied";
    if (speed === "thorough") return "restart";
    await this.request("apply_flag_settings", { settings: { effortLevel: "low" } });
    this.speed = speed;
    return "applied";
  }

  /** Claude Code reconnects a server in place (`mcp_reconnect`), one at a time; a refusal leaves it failed. */
  async reconnectTools(names: string[]): Promise<"done" | "restart"> {
    for (const serverName of names) await this.request("mcp_reconnect", { serverName }).catch(() => {});
    await this.checkTools();
    return "done";
  }

  private async checkTools(rechecks = TOOLS_RECHECKS): Promise<void> {
    if (this.toolsTimer) { clearTimeout(this.toolsTimer); this.toolsTimer = null; }
    const r = await this.request("mcp_status").catch(() => null);
    if (!r || !Array.isArray(r.mcpServers)) return;
    this.tools(r.mcpServers);
    if (rechecks > 0 && !this.exited && !this.killed && r.mcpServers.some((s: Json) => s?.status === "pending")) {
      this.toolsTimer = setTimeout(() => { this.toolsTimer = null; void this.checkTools(rechecks - 1); }, TOOLS_RECHECK_MS);
    }
  }

  /** Servers still connecting (or turned off) say nothing yet. */
  private tools(list: Json[]): void {
    const out: ToolServer[] = [];
    for (const s of list) {
      const name = String(s?.name ?? "");
      if (!name) continue;
      if (s.status === "connected") out.push({ name, ok: true });
      else if (s.status === "failed" || s.status === "needs-auth") out.push({ name, ok: false, ...(s.error ? { error: clip(String(s.error), 300) } : {}) });
    }
    if (out.length) this.emit("tools", out);
  }

  /**
   * With stdin closed Claude Code finishes the turn in progress (still acting on Live), so the turn is interrupted
   * first; then stdin closes, SIGTERM follows shortly and SIGKILL 2 s later. Resolves once the process has exited.
   */
  kill(): Promise<void> {
    const proc = this.proc;
    if (!proc) return Promise.resolve();
    if (!this.killed && !this.exited) {
      this.killed = true;
      this.write({ type: "control_request", request_id: this.nextId("int"), request: { subtype: "interrupt" } });
      try { proc.stdin.end(); } catch { /* already closed */ }
    }
    this.killed = true;
    return stopChild(proc, { graceMs: EXIT_GRACE_MS });
  }

  private argValue(flag: string): string | null {
    const i = this.args.indexOf(flag);
    return i >= 0 ? this.args[i + 1] ?? null : null;
  }

  private nextId(prefix: string): string {
    return `${prefix}-${++this.counter}`;
  }

  private write(obj: Json): void {
    const stdin = this.proc?.stdin;
    if (stdin && stdin.writable) stdin.write(JSON.stringify(obj) + "\n");
  }

  private respond(requestId: string, response: Json): void {
    this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
  }

  /** Sends a control request; resolves with its response payload. */
  private request(subtype: string, extra: Json = {}, id = this.nextId("r")): Promise<Json> {
    return new Promise((resolve, reject) => {
      if (this.exited) { reject(new Error("Claude Code exited.")); return; }
      this.requests.set(id, { resolve, reject });
      this.write({ type: "control_request", request_id: id, request: { subtype, ...extra } });
    });
  }

  private emitEvent(e: ChatEvent): void {
    this.emit("event", e);
  }

  private chatId(id: string): void {
    if (this.chatIdSent) return;
    this.chatIdSent = true;
    this.emit("chat-id", id);
  }

  private line(raw: string): void {
    let m: Json;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;
    if (typeof m.session_id === "string" && m.session_id) this.chatId(m.session_id);
    if (m.type === "user" && m.isReplay) return this.read(m.uuid);
    // A sub-agent's own lines (parent_tool_use_id set) stay out of the chat; the parent's Task tool row shows it.
    if (m.parent_tool_use_id && ["stream_event", "assistant", "user"].includes(m.type)) return;
    switch (m.type) {
      case "system": if (m.subtype === "init" && Array.isArray(m.mcp_servers)) this.tools(m.mcp_servers); return;
      case "control_response": return this.controlResponse(m.response ?? {});
      case "control_request": return this.controlRequest(m.request_id, m.request ?? {});
      case "control_cancel_request": return this.cancelled(m.request_id);
      case "stream_event": return this.streamEvent(m.event ?? {});
      case "assistant": return this.assistant(m.message ?? {});
      case "user": return this.userLine(m.message ?? {});
      case "result": return this.result(m);
    }
  }

  private controlResponse(r: Json): void {
    const req = this.requests.get(r.request_id);
    if (!req) return;
    this.requests.delete(r.request_id);
    if (r.subtype === "error") req.reject(new Error(String(r.error ?? "Claude Code refused the request.")));
    else req.resolve(r.response ?? {});
  }

  private controlRequest(requestId: string, req: Json): void {
    if (req.subtype !== "can_use_tool") return;
    const name = String(req.tool_name ?? "");
    const input = (req.input ?? {}) as Json;
    const key = name === "Bash" ? `Bash:${String(input.command ?? "")}` : name;
    if (this.always.has(key)) {
      this.respond(requestId, { behavior: "allow", updatedInput: input });
      return;
    }
    this.permissions.set(requestId, { input, key });
    const toolId = typeof req.tool_use_id === "string" ? req.tool_use_id : undefined; // its result's id, if it's denied
    this.emitEvent({ type: "permission", id: requestId, title: `Allow: ${toolTitle(name)}`, detail: toolDetail(name, input), canAlways: true, tool: name, toolId });
  }

  private cancelled(requestId: string): void {
    if (!this.permissions.delete(requestId)) return;
    this.emitEvent({ type: "permission-done", id: requestId, status: "expired" });
  }

  private streamEvent(ev: Json): void {
    if (ev.type === "message_start") {
      this.messageId = String(ev.message?.id ?? "m");
      this.blocks.clear();
    } else if (ev.type === "content_block_start") {
      const b = ev.content_block ?? {};
      const index = Number(ev.index);
      if (b.type === "text") {
        const id = `${this.messageId}:${index}`;
        this.blocks.set(index, { kind: "text", id });
        this.emitEvent({ type: "text", id, text: b.text ?? "" });
      } else if (b.type === "thinking") {
        this.blocks.set(index, { kind: "thinking", id: `${this.messageId}:${index}` });
      } else if (b.type === "tool_use") {
        if (b.name === "ToolSearch") this.hidden.add(b.id);
        else this.emitEvent({ type: "tool", id: b.id, name: b.name, title: toolTitle(b.name), status: "running" });
      }
    } else if (ev.type === "content_block_delta") {
      const block = this.blocks.get(Number(ev.index));
      const d = ev.delta ?? {};
      if (block?.kind === "text" && d.type === "text_delta" && d.text) this.emitEvent({ type: "text", id: block.id, delta: d.text });
      else if (block?.kind === "thinking" && d.type === "thinking_delta" && d.thinking) this.emitEvent({ type: "thinking", id: block.id, delta: d.thinking });
    }
  }

  /** The snapshot after each block is where a tool call's input is complete. */
  private assistant(message: Json): void {
    for (const b of Array.isArray(message.content) ? message.content : []) {
      if (b.type !== "tool_use" || this.hidden.has(b.id)) continue;
      this.emitEvent({ type: "tool", id: b.id, detail: toolDetail(b.name, b.input ?? {}) });
    }
  }

  /** Claude Code read a message we handed it (its echo of it). After a reply ended, that starts the next one. */
  private read(uuid: unknown): void {
    if (typeof uuid !== "string" || !this.steered.delete(uuid)) return;
    this.turnRunning = true;
    this.emit("taken", uuid);
  }

  private userLine(message: Json): void {
    if (!Array.isArray(message.content)) return;
    for (const b of message.content) {
      if (b.type !== "tool_result" || this.hidden.has(b.tool_use_id)) continue;
      this.emitEvent({
        type: "tool", id: b.tool_use_id, status: b.is_error ? "error" : "done", output: clip(resultText(b.content), MAX_OUTPUT),
      });
    }
  }

  private result(m: Json): void {
    if (!this.started) {
      // A launch that fails (a refused resume) ends with a result line: no turn ran, so no turn ends.
      if (Array.isArray(m.errors)) this.startErrors = m.errors.map(String).join("\n");
      return;
    }
    // The messages this reply read, in case an echo was missed.
    for (const u of Array.isArray(m.user_message_uuids) ? m.user_message_uuids : []) this.read(u);
    this.turnRunning = false;
    const stopped = m.subtype === "error_during_execution" || String(m.terminal_reason ?? "").startsWith("aborted");
    if (m.is_error && !stopped) this.emitEvent({ type: "error", text: clip(String(m.result ?? ""), 500) });
    this.emitEvent({ type: "turn-end", stopped });
  }
}
