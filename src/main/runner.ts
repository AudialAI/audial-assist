// Which agent runs, in which set's workspace: start (resuming that set's chat), switch agent, follow Live when
// another set opens, and notice when the agent exits.
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { AGENT_NAMES, hasTerminalView, type AgentId, type ChatStyle, type LaunchSpec, type Speed, type Workspace } from "../shared/types";
import type { ChatEvent } from "../shared/chat";
import { ResumeFailedError } from "./chat/adapter";
import type { ChatSession } from "./chat/session";
import type { TerminalSession } from "./terminal/session";
import { validChatId } from "./agents/chatid";
import { chatFor, forgetChat, openWorkspace, saveChat, setLastAgent } from "./workspace";
import { NOT_RECORDED, type WorkSteps } from "./undo/steps";

export interface RunnerDeps {
  terminal: () => TerminalSession;
  makeLaunch: (agent: AgentId, ws: Workspace, resumeId: string | null, newSessionId: string | null, style: ChatStyle) => Promise<LaunchSpec>;
  /** The view this assistant starts in: the one the user chose, if it has it (shared/types.ts viewFor). A chat that
   * can't start falls back to the terminal for that run, for an assistant that has one. */
  style: (agent: AgentId) => ChatStyle;
  /** spec: the launch it runs (its adapter can depend on it: OpenCode 2's). */
  chat: (agent: AgentId, logFile: string, ws: Workspace, spec: LaunchSpec) => ChatSession;
  /** The set's work folder, where what the assistant changes becomes undoable actions (undo/steps.ts). */
  steps?: (ws: Workspace, agent: AgentId) => WorkSteps;
  configDir: (ws: Workspace) => string;
  env: () => Promise<Record<string, string>>;
  live: { state: { set_id?: string | null }; saveChatInSet(agent: AgentId, chatId: string): Promise<void>;
    forgetChatInSet(agent: AgentId): Promise<void>; chatsFromSet(): Promise<Partial<Record<string, string>>> };
  /** `history`: the id the reply's own records carry in History (its chat turn, or the terminal's), for Undo this
   * turn. */
  turns: { agentExited(history?: string | null): Promise<void>;
    endTurn(agent: AgentId, payload: any, launch?: string | null, opts?: { history?: string | null }): Promise<unknown> };
  agent: () => AgentId | null;
}

const FAST_FAIL_MS = 5000;
/** stop() waits this long at most for the assistant's process to exit (Quit, Restart, Switch AI, another set). */
const STOP_WAIT_MS = 3000;
/** What the user is told when a terminal launch that must report it started (LaunchSpec.readyWithinMs) didn't. */
export const NOT_READY_NOTICE = "Assist stopped the assistant: Assist's OpenCode plugin, which makes sure every change can be undone, "
  + "didn't start. Install OpenCode 2.7.0, then restart the assistant.";

/** What the window shows while a terminal launch's input is held (LaunchSpec.readyWithinMs). */
export const HOLDING_TEXT = "Starting OpenCode's undo protection…";

export class AgentRunner extends EventEmitter {
  workspace: Workspace | null = null;
  agent: AgentId | null = null;
  session: TerminalSession | null = null;
  chat: ChatSession | null = null;
  /** A chat whose assistant exited by itself: the window can still read it (it says the assistant stopped) until the
   * next start or stop clears it. */
  exitedChat: ChatSession | null = null;
  /** A chat session whose start() hasn't finished; stop() kills it. */
  private starting: ChatSession | null = null;
  /** The style of the running session (after any fallback to the terminal). */
  style: ChatStyle = "terminal";
  launchId: string | null = null;
  private targetSet: string | null = null;
  /** Set by stop() (Quit): a start still on its way (a failed start's fallback, say) spawns nothing. A new start clears it. */
  private closing = false;
  private queue: Promise<void> = Promise.resolve();
  private size = { cols: 100, rows: 30 };
  /** The terminal view's record of the work folder: one action per turn; `turn`, the id the open one's record
   * carries. */
  private term: { steps: WorkSteps; agent: AgentId; failed: boolean; turn: string | null } | null = null;

