// One agent's chat: owns the transcript (the reducer's state), numbers each event so a window that attaches late can
// rebuild it, and keeps the transcript on disk so the same chat reopens with its history.
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Attached } from "../../shared/attach";
import { applyChatEvent, emptyChat, settledItems, type AudialOffer, type ChatDecision, type ChatEvent, type ChatInput, type ChatItem, type ChatModel, type ChatPart, type ChatState } from "../../shared/chat";
import type { AgentId, LaunchSpec, Speed } from "../../shared/types";
import type { ChatAdapter, ToolServer } from "./adapter";
import { imageMime } from "./util";
import { quotePath } from "../../shared/attach";
import { TurnWatch, type TurnSoFar } from "./stops";
import { isAssistTool, NOT_RECORDED, stepTitle, type WorkSteps } from "../undo/steps";
import { AudialCalls, audialToolOf, RESULTS_NOT_RECORDED, type ResultRecorder } from "../undo/results";

/**
 * Events: "event" (seq: number, e: ChatEvent), "chat-id" (id), "turn-end" ({stopped, turn: the id the reply's records
 * carry in History, or null}), "permission" ({id, title}),
 * "exit" ({code}), "tools" (servers: ToolServer[]).
 */
/** What goes before a message: text, or text plus `sent`, called once the message has really gone. */
export type ChatContext = string | { text: string; sent?: () => void };

/**
 * The app's own say on a permission request, by the tool it is about: the usual card (pass), an answer without one,
 * or the card that offers one of Audial's jobs to a user without a plan (`declined`: what the assistant is told if the
 * user turns it down). See main/audial/gate.ts. `credits`: the usual card, for one of Audial's jobs (it says so).
 */
export type PermissionGate = (tool: string | undefined, turn?: TurnSoFar) =>
  | { do: "pass"; credits?: boolean } | { do: "allow" } | { do: "deny"; message: string } | { do: "offer"; audial: AudialOffer; declined: string };

/** A message sent while a reply runs. steered: handed to the assistant, which reads it after its current step. */
interface Waiting { id: string; at: number; text: string; files: Attached[]; steered: boolean }
interface Outgoing { id: string; at: number; text: string; files: Attached[] }

/** Stop takes back what waits before stopping the reply, waiting at most this long for the assistant to answer. */
const STOP_WAIT_MS = 1000;

export class ChatSession extends EventEmitter {
  private st: ChatState = emptyChat();
  private seq = 0;
  private chatId: string | null = null;
  private dead = false;
  private resumed = false;
  private picked: string | null = null;
  readonly agent: AgentId;
  private readonly adapter: ChatAdapter;
  private readonly logFile: string;
  private readonly now: () => number;
  private readonly context?: () => ChatContext | Promise<ChatContext>;
  private readonly steerContext?: () => string;
  private readonly gate?: PermissionGate;
  /** Offers on screen: what the assistant is told if the user turns each down. */
  private readonly declined = new Map<string, string>();
  /** A message waiting for its context (Live's changes) before it goes; Stop cancels it. */
  private waiting: object | null = null;
  /** Messages sent while a reply runs, oldest first, until the assistant reads them or they are taken back. */
  private queue: Waiting[] = [];
  /** Cards with no Always (Audial jobs that use credits): an "always" for one is answered "once". */
  private onceOnly = new Set<string>();
  /** Stop or ↑ is taking the queue back: nothing more is handed to the assistant meanwhile. */
  private takingBack = false;
  /** Where the turn now running starts in the items (its first user message). */
  private readonly turn = new TurnWatch();
  /** Records what the assistant's own tools change in the set's work folder (undo/steps.ts). */
  private readonly steps?: WorkSteps;
  /** The turn those records belong to (its first message's id), its tool calls already recorded, and whether the chat
   * has said that one couldn't be (a step, or Audial's results). */
  private stepTurn: { id: string; done: Set<string>; failed: boolean; resultsFailed?: boolean } | null = null;
  /** The id the records carry of a reply an exit or a stop cut off (null: none), for the turn tracker. */
  cutOff: string | null = null;
  /** Records what each of Audial's tool calls downloads (undo/results.ts). */
  private readonly audial?: AudialCalls;

