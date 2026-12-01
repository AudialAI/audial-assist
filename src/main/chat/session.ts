// One agent's chat: owns the transcript (the reducer's state), numbers each event so a window that attaches late can
// rebuild it, and keeps the transcript on disk so the same chat reopens with its history.
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Attached } from "../../shared/attach";
import { applyChatEvent, emptyChat, settledItems, type ChatDecision, type ChatEvent, type ChatItem, type ChatModel, type ChatState } from "../../shared/chat";
import type { AgentId, LaunchSpec, Speed } from "../../shared/types";
import type { ChatAdapter, ToolServer } from "./adapter";
import { imageMime } from "./util";
import { quotePath } from "../../shared/attach";

/**
 * Events: "event" (seq: number, e: ChatEvent), "chat-id" (id), "turn-end" ({stopped}), "permission" ({id, title}),
 * "exit" ({code}), "tools" (servers: ToolServer[]).
 */
/** What goes before a message: text, or text plus `sent`, called once the message has really gone. */
export type ChatContext = string | { text: string; sent?: () => void };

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
  /** A message waiting for its context (Live's changes) before it goes; Stop cancels it. */
  private waiting: object | null = null;

  /** `context`: text to put before each message the assistant is sent (not shown in the chat). */
  constructor(opts: { agent: AgentId; adapter: ChatAdapter; logFile: string; now?: () => number; context?: () => ChatContext | Promise<ChatContext> }) {
    super();
    this.agent = opts.agent;
    this.adapter = opts.adapter;
    this.logFile = opts.logFile;
    this.now = opts.now ?? Date.now;
    this.context = opts.context;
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
    this.adapter.on("event", (e: ChatEvent) => this.onEvent(e));
    this.adapter.on("chat-id", (id: string) => { this.chatId = id; this.emit("chat-id", id); });
    this.adapter.on("tools", (servers: ToolServer[]) => { if (!this.dead) this.emit("tools", servers); });
    this.adapter.on("exit", (x: { code: number | null }) => {
      if (this.dead) return;
      this.dead = true;
      this.settle();
      // The message box says so, instead of quietly refusing messages. A process that never got ready is a failed
      // start, which the runner handles (a fresh chat or the terminal).
      if (this.st.ready) this.apply({ type: "exited" });
      this.save();
      this.emit("exit", x);
    });
    await this.adapter.start(spec, baseEnv);
  }

  private onEvent(e: ChatEvent): void {
    if (this.dead && e.type !== "turn-end") return;
    this.apply(e);
    if (e.type === "permission") this.emit("permission", { id: e.id, title: e.title });
    if (e.type === "turn-end") {
      this.save();
      this.emit("turn-end", { stopped: e.stopped });
    }
  }

  private apply(e: ChatEvent): void {
    this.st = applyChatEvent(this.st, e);
    this.seq++;
    this.emit("event", this.seq, e);
  }

  /**
   * False when not ready or a reply is running. Images go as images, other files as quoted paths. The chat shows the
   * user's own text; the assistant gets the context first.
   */
  send(text: string, files: Attached[]): boolean {
    if (this.dead || !this.st.ready || this.st.working) return false;
    this.apply({ type: "user", id: crypto.randomUUID(), at: this.now(), text, files });
    const isImage = (f: Attached) => f.kind === "image" && imageMime(f.path) !== null;
    const images = files.filter(isImage).map((f) => f.path);
    const others = files.filter((f) => !isImage(f)).map((f) => quotePath(f.path));
    const body = others.length ? (text ? text + "\n" : "") + others.join(" ") : text;
    const go = (c: ChatContext) => {
      const before = typeof c === "string" ? c : c.text;
      this.adapter.send({ text: before ? (body ? `${before}\n\n${body}` : before) : body, images });
      if (typeof c !== "string") c.sent?.();
    };
    const ctx = this.context?.() ?? "";
    if (!(ctx instanceof Promise)) {
      go(ctx);
      return true;
    }
    const token = {};
    this.waiting = token;
    void ctx.catch((): ChatContext => "").then((c) => {
      if (this.waiting !== token || this.dead) return; // stopped or closed while Live was read
      this.waiting = null;
      go(c);
    });
    return true;
  }

  /** Stop: a message still waiting for Live never goes (the reply ends as stopped); otherwise the assistant stops. */
  interrupt(): void {
    if (this.waiting) {
      this.waiting = null;
      this.apply({ type: "turn-end", stopped: true });
      return;
    }
    this.adapter.interrupt();
  }
  answer(id: string, d: ChatDecision): void { this.adapter.answer(id, d); }
  models(): Promise<ChatModel[]> { return this.adapter.models(); }
  async setModel(id: string): Promise<void> {
    await this.adapter.setModel(id);
    this.picked = id;
  }
  setSpeed(speed: Speed): Promise<"applied" | "restart"> { return this.adapter.setSpeed(speed); }
  reconnectTools(names: string[]): Promise<"done" | "restart"> { return this.adapter.reconnectTools(names); }

  /** Stops the assistant; resolves when its process has exited (the adapter bounds the wait). */
  kill(): Promise<void> {
    if (!this.dead) {
      this.dead = true;
      this.settle();
      this.save();
    }
    this.adapter.removeAllListeners();
    return this.adapter.kill();
  }

  /** A reply cut off (closed, or the process gone) ends as stopped, so the chat never reopens mid-reply. */
  private settle(): void {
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