  /** Launches whose plugin said it started (pluginReady), and the timer that stops the one that hasn't. */
  private readied = new Set<string>();
  private readyTimer: NodeJS.Timeout | null = null;
  /** What was typed and pasted for a launch whose plugin hasn't said it started yet: none of it reaches the agent
   * until then (then it all does), and it is dropped if the launch is stopped. */
  private held: { launchId: string; keys: string[]; pastes: string[] } | null = null;

  constructor(private deps: RunnerDeps) { super(); }

  /** A launch's plugin has started (OpenCode 2's, the fence: the hub's plugin-ready). */
  pluginReady(launch: string | null): void {
    if (!launch) return;
    this.readied.add(launch);
    if (launch === this.launchId && this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
    const h = this.held;
    if (h?.launchId !== launch) return;
    this.held = null;
    this.emit("holding", null);
    for (const k of h.keys) this.session?.write(k);
    for (const t of h.pastes) this.emit("paste", t);
  }

  private release(): void {
    if (!this.held) return;
    this.held = null;
    this.emit("holding", null);
  }

  /** The terminal view: stops this launch unless its plugin says it started within `ms`. */
  private requireReady(launchId: string, ms: number): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    if (this.readied.has(launchId)) return;
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      void this.serial(async () => {
        if (this.launchId !== launchId || !this.session || this.readied.has(launchId)) return;
        this.emit("notice", NOT_READY_NOTICE);
        await this.halt();
        this.emit("exited", { code: null });
      });
    }, ms);
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  async onSetChanged(setId: string, name: string): Promise<void> {
    if (this.targetSet === setId) {
      if (this.workspace?.id === setId && name && name !== this.workspace.state.name) this.workspace = openWorkspace(setId, name);
      return;
    }
    this.targetSet = setId;
    this.closing = false;
    return this.serial(async () => {
      const ws = openWorkspace(setId, name);
      const agent = ws.state.lastAgent ?? this.deps.agent();
      if (!agent) { this.workspace = ws; return; }
      await this.guarded(ws, agent);
    });
  }

  startFor(ws: Workspace, agent: AgentId): Promise<void> {
    this.targetSet = ws.id;
    this.closing = false;
    return this.serial(() => this.guarded(ws, agent));
  }

  /** Start, and if that fails say why and forget the target, so the next set event or Restart tries again. */
  private async guarded(ws: Workspace, agent: AgentId, fresh = false): Promise<void> {
    try {
      await this.startNow(ws, agent, fresh);
    } catch (e: any) {
      this.targetSet = this.session ? this.workspace?.id ?? null : null;
      this.workspace = this.workspace ?? ws;
      if (!e?.shown) this.emit("notice", `Couldn't start ${agent}: ${e?.message ?? e}`); // shown: makeLaunch said why
      this.emit("failed", "assistant_start_failed", e); // an error report, if the user shares (TELEMETRY.md)
    }
  }

  switchAgent(agent: AgentId): Promise<void> {
    if (!this.workspace) return Promise.resolve();
    return this.startFor(this.workspace, agent);
  }

  restart(): Promise<void> {
    if (!this.workspace || !this.agent) return Promise.resolve();
    return this.startFor(this.workspace, this.agent);
  }

  /**
   * Try the chat's failed tool servers again: in place where the CLI can, otherwise (or with `restart`: servers that
   * must start differently next time) by restarting the assistant on the same chat, once a reply in progress ended.
   */
  async reconnectTools(names: string[], opts: { restart?: boolean } = {}): Promise<void> {
    const chat = this.chat;
    if (!chat || !names.length) return;
    if (!opts.restart && (await chat.reconnectTools(names)) !== "restart") return;
    if (chat.state.working) {
      await new Promise<void>((resolve) => {
        const done = () => { chat.off("turn-end", done); chat.off("exit", done); resolve(); };
        chat.on("turn-end", done);
        chat.on("exit", done);
      });
    }
    return this.serial(async () => {
      if (this.chat === chat) await this.restartOnSameChat(chat);
    });
  }

  /** Restart the running chat's assistant on the same chat, with the model the user picked; a chat with nothing in it
   * starts afresh (Claude Code keeps a chat only once a turn ran). Runs inside serial(). */
  private async restartOnSameChat(chat: ChatSession): Promise<void> {
    const ws = this.workspace;
    const agent = this.agent;
    if (!ws || !agent) return;
    const model = chat.pickedModel;
    this.targetSet = ws.id;
    await this.guarded(ws, agent, !chat.hasHistory);
    if (model && this.chat && this.agent === agent) await this.chat.setModel(model).catch(() => {});
  }

  /**
   * New chat: the running assistant stops and its process exits (as on Quit) before anything new starts, so
   * assistants never pile up. The old chat is forgotten in the app and in the Live set, so no later launch reopens
   * it, and the same assistant starts an empty chat for the same set.
   */
  newChat(): Promise<void> {
    const ws = this.workspace;
    const agent = this.agent;
    if (!ws || !agent) return Promise.resolve();
    this.targetSet = ws.id;
    this.closing = false;
    return this.serial(async () => {
      await this.halt();
      forgetChat(ws, agent);
      if (this.liveHas(ws)) await this.deps.live.forgetChatInSet(agent).catch(() => {});
      await this.guarded(ws, agent, true);
    });
  }

  /**
   * The user changed the speed (already saved, so the next launch uses it). The running chat takes it from its next
   * message; one that can take it only at launch (Claude Code going back to Thorough) restarts on the same chat, with
   * the model the user picked. A chat with nothing in it starts afresh (Claude Code keeps a chat only once a turn ran).
   * A terminal takes it at its next start.
   */
  setSpeed(speed: Speed): Promise<void> {
    return this.serial(async () => {
      const chat = this.chat;
      const ws = this.workspace;
      const agent = this.agent;
      if (!chat || !ws || !agent) return;
      const how = await chat.setSpeed(speed).catch(() => "restart" as const); // refused: the launch flag does it
      if (how !== "restart" || this.chat !== chat) return;
      await this.restartOnSameChat(chat);
    });
  }

  /**
   * Stops the running assistant and waits (up to STOP_WAIT_MS) for its process to exit; a start already on its way
   * starts nothing more (Quit).
   */
  async stop(): Promise<void> {
    this.closing = true;
    await this.halt();
  }

  /** Stops whatever runs or is starting, before the next start (or for stop()). */
  private async halt(): Promise<void> {
    if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
    this.release(); // what was held for it is dropped
    const s = this.session;
    const c = this.chat;
    const st = this.starting;
    const ended = this.exitedChat;
    if (!s && !c && !st && !ended) return;
    this.session = null;
    this.chat = null;
    this.starting = null;
    this.exitedChat = null;
    // A stop the app makes (Quit, Restart, Switch AI, another set) ends the terminal's turn too.
    const termTurn = this.termEnd();
    this.term = null;
    const exits: Promise<void>[] = [];
    if (st && st !== c) { st.removeAllListeners(); exits.push(st.kill()); }
    s?.removeAllListeners(); // its last output and its exit are no longer this runner's
    s?.kill();
    if (c) { c.removeAllListeners(); exits.push(c.kill()); }
    if (c || st || ended) this.emit("chat-reset"); // the old chat leaves the window while the next one starts
    if (exits.length) await waitAtMost(Promise.all(exits), STOP_WAIT_MS);
    // The open turn ends with the id its reply's records carry (a chat cut off records them as it's killed).
    if (s || c || st) await this.deps.turns.agentExited(termTurn ?? c?.cutOff ?? st?.cutOff ?? null);
  }

  private async startNow(ws: Workspace, agent: AgentId, fresh = false, style: ChatStyle = this.deps.style(agent)): Promise<void> {
    await this.halt();
    if (this.closing) return; // each await below may have let a Quit in: nothing new starts after one
    let resumeId = fresh ? null : chatFor(ws, agent);
    if (!resumeId && !fresh) {
      try {
        const fromSet = (await this.deps.live.chatsFromSet())[agent];
        resumeId = validChatId(agent, fromSet) ? fromSet : null; // the set may come from anywhere
      } catch { /* Live not there */ }
      if (resumeId) saveChat(ws, agent, resumeId);
    }
    if (this.closing) return;
    let newId: string | null = null;
    if (!resumeId && agent === "claude") {
      newId = crypto.randomUUID(); // Claude Code takes the chat id up front: save it before it starts
      saveChat(ws, agent, newId);
      if (this.liveHas(ws)) this.deps.live.saveChatInSet(agent, newId).catch(() => {});
    }
    const spec = await this.deps.makeLaunch(agent, ws, resumeId, newId, style);
    if (this.closing) return;
    const launchId = crypto.randomUUID();
    spec.env = { ...spec.env, AUDIAL_LAUNCH_ID: launchId };
    if (style === "chat") return this.startChat(ws, agent, spec, launchId, fresh);
    const session = this.deps.terminal();
    const startedAt = Date.now();
    session.on("data", (d: string) => this.emit("data", d));
    session.on("exit", (e: { code: number | null }) => {
      if (this.session !== session) return;
      const termTurn = this.termEnd(); // gone by itself: what its turn changed is recorded now
      this.term = null;
      this.session = null;
      void this.deps.turns.agentExited(termTurn);
      if (resumeId && e.code !== 0 && Date.now() - startedAt < FAST_FAIL_MS) {
        this.emit("notice", "Couldn't reopen this set's last chat, so the assistant started a new one.");
        void this.serial(() => this.startNow(ws, agent, true, "terminal"));
        return;
      }
      this.emit("exited", e);
    });
    const env = await this.deps.env();
    if (this.closing) return;
    // OpenCode 2: its fence is its plugin, so nothing the user types or pastes reaches it until the plugin says it
    // started (requireReady stops it if it doesn't).
    if (spec.readyWithinMs && !this.readied.has(launchId)) {
      this.held = { launchId, keys: [], pastes: [] };
      this.emit("holding", HOLDING_TEXT);
    }
    session.start(spec, env, this.size.cols, this.size.rows);
    this.session = session;
    this.workspace = ws;
    this.agent = agent;
    this.launchId = launchId;
    this.term = this.deps.steps ? { steps: this.deps.steps(ws, agent), agent, failed: false, turn: null } : null;
    // No prompt hook: a turn runs from the launch (a turn stopped before it is recorded first), then from each turn's end.
    if (agent !== "claude") this.termBegin();
    this.setStyle("terminal");
    setLastAgent(ws, agent);
    this.emit("launch", launchId);
    this.emit("started", { agent, workspace: ws, resumed: !!resumeId });
    if (spec.readyWithinMs) this.requireReady(launchId, spec.readyWithinMs);
  }

  private setStyle(style: ChatStyle): void {
    this.style = style;
    this.emit("chat-reset");
    this.emit("style", style);
  }

  /** The chat view: a refused resume starts a fresh chat; any other failure shows the terminal for this run, or (an
   * assistant without one: Codex) is a failed start. */
  private async startChat(ws: Workspace, agent: AgentId, spec: LaunchSpec, launchId: string, fresh: boolean): Promise<void> {
    const env = await this.deps.env();
    if (this.closing) return;
    const session = this.deps.chat(agent, path.join(this.deps.configDir(ws), `chat-${agent}.json`), ws, spec);
    session.on("event", (seq: number, e: ChatEvent) => this.emit("chat", seq, e));
    session.on("chat-id", (id: string) => { void this.saveChatFor(ws, agent, id); });
    session.on("turn-end", (e?: { turn?: string | null }) => {
      void this.deps.turns.endTurn(agent, {}, launchId, { history: e?.turn ?? null }).catch(() => {});
    });
    session.on("permission", (p: { id: string; title: string }) => this.emit("permission", p));
    // Its first report can come before start() resolves: a session still starting counts as this one.
    session.on("tools", (servers: unknown) => { if (this.chat === session || this.starting === session) this.emit("tools", servers); });
    session.on("exit", (e: { code: number | null }) => {
      if (this.chat !== session) return;
      this.chat = null;
      this.exitedChat = session;
      void this.deps.turns.agentExited(session.cutOff);
      this.emit("exited", e);
    });
    this.starting = session;
    try {
      await session.start(spec, env);
    } catch (e: any) {
      if (this.starting !== session) return; // stop() cancelled this start
      this.starting = null;
      session.removeAllListeners();
      await waitAtMost(session.kill(), STOP_WAIT_MS); // before the next start uses the same chat id or files
      if (this.closing) return; // Quit while it was exiting: no fallback
      if (e instanceof ResumeFailedError && !fresh) {
        this.emit("notice", "Couldn't reopen this set's last chat, so the assistant started a new one.");
        return this.startNow(ws, agent, true, "chat");
      }
      if (!hasTerminalView(agent)) throw e;
      this.emit("notice", `Couldn't open the chat view for ${AGENT_NAMES[agent]} (${e?.message ?? e}). Showing the terminal instead.`);
      this.emit("failed", "chat_view_failed", e);
      return this.startNow(ws, agent, fresh || !spec.chat?.resumeId, "terminal"); // never resume an id that was only just made up
    }
    if (this.starting !== session) { session.removeAllListeners(); void session.kill(); return; } // stop() cancelled this start
    this.starting = null;
    this.chat = session;
    this.workspace = ws;
    this.agent = agent;
    this.launchId = launchId;
    setLastAgent(ws, agent);
    this.emit("launch", launchId);
    this.emit("started", { agent, workspace: ws, resumed: !!spec.chat?.resumeId });
    this.setStyle("chat");
  }

  async onChatId(agent: AgentId, chatId: string): Promise<void> {
    if (this.workspace) await this.saveChatFor(this.workspace, agent, chatId);
  }

  private liveHas(ws: Workspace): boolean { return this.deps.live.state.set_id === ws.id; }

  /** Save a chat id for the set it belongs to (a session announces it while still starting, before this.workspace moves). */
  private async saveChatFor(ws: Workspace, agent: AgentId, chatId: string): Promise<void> {
    if (!validChatId(agent, chatId) || chatFor(ws, agent) === chatId) return;
    saveChat(ws, agent, chatId);
    // Live writes into the set it has open now: only that set may take this id.
    if (this.liveHas(ws)) await this.deps.live.saveChatInSet(agent, chatId).catch(() => {});
  }

  /** Claude Code's prompt hook in the terminal view: a turn starts. One left open (stopped with Esc, which sends no
   * end, or by a restart) is recorded first; returns the id its record carries (null: none was open). */
  terminalPrompt(launch: string | null): string | null {
    return this.termFor(launch) ? this.termBegin() : null;
  }

  /** A turn's end in the terminal view: what it changed in the work folder becomes one action in History. Returns the
   * id its record carries (null: no turn of this assistant's was open). */
  terminalTurnEnd(launch: string | null): string | null {
    if (!this.termFor(launch)) return null;
    const ended = this.termEnd();
    if (this.term?.agent !== "claude") this.termBegin();
    return ended;
  }

  /** The terminal view's record, for a hook from the assistant running now (not one the app replaced). */
  private termFor(launch: string | null) {
    return this.session && (!launch || launch === this.launchId) ? this.term : null;
  }

  /** Returns the id the turn left open carries (recorded now), or null. */
  private termBegin(): string | null {
    const t = this.term;
    if (!t) return null;
    const left = t.turn;
    t.failed = false;
    t.turn = crypto.randomUUID();
    const open = { source: t.agent, tool: "terminal", title: "Changes made in the terminal", turn: t.turn };
    if (!t.steps.begin(open)) this.termFailed();
    return left;
  }

  /** Returns the id the ended turn's record carries, or null when none was open. */
  private termEnd(): string | null {
    const t = this.term;
    if (!t) return null;
    const ended = t.turn;
    t.turn = null;
    if (!t.steps.end()) this.termFailed();
    return ended;
  }

  private termFailed(): void {
    if (!this.term || this.term.failed) return;
    this.term.failed = true;
    this.emit("notice", NOT_RECORDED);
  }

  write(data: string): void {
    if (this.held) { this.held.keys.push(data); return; }
    this.session?.write(data);
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
    this.session?.resize(cols, rows);
  }

  /** Put text in the agent's prompt (the renderer pastes it); the user presses Enter themselves. */
  paste(text: string): void {
    if (this.held) { this.held.pastes.push(text.replace(/[\r\n]+$/, "")); return; }
    this.emit("paste", text.replace(/[\r\n]+$/, ""));
  }
}

/** Resolves when `p` settles or after `ms`, whichever comes first. */
function waitAtMost(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    p.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
  });
}
