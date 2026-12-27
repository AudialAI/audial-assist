// Chat adapter for Codex: drives `codex app-server` (JSON-RPC, one JSON object per line, no "jsonrpc" field) and turns
// its threads, items and approval requests into ChatEvents.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { APP_NAME, CLIENT_ID } from "../../shared/brand";
import { toolLabel, type ChatDecision, type ChatEvent, type ChatInput, type ChatModel, type ToolStatus } from "../../shared/chat";
import type { LaunchSpec, Speed } from "../../shared/types";
import { COMMAND_FENCE_MESSAGE, FENCE_MESSAGE, insideRoots } from "../undo/fence";
import { ResumeFailedError, type ChatAdapter, type ToolServer } from "./adapter";
import { onLines, spawnAgent, stopChild } from "./util";

type Json = Record<string, any>;
type Pending = { resolve: (r: Json) => void; reject: (e: Error) => void };
type Approval =
  | { kind: "file"; serverId: number }
  | { kind: "mcp"; serverId: number; tool: string };

const START_TIMEOUT_MS = 60_000;
// approvalsReviewer: a user's config could send approvals to a reviewer sub-agent instead of the producer. The sandbox
// is the launch's (agents/codex.ts): workspace-write on macOS, read-only elsewhere and when the launch names none.
const POLICY = { approvalPolicy: "on-request", approvalsReviewer: "user" };
const ITEM_STATUS: Record<string, ToolStatus> = { completed: "done", failed: "error", declined: "denied" };
/** The reasoning effort Fast asks for on each turn. */
const FAST_EFFORT = "low";
/** What the chat says, instead of a card, when the fence refuses a request (the chat has no plainer row than an error's). */
const COMMAND_REFUSED = "The assistant asked to run a command outside this set's work folder. Assist said no, so every change can be undone.";
const FILES_REFUSED = "The assistant asked to change files outside this set's work folder. Assist said no, so every change can be undone.";