  /**
   * `context`: text to put before each message the assistant is sent (not shown in the chat). `steerContext`: the
   * same for a message it reads mid-reply (only the [Live] line: Live's changes then are partly the reply's own).
   * `steps`: the set's work folder, where each of the assistant's own tool calls that changes it becomes an action.
   * `results`: Audial's results folder, where what each of its tool calls downloads becomes an action.
   */
  constructor(opts: {
    agent: AgentId; adapter: ChatAdapter; logFile: string; now?: () => number;
    context?: () => ChatContext | Promise<ChatContext>; steerContext?: () => string; gate?: PermissionGate; steps?: WorkSteps;
    results?: ResultRecorder;
  }) {
    super();
    this.agent = opts.agent;
    this.adapter = opts.adapter;
    this.logFile = opts.logFile;
    this.now = opts.now ?? Date.now;
    this.gate = opts.gate;
    this.context = opts.context;
    this.steerContext = opts.steerContext;
    this.steps = opts.steps;
    this.audial = opts.results ? new AudialCalls(opts.results) : undefined;
  }

  get state(): ChatState { return this.st; }
  /** A chat to resume on a restart: it was resumed, or something was said in it (else there is nothing to keep). */
  get hasHistory(): boolean { return this.resumed || this.st.items.length > 0; }
  /** The model the user picked in this session (to pick again after a restart), or null. */
  get pickedModel(): string | null { return this.picked; }
  snapshot(): { state: ChatState; seq: number } { return { state: this.st, seq: this.seq }; }

  async start(spec: LaunchSpec, baseEnv: Record<string, string>): Promise<void> {
    const resumeId = spec.chat?.resumeId ?? null;
    if (resumeId) {
      this.resumed = true;
      this.chatId = resumeId;
      const items = this.load();
      if (items && items.chatId === resumeId) this.st = { ...emptyChat(), items: settledItems(items.items) };
    }
    this.audial?.begin(); // what Audial made before the chat is no call's (each turn's start looks again)
    this.adapter.on("event", (e: ChatEvent) => this.onEvent(e));
    this.adapter.on("chat-id", (id: string) => { this.chatId = id; this.emit("chat-id", id); });
    this.adapter.on("tools", (servers: ToolServer[]) => { if (!this.dead) this.emit("tools", servers); });
    this.adapter.on("taken", (id: string) => this.taken(id));
    this.adapter.on("steer-failed", (id: string) => this.steerFailed(id));
    this.adapter.on("exit", (x: { code: number | null }) => {
      if (this.dead) return;
      this.dead = true;
      this.settle();
      this.dropAll(); // the window puts them back in the message box
      // The message box says so, instead of quietly refusing messages. A process that never got ready is a failed
      // start, which the runner handles (a fresh chat or the terminal).
      if (this.st.ready) this.apply({ type: "exited" });
      this.save();
      this.emit("exit", x);
    });
    await this.adapter.start(spec, baseEnv);
  }

  private onEvent(ev: ChatEvent): void {
    if (this.dead && ev.type !== "turn-end") return;
    let e = ev;
    if (e.type === "permission") this.turn.permission(e.id, e.tool, e.toolId);
    if (e.type === "permission-done" && e.status === "denied") this.turn.denied(e.id);
    if (e.type === "permission" && this.gate) {
      const g = this.gate(e.tool, this.turn.soFar());
      // A job that uses credits asks every time (no Always): the card is where the user sees what it costs.
      if (g.do === "pass" && g.credits) { e = { ...e, credits: true, canAlways: false }; this.onceOnly.add(e.id); }
      if (g.do === "allow") return this.adapter.answer(e.id, "once");
      if (g.do === "deny") {
        this.turn.denied(e.id);
        return this.adapter.answer(e.id, "deny", g.message);
      }
      if (g.do === "offer") {
        this.declined.set(e.id, g.declined);
        e = { ...e, audial: g.audial, canAlways: false };
      }
    }
    const recorded = e.type === "turn-end" ? this.endSteps() : null;
    this.apply(e);
    if (e.type === "tool" && e.status) this.toolEnded(e.id, e.status);
    if (e.type === "tool" && e.status && e.status !== "running") this.recordStep(e.id);
    if (e.type === "tool") this.audialStep(e.id, e.status, e.output);
    if (e.type === "permission") this.emit("permission", { id: e.id, title: e.title });
    if (e.type === "turn-end") {
      this.save();
      this.emit("turn-end", { stopped: e.stopped, turn: recorded });
      this.afterReply(e.stopped);
    }
  }

  /** Tells the turn's watch how a tool call ended, with its name and title from the chat. */
  private toolEnded(id: string, status: string): void {
    const last = this.st.items[this.st.items.length - 1];
    const p = last?.role === "assistant" ? last.parts.find((x) => x.kind === "tool" && x.id === id) : undefined;
    if (p?.kind === "tool") this.turn.tool(id, status, p.name, p.title, p.output);
  }

  /** A turn starts: the work folder as it is now is where its steps start (one left open is recorded first). */
  private beginSteps(id: string): void {
    if (!this.steps && !this.audial) return;
    this.stepTurn = { id, done: new Set(), failed: false };
    if (this.audial && !this.audial.begin()) this.resultsFailed();
    if (this.steps && !this.steps.begin(this.replyMeta(id))) this.stepFailed();
  }

  /** How what a reply changed outside its tool calls' ends is recorded. */
  private replyMeta(turn: string) {
    return { source: this.agent, tool: "reply", title: "Changes made during the reply", turn };
  }

  /** One of the assistant's own tool calls ended: what it changed in the work folder becomes one action in History.
   * Assist's own tools keep their own records. */
  private recordStep(id: string): void {
    if (!this.steps) return;
    const p = this.toolPart(id);
    if (!p || isAssistTool(p.name)) return;
    const t = (this.stepTurn ??= { id: crypto.randomUUID(), done: new Set(), failed: false }); // a turn the assistant began itself
    if (t.done.has(id)) return;
    t.done.add(id);
    if (!this.steps.settle({ source: this.agent, tool: p.name, title: stepTitle(p.title, p.detail), turn: t.id })) this.stepFailed();
  }

  /** A tool call's row, by its name: an end that comes after a message read mid-reply also adds a row with no name. */
  private toolPart(id: string): Extract<ChatPart, { kind: "tool" }> | undefined {
    let p: Extract<ChatPart, { kind: "tool" }> | undefined;
    for (let i = this.st.items.length - 1; i >= 0 && !p?.name; i--) {
      const x = this.st.items[i].parts.find((q) => q.kind === "tool" && q.id === id);
      if (x?.kind === "tool" && (x.name || !p)) p = x;
    }
    return p;
  }

  /** An event for a tool call: when one of Audial's ends, the run folder its result names becomes one action in
   * History (undo/results.ts AudialCalls). */
  private audialStep(id: string, status: string | undefined, output: string | undefined): void {
    if (!this.audial) return;
    const p = this.toolPart(id);
    const tool = audialToolOf(p?.name);
    if (!tool) return;
    const ended = !!status && status !== "running";
    if (!this.audial.event(id, tool, ended, output ?? p?.output, this.resultMeta())) this.resultsFailed();
  }

  private resultMeta() { return { source: this.agent, turn: this.stepTurn?.id ?? null }; }