export class CodexChat extends EventEmitter implements ChatAdapter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private approvals = new Map<string, Approval>();
  private always = new Set<string>();
  private fileDetail = new Map<string, string>();
  /** Each file change's paths, every one it has named (moves' new names too); null: one it named in a way not read. */
  private filePaths = new Map<string, string[] | null>();
  /** Where Codex's own file changes may write (the launch's roots, else its folder). */
  private roots: string[] = [];
  private threadId = "";
  private turnId: string | null = null;
  private model: string | null = null;
  private working = false;
  private chosenModel: string | null = null;
  private wantInterrupt = false;
  private killed = false;
  private lastError = "";
  /** What Codex last said about each tool server that finished starting. */
  private toolState = new Map<string, ToolServer>();
  private speed: Speed = "thorough";
  private cwd = "";
  /** The effort the thread has now: Codex keeps a turn's effort for the turns after it, and a resumed thread its own. */
  private threadEffort: string | null = null;
  /** The user's own model_reasoning_effort (their config, read without a model call), once asked. */
  private configEffort: Promise<string | null> | null = null;
  /** Messages handed over mid-reply (by our id) that Codex hasn't read yet, and those waiting for the turn's id. */
  private steered = new Set<string>();
  private steerLater: { id: string; input: ChatInput }[] = [];

  constructor(private readonly appVersion = "0.0.0") { super(); }

  async start(spec: LaunchSpec, baseEnv: Record<string, string>): Promise<void> {
    this.speed = spec.chat?.speed ?? "thorough";
    this.cwd = spec.cwd;
    this.roots = spec.chat?.roots ?? [spec.cwd];
    const policy = { ...POLICY, sandbox: spec.chat?.sandbox ?? "read-only" };
    const proc = spawnAgent(spec, baseEnv);
    this.proc = proc;
    proc.stderr.resume();
    proc.stdin.on("error", () => {});
    onLines(proc.stdout, (line) => this.onLine(line));
    const failed = new Promise<never>((_, reject) => {
      proc.on("error", (e) => reject(e));
      proc.on("close", (code) => reject(new Error(`Codex stopped before it was ready (exit ${code}).`)));
    });
    failed.catch(() => {});
    proc.on("close", (code) => this.onClose(code));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Codex did not start in time.")), START_TIMEOUT_MS);
    });
    try {
      const handshake = (async () => {
        await this.request("initialize", { clientInfo: { name: CLIENT_ID.replace(/-/g, "_"), title: APP_NAME, version: this.appVersion } });
        this.write({ method: "initialized" });
        const resumeId = spec.chat?.resumeId;
        let result: Json;
        if (resumeId) {
          try {
            result = await this.request("thread/resume", { threadId: resumeId, ...policy, excludeTurns: true });
          } catch (e) {
            throw new ResumeFailedError((e as Error).message);
          }
        } else {
          result = await this.request("thread/start", { cwd: spec.cwd, ...policy });
        }
        this.threadId = result.thread?.id ?? resumeId ?? "";
        this.model = result.model ?? null;
        this.threadEffort = typeof result.reasoningEffort === "string" ? result.reasoningEffort : null;
        this.emit("chat-id", this.threadId);
        this.event({ type: "ready", model: this.model });
      })();
      await Promise.race([handshake, failed, timeout]);
    } catch (e) {
      void this.kill();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  send(input: ChatInput): void {
    if (!this.alive() || !this.threadId) {
      this.event({ type: "error", text: "The assistant isn't running." });
      return;
    }
    this.working = true;
    this.turnId = null;
    this.wantInterrupt = false;
    this.lastError = "";
    const params: Json = { threadId: this.threadId, input: this.inputItems(input) };
    if (this.chosenModel) params.model = this.chosenModel;
    void this.startTurn(params);
  }

  private inputItems(input: ChatInput): Json[] {
    return [{ type: "text", text: input.text, text_elements: [] }, ...input.images.map((path) => ({ type: "localImage", path }))];
  }

  /** turn/steer: Codex adds the message to the running turn and reads it at its next step. */
  steer(id: string, input: ChatInput): boolean {
    if (!this.alive() || !this.working) return false;
    this.steered.add(id);
    if (this.turnId) this.sendSteer(id, input);
    else this.steerLater.push({ id, input });
    return true;
  }

  private sendSteer(id: string, input: ChatInput): void {
    this.request("turn/steer", { threadId: this.threadId, expectedTurnId: this.turnId, clientUserMessageId: id, input: this.inputItems(input) })
      .catch(() => this.unread(id));
  }

  /** Codex won't read it (it refused, or the turn ended first): the session sends it after the turn instead. */
  private unread(id: string): void {
    if (this.steered.delete(id)) this.emit("steer-failed", id);
  }

  private async startTurn(params: Json): Promise<void> {
    try {
      const effort = await this.effortForTurn();
      if (!this.working) return; // stopped meanwhile
      if (effort) params.effort = effort;
      const r = await this.request("turn/start", params);
      if (effort) this.threadEffort = effort;
      this.setTurnId(r.turn?.id);
    } catch (e) {
      if (!this.working) return;
      this.event({ type: "error", text: (e as Error).message });
      this.endTurn(false);
    }
  }

  /**
   * Fast: low effort on every turn. Thorough: no effort field, unless the thread was left at another one (by a Fast
   * turn, or an earlier run's): then the user's own, so their setting applies again.
   */
  private async effortForTurn(): Promise<string | null> {
    if (this.speed === "fast") return FAST_EFFORT;
    if (this.threadEffort === null) return null;
    const own = await this.ownEffort();
    return own && own !== this.threadEffort ? own : null;
  }

  /** The user's model_reasoning_effort, else the current model's default (model/list); null if neither is known. */
  private async ownEffort(): Promise<string | null> {
    this.configEffort ??= this.request("config/read", { cwd: this.cwd }).then(
      (r) => { const e = r.config?.model_reasoning_effort; return typeof e === "string" && e ? e : null; },
      () => null,
    );
    const fromConfig = await this.configEffort;
    if (fromConfig) return fromConfig;
    try {
      const list = await this.request("model/list", {});
      const m = (list.data ?? []).find((x: Json) => x.id === (this.chosenModel ?? this.model));
      return typeof m?.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : null;
    } catch { return null; }
  }

  interrupt(): void {
    if (!this.working) return;
    if (!this.turnId) { this.wantInterrupt = true; return; }
    this.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
  }

  /** Keeps the turn id, and sends a Stop that was pressed before the id was known. */
  private setTurnId(id: string | undefined): void {
    if (!id || this.turnId || !this.working) return;
    this.turnId = id;
    if (this.wantInterrupt) {
      this.wantInterrupt = false;
      this.interrupt();
      return; // what waits for the id is handed back when the turn ends
    }
    for (const s of this.steerLater.splice(0)) this.sendSteer(s.id, s.input);
  }

  answer(permissionId: string, decision: ChatDecision): void {
    const a = this.approvals.get(permissionId);
    if (!a) return;
    this.approvals.delete(permissionId);
    const allow = decision !== "deny";
    if (a.kind === "mcp") {
      if (decision === "always") this.always.add(a.tool);
      this.respond(a.serverId, allow ? { action: "accept", content: {}, _meta: null } : { action: "decline", content: null, _meta: null });
    } else {
      this.respond(a.serverId, { decision: decision === "once" ? "accept" : decision === "always" ? "acceptForSession" : "decline" });
    }
    this.event({ type: "permission-done", id: permissionId, status: allow ? "allowed" : "denied" });
  }

  async models(): Promise<ChatModel[]> {
    const r = await this.request("model/list", {});
    return (r.data ?? []).filter((m: Json) => !m.hidden).map((m: Json) => ({ id: m.id, label: m.displayName ?? m.id }));
  }

  async setModel(id: string): Promise<void> {
    this.chosenModel = id;
    this.model = id;
    this.event({ type: "model", model: id });
  }

  /** Codex starts a thread's tool servers once, with the thread: trying again means a restart (same thread). */
  async reconnectTools(_names: string[]): Promise<"restart"> {
    return "restart";
  }

  /** Taken per turn (turn/start's effort), so it applies from the next message. */
  async setSpeed(speed: Speed): Promise<"applied"> {
    this.speed = speed;
    return "applied";
  }

  /** SIGTERM (SIGKILL 2 s later); resolves once the process has exited. */
  kill(): Promise<void> {
    this.killed = true;
    const proc = this.proc;
    if (!proc) return Promise.resolve();
    try { proc.stdin.end(); } catch { /* already closed */ }
    return stopChild(proc);
  }

  // ---- transport ----

  private event(e: ChatEvent): void { this.emit("event", e); }

  private alive(): boolean {
    const stdin = this.proc?.stdin;
    return !!stdin && !stdin.destroyed && stdin.writable;
  }

  private write(o: Json): void {
    if (this.alive()) this.proc!.stdin.write(JSON.stringify(o) + "\n");
  }

  private request(method: string, params: Json): Promise<Json> {
    if (!this.alive()) return Promise.reject(new Error("The assistant isn't running."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ method, id, params });
    });
  }

  private respond(id: number, result: Json): void { this.write({ id, result }); }

  private onLine(line: string): void {
    let m: Json;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m !== "object") return;
    if (typeof m.method === "string") {
      if (m.id !== undefined) this.onServerRequest(m.method, m.id, m.params ?? {});
      else this.onNotification(m.method, m.params ?? {});
      return;
    }
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message ?? "Codex returned an error."));
      else p.resolve(m.result ?? {});
    }
  }

  private onClose(code: number | null): void {
    for (const p of this.pending.values()) p.reject(new Error("Codex stopped."));
    this.pending.clear();
    this.proc = null;
    if (this.working) {
      if (!this.killed) this.event({ type: "error", text: "The assistant stopped unexpectedly." });
      this.endTurn(true);
    }
    this.approvals.clear();
    this.emit("exit", { code });
  }

  private endTurn(stopped: boolean): void {
    if (!this.working) return;
    this.working = false;
    this.turnId = null;
    this.wantInterrupt = false;
    this.approvals.clear();
    this.filePaths.clear();
    this.steerLater = [];
    for (const id of [...this.steered]) this.unread(id); // before the turn ends, so they go after it
    this.event({ type: "turn-end", stopped });
  }

  // ---- server requests (approvals) ----

  private onServerRequest(method: string, id: number, p: Json): void {
    const permissionId = `codex-${id}`;
    if (method === "item/commandExecution/requestApproval") {
      // The fence. With the thread's policy (on-request, workspace-write or read-only) Codex asks before a command only
      // to run it outside its sandbox, or for one it judges risky, and the request doesn't say which: Codex 0.178 has no
      // field for it, and the model's reason is optional. So every one is refused, whatever freedom the user chose, and
      // the command's row ends declined.
      this.refuse(id, COMMAND_FENCE_MESSAGE, COMMAND_REFUSED);
    } else if (method === "item/fileChange/requestApproval") {
      if (!this.filesInside(p)) return this.refuse(id, FENCE_MESSAGE, FILES_REFUSED);
      this.approvals.set(permissionId, { kind: "file", serverId: id });
      this.event({ type: "permission", id: permissionId, title: "Allow: Change files", detail: this.fileDetail.get(p.itemId) ?? p.reason ?? "", canAlways: true });
    } else if (method === "mcpServer/elicitation/request") {
      this.onElicitation(id, p);
    } else {
      this.write({ id, error: { code: -32601, message: `Not supported by ${APP_NAME}` } });
    }
  }

  /**
   * The fence refuses a request: Codex is told no, then why. A decline carries no reason, so the words go in as a
   * message it reads at its next step (turn/steer, under an id of the app's own: it never shows as the user's). The chat
   * says so in place of a card.
   */
  private refuse(id: number, why: string, notice: string): void {
    this.respond(id, { decision: "decline" });
    if (this.working) {
      const told = { id: `fence-${crypto.randomUUID()}`, input: { text: why, images: [] } };
      if (this.turnId) this.sendSteer(told.id, told.input);
      else this.steerLater.push(told);
    }
    this.event({ type: "error", text: notice });
  }

  /** A file change whose every path (and grantRoot, if it asks for one) is inside the roots. One whose paths weren't
   * all read, or that Codex never showed, isn't: the fence fails closed. A relative path is read from Codex's folder. */
  private filesInside(p: Json): boolean {
    const paths = typeof p.itemId === "string" ? this.filePaths.get(p.itemId) : null;
    if (!paths?.length) return false;
    const grant = p.grantRoot ?? null;
    if (grant !== null && (typeof grant !== "string" || !grant)) return false;
    return [...paths, ...(grant ? [grant] : [])].every((f) =>
      (path.isAbsolute(f) || !!this.cwd) && insideRoots(path.isAbsolute(f) ? f : `${this.cwd}${path.sep}${f}`, this.roots));
  }

  /** Takes in a file change's paths (its item, or a later patch update): each change's path and any new name it moves to. */
  private notePaths(id: unknown, changes: unknown): void {
    if (typeof id !== "string" || !id) return;
    const seen = this.filePaths.get(id);
    if (seen === null) return;
    const more: string[] = [];
    let ok = Array.isArray(changes);
    for (const c of ok ? (changes as unknown[]) : []) {
      const ch = c as Json | null;
      const to = ch?.kind?.move_path ?? ch?.kind?.movePath ?? null;
      if (typeof ch?.path !== "string" || !ch.path || (to !== null && (typeof to !== "string" || !to))) ok = false;
      else more.push(ch.path, ...(to ? [to] : []));
    }
    this.filePaths.set(id, ok ? [...(seen ?? []), ...more] : null);
  }

  private onElicitation(id: number, p: Json): void {
    const meta = p._meta ?? {};
    if (meta.codex_approval_kind !== "mcp_tool_call") {
      this.respond(id, { action: "decline", content: null, _meta: null });
      this.event({ type: "error", text: "The assistant asked for input this app can't show yet." });
      return;
    }
    const tool = `${p.serverName ?? ""}/${meta.tool_name ?? ""}`;
    if (this.always.has(tool)) {
      this.respond(id, { action: "accept", content: {}, _meta: null });
      return;
    }
    const detail = (meta.tool_params_display ?? []).map((d: Json) => `${d.display_name ?? d.name}: ${d.value}`).join(", ");
    this.approvals.set(`codex-${id}`, { kind: "mcp", serverId: id, tool });
    this.event({ type: "permission", id: `codex-${id}`, title: `Allow: ${toolLabel(meta.tool_name ?? "")}`, detail, canAlways: true, tool });
  }

  // ---- notifications ----

  private onNotification(method: string, p: Json): void {
    // A sub-agent runs in its own thread: its turn ending must not end ours.
    if (typeof p.threadId === "string" && this.threadId && p.threadId !== this.threadId) return;
    switch (method) {
      case "turn/started":
        this.setTurnId(p.turn?.id);
        return;
      case "item/started":
      case "item/completed":
        this.onItem(p.item ?? {}, method === "item/completed");
        return;
      case "item/agentMessage/delta":
        this.event({ type: "text", id: p.itemId, delta: p.delta ?? "" });
        return;
      case "item/reasoning/summaryTextDelta":
        this.event({ type: "thinking", id: p.itemId, delta: p.delta ?? "" });
        return;
      case "item/fileChange/patchUpdated": // the changes of a patch still being written
        this.notePaths(p.itemId, p.changes);
        return;
      case "mcpServer/startupStatus/updated": {
        const name = typeof p.name === "string" ? p.name : "";
        if (!name || p.status === "starting") return;
        const why = p.error?.message ?? p.error ?? p.failureReason;
        this.toolState.set(name, p.status === "ready" && !p.error
          ? { name, ok: true } : { name, ok: false, ...(why ? { error: String(why).slice(0, 300) } : {}) });
        this.emit("tools", [...this.toolState.values()]);
        return;
      }
      case "error":
        if (!p.willRetry) {
          this.lastError = p.error?.message ?? "Codex reported an error.";
          this.event({ type: "error", text: this.lastError });
        }
        return;
      case "turn/completed": {
        const turn = p.turn ?? {};
        if (turn.status === "failed") {
          const text = turn.error?.message ?? "The turn failed.";
          if (text !== this.lastError) this.event({ type: "error", text });
        }
        this.endTurn(turn.status === "interrupted");
        return;
      }
      default:
        return; // unknown notifications are normal across codex versions
    }
  }

  private onItem(item: Json, done: boolean): void {
    const id: string = item.id;
    switch (item.type) {
      case "agentMessage":
        this.event({ type: "text", id, text: item.text ?? "" });
        return;
      case "userMessage": // ours carries the id we gave it (turn/steer's clientUserMessageId)
        if (typeof item.clientId === "string" && this.steered.delete(item.clientId)) this.emit("taken", item.clientId);
        return;
      case "reasoning": {
        if (!done) return;
        const text = (item.summary ?? []).join("\n");
        if (text) this.event({ type: "thinking", id, text });
        return;
      }
      case "commandExecution":
        this.event({
          type: "tool", id, name: "commandExecution", title: "Run a command",
          detail: commandText(item),
          status: done ? ITEM_STATUS[item.status] ?? "done" : "running",
          ...(done ? { output: item.aggregatedOutput ?? "" } : {}),
        });
        return;
      case "fileChange": {
        const detail = (item.changes ?? []).map((c: Json) => c.path).join(", ");
        this.fileDetail.set(id, detail);
        this.notePaths(id, item.changes);
        this.event({ type: "tool", id, name: "fileChange", title: "Change files", detail, status: done ? ITEM_STATUS[item.status] ?? "done" : "running" });
        return;
      }
      case "mcpToolCall": {
        const name = `mcp__${item.server}__${item.tool}`;
        const failed = done && (item.error || item.status === "failed");
        const output = failed
          ? item.error?.message ?? ""
          : (item.result?.content ?? []).filter((c: Json) => c.type === "text").map((c: Json) => c.text).join("\n");
        this.event({
          type: "tool", id, name, title: toolLabel(name), ...(done ? {} : { detail: JSON.stringify(item.arguments ?? {}) }),
          status: !done ? "running" : failed ? "error" : "done",
          ...(done ? { output } : {}),
        });
        return;
      }
      default:
        return;
    }
  }
}