  /** The turn ends: anything its tool calls' ends didn't catch (a process it left running, say), and what Audial's calls
   * still open (a stopped reply) have downloaded so far. */
  private endSteps(): string | null {
    const id = this.stepTurn?.id ?? null; // the turn its records carry
    if (this.audial && !this.audial.finish(this.resultMeta())) this.resultsFailed();
    if (!this.stepTurn) return null;
    if (this.steps && !this.steps.end(this.replyMeta(this.stepTurn.id))) this.stepFailed();
    this.stepTurn = null;
    return id;
  }

  /** Said once in a turn: Audial's run happened, and only its record is missing. */
  private resultsFailed(): void {
    if (this.stepTurn?.resultsFailed) return;
    if (this.stepTurn) this.stepTurn.resultsFailed = true;
    this.apply({ type: "error", text: RESULTS_NOT_RECORDED });
  }

  /** Said once in a turn: the change has happened, and only its record is missing. */
  private stepFailed(): void {
    if (!this.stepTurn || this.stepTurn.failed) return;
    this.stepTurn.failed = true;
    this.apply({ type: "error", text: NOT_RECORDED });
  }

  private apply(e: ChatEvent): void {
    this.st = applyChatEvent(this.st, e);
    this.seq++;
    this.emit("event", this.seq, e);
  }

  /**
   * False when the assistant isn't ready (or is gone). While a reply runs the message waits (the chat shows it as
   * queued): an assistant that can read it mid-reply gets it at once, otherwise it goes when the reply ends. Images go
   * as images, other files as quoted paths. The chat shows the user's own text; the assistant gets the context first.
   */
  send(text: string, files: Attached[]): boolean {
    if (this.dead || !this.st.ready) return false;
    if (this.st.working || this.queue.length) {
      this.enqueue(text, files);
      return true;
    }
    this.deliver([{ id: crypto.randomUUID(), at: this.now(), text, files }]);
    return true;
  }

  /** What the assistant is sent for this text and these files, after `before`. */
  private input(text: string, files: Attached[], before: string): ChatInput {
    const isImage = (f: Attached) => f.kind === "image" && imageMime(f.path) !== null;
    const images = files.filter(isImage).map((f) => f.path);
    const others = files.filter((f) => !isImage(f)).map((f) => quotePath(f.path));
    const body = others.length ? (text ? text + "\n" : "") + others.join(" ") : text;
    return { text: before ? (body ? `${before}\n\n${body}` : before) : body, images };
  }

  /** Sends messages as one (each shows in the chat), with the context read first. */
  private deliver(msgs: Outgoing[]): void {
    this.turn.start(msgs.map((m) => m.text));
    for (const m of msgs) this.apply({ type: "user", id: m.id, at: m.at, text: m.text, files: m.files });
    this.beginSteps(msgs[0].id);
    const text = msgs.map((m) => m.text).filter(Boolean).join("\n\n");
    const files = msgs.flatMap((m) => m.files).filter((f, i, all) => all.findIndex((g) => g.path === f.path) === i);
    const go = (c: ChatContext) => {
      this.adapter.send(this.input(text, files, typeof c === "string" ? c : c.text));
      if (typeof c !== "string") c.sent?.();
    };
    const ctx = this.context?.() ?? "";
    if (!(ctx instanceof Promise)) {
      go(ctx);
      return;
    }
    const token = {};
    this.waiting = token;
    void ctx.catch((): ChatContext => "").then((c) => {
      if (this.waiting !== token || this.dead) return; // stopped or closed while Live was read
      this.waiting = null;
      go(c);
    });
  }

  private enqueue(text: string, files: Attached[]): void {
    const w: Waiting = { id: crypto.randomUUID(), at: this.now(), text, files, steered: false };
    // Never ahead of one the app still holds (that one goes first, when the reply ends).
    const behindHeld = this.queue.some((x) => !x.steered);
    this.queue.push(w);
    if (this.st.working && !behindHeld) w.steered = this.handOver(w);
    this.show(w);
  }

  /** Gives the assistant a waiting message to read after its current step; true if it took it. */
  private handOver(w: Waiting): boolean {
    if (!this.adapter.steer) return false;
    return this.adapter.steer(w.id, this.input(w.text, w.files, this.steerContext?.() ?? ""));
  }

  private show(w: Waiting): void {
    this.apply({ type: "queued", id: w.id, at: w.at, text: w.text, files: w.files, step: w.steered,
      cancellable: !w.steered || !!this.adapter.unsteer });
  }

  /** The assistant read a message it was handed: it joins the chat where the reply is now. */
  private taken(id: string): void {
    const i = this.queue.findIndex((w) => w.id === id);
    if (i < 0 || this.dead) return;
    const [w] = this.queue.splice(i, 1);
    // read mid-reply it joins this turn; read after the reply ended it starts the next one
    const starts = !this.st.working;
    if (starts) this.turn.start([w.text]);
    else this.turn.add(w.text);
    this.apply({ type: "user", id: w.id, at: w.at, text: w.text, files: w.files });
    if (starts) this.beginSteps(w.id);
    // A reply runs again (Claude Code starts one for a message it read after the last one ended): hand over the rest,
    // in order, unless they're being taken back.
    if (this.takingBack) return;
    for (const q of this.queue) {
      if (q.steered) continue;
      if (!(q.steered = this.handOver(q))) break;
      this.show(q);
    }
  }

  /** The assistant won't read a message it was handed (its reply ended first): it goes after the reply instead. */
  private steerFailed(id: string): void {
    const w = this.queue.find((x) => x.id === id);
    if (!w || !w.steered || this.dead) return;
    w.steered = false;
    this.show(w);
    this.flush();
  }

  /**
   * A reply ended. What the app holds goes now, as the next message; after a stop it goes back to the message box
   * instead. What the assistant holds it runs next by itself.
   */
  private afterReply(stopped: boolean): void {
    if (stopped) {
      this.drop(this.queue.filter((x) => !x.steered).map((w) => w.id));
      return;
    }
    this.flush();
  }

  /** Sends what the app holds, once nothing is running and the assistant holds nothing (it reads those first). */
  private flush(): void {
    if (this.dead || !this.st.ready || this.st.working || this.queue.some((w) => w.steered)) return;
    const held = this.queue.splice(0);
    if (held.length) this.deliver(held);
  }

  /** Takes these out of the queue as one change, so the window puts them back in the message box in order. */
  private drop(ids: string[]): void {
    const gone = this.queue.filter((w) => ids.includes(w.id)).map((w) => w.id);
    if (!gone.length) return;
    this.queue = this.queue.filter((w) => !gone.includes(w.id));
    this.apply({ type: "unqueued", ids: gone });
  }

  private dropAll(): void {
    this.drop(this.queue.map((w) => w.id));
  }

  /** Asks for a message back: true when the app holds it, or the assistant gave it back unread. */
  private async withdraw(w: Waiting): Promise<boolean> {
    if (!w.steered) return true;
    const back = this.adapter.unsteer ? await this.adapter.unsteer(w.id).catch(() => false) : false;
    return back && this.queue.includes(w);
  }

  /** Cancel: takes a waiting message back (the window puts it in the message box); false once the assistant read it. */
  async unqueue(id: string): Promise<boolean> {
    const w = this.queue.find((x) => x.id === id);
    if (!w || !(await this.withdraw(w))) return false;
    this.drop([id]);
    this.flush(); // what the app held behind it may go now
    return true;
  }

  /** ↑ in the message box: everything still waiting comes back to it, to edit. */
  unqueueAll(): Promise<void> {
    return this.takeAllBack();
  }

  /**
   * Stop. As in the CLI, what still waits comes back to the message box first, rather than running after the stop.
   * Then a message still waiting for Live never goes (the reply ends as stopped), or the assistant stops.
   */
  interrupt(): Promise<void> {
    if (!this.queue.length) {
      this.stop();
      return Promise.resolve();
    }
    return this.takeAllBack().then(() => this.stop());
  }