/** A command item's or approval's script: `command` with Codex's shell wrapper taken off. */
function commandText(x: Json): string {
  if (typeof x.command === "string" && x.command) return shellScript(x.command);
  return (x.commandActions ?? []).map((a: Json) => a?.command).filter((c: unknown) => typeof c === "string" && c).join(" && ");
}

// A bare shell name, or one in the system's own shell folders: anything else named "bash" could be a script anyone
// (another agent) put in the set's folder, so it shows as the whole command.
const SHELL = /^(?:\/bin\/|\/usr\/bin\/|\/usr\/local\/bin\/|\/opt\/homebrew\/bin\/)?(?:zsh|bash|sh|dash)\s+(?:-lc|-cl|-c|-l\s+-c)\s+([\s\S]+)$/;

/**
 * Codex runs commands as `/bin/zsh -lc '<script>'`: the script, unquoted the way the shell would. Anything else (a
 * shell from another folder, or a wrapper it can't read exactly, such as $'…' quoting or extra arguments) comes back
 * unchanged.
 */
export function shellScript(command: string): string {
  const m = SHELL.exec(command);
  if (!m) return command;
  const word = oneShellWord(m[1].trim());
  return word === null || word === "" ? command : word;
}

/** The value of `s` read as exactly one POSIX shell word, or null. */
function oneShellWord(s: string): string | null {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      out += s.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      for (;;) {
        if (i >= s.length) return null;
        const d = s[i];
        if (d === '"') { i++; break; }
        if (d === "\\" && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
          if (s[i + 1] !== "\n") out += s[i + 1];
          i += 2;
          continue;
        }
        if (d === "$" || d === "`") return null; // expansions: show the command as written
        out += d;
        i++;
      }
    } else if (c === "\\") {
      if (i + 1 >= s.length) return null;
      if (s[i + 1] !== "\n") out += s[i + 1];
      i += 2;
    } else if (/\s/.test(c) || "$`;&|<>()".includes(c)) {
      return null; // a second word, an expansion or shell syntax outside quotes
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