  /**
   * Takes back everything the assistant hasn't read, as one change. The assistant gets at most STOP_WAIT_MS to give
   * back what it was handed; one it gives back later still leaves the queue (on its own).
   */
  private takeAllBack(): Promise<void> {
    const ws = this.queue.slice();
    const back = new Set(ws.filter((w) => !w.steered).map((w) => w.id));
    let finished = false;
    this.takingBack = true;
    const finish = () => {
      finished = true;
      this.takingBack = false;
      this.drop(ws.filter((w) => back.has(w.id)).map((w) => w.id));
      this.flush();
    };
    const handed = ws.filter((w) => w.steered);
    if (!handed.length) {
      finish();
      return Promise.resolve();
    }
    const asks = Promise.all(handed.map(async (w) => {
      if (!(await this.withdraw(w))) return;
      if (finished) this.drop([w.id]);
      else back.add(w.id);
    }));
    let timer: NodeJS.Timeout | undefined;
    const cap = new Promise<void>((r) => { timer = setTimeout(r, STOP_WAIT_MS); });
    return Promise.race([asks, cap]).then(() => {
      clearTimeout(timer);
      finish();
    });
  }

  private stop(): void {
    if (this.waiting) {
      this.waiting = null;
      this.apply({ type: "turn-end", stopped: true });
      return;
    }
    this.adapter.interrupt();
  }
  answer(id: string, d: ChatDecision): void {
    const reason = d === "deny" ? this.declined.get(id) : undefined;
    this.declined.delete(id);
    if (this.onceOnly.delete(id) && d === "always") d = "once";
    if (d === "deny") this.turn.denied(id);
    this.adapter.answer(id, d, reason);
  }
  models(): Promise<ChatModel[]> { return this.adapter.models(); }
  async setModel(id: string): Promise<void> {
    await this.adapter.setModel(id);
    this.picked = id;
  }
  setSpeed(speed: Speed): Promise<"applied" | "restart"> { return this.adapter.setSpeed(speed); }
  reconnectTools(names: string[]): Promise<"done" | "restart"> { return this.adapter.reconnectTools(names); }

  /**
   * Stops the assistant; resolves when its process has exited (the adapter bounds the wait). What it holds unread is
   * taken back first, so it doesn't run as the CLI stops (the window puts it back in the box).
   */
  async kill(): Promise<void> {
    if (!this.dead) {
      const handed = this.queue.filter((w) => w.steered);
      this.dead = true;
      this.settle();
      if (handed.length && this.adapter.unsteer) {
        let timer: NodeJS.Timeout | undefined;
        const cap = new Promise<void>((r) => { timer = setTimeout(r, STOP_WAIT_MS); });
        await Promise.race([Promise.all(handed.map((w) => this.withdraw(w))), cap]);
        clearTimeout(timer);
      }
      this.dropAll();
      this.save();
    }
    this.adapter.removeAllListeners();
    return this.adapter.kill();
  }

  /** A reply cut off (closed, or the process gone) ends as stopped, so the chat never reopens mid-reply. What its turn
   * changed is recorded (one stopped while its message waited for Live is still open too). */
  private settle(): void {
    this.cutOff = this.endSteps();
    if (this.st.working) this.apply({ type: "turn-end", stopped: true });
  }

  private load(): { chatId: string; items: ChatItem[] } | null {
    try {
      const j = JSON.parse(fs.readFileSync(this.logFile, "utf8"));
      return j && typeof j.chatId === "string" && Array.isArray(j.items) ? j : null;
    } catch { return null; }
  }

  private save(): void {
    if (!this.chatId) return;
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      const tmp = `${this.logFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ chatId: this.chatId, items: this.st.items }), { mode: 0o600 });
      fs.renameSync(tmp, this.logFile);
    } catch { /* the transcript is a convenience; never break the chat for it */ }
  }
}
