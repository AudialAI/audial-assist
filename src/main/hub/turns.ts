// Turns as the app shows them: the cards for each tool call between two of the agent's turn ends, and the id the
// reply's other records carry in History. Live still groups each turn into one undo step of its own
// (turn.begin/turn.end, ops_turns.py), but Assist undoes a turn through the set's history like any action (Undo this
// turn: every record of the reply, newest first, undo/undoer.ts).
import { EventEmitter } from "node:events";
import type { AgentId, Card, CardTarget, PlayRange, ToolEvent, Turn, UndoEntry, UndoResult } from "../../shared/types";
import { callRunning, turnRecords } from "../../shared/undo";
import { validChatId } from "../agents/chatid";

export interface LiveCaller { call(op: string, args?: object, timeoutMs?: number): Promise<any> }
/** What Undo this turn goes through: the set's history (the app's Undoer). */
export interface TurnUndoer { entries(): UndoEntry[]; undoTurn(ids: string[], force?: boolean): Promise<UndoResult> }

const PLAYS = new Set(["export_audio", "export_clip_audio", "analyze_audio"]);
const MAX_TURNS = 50;

function targetOf(args: Record<string, unknown> | undefined): CardTarget | undefined {
  if (!args) return undefined;
  const ref = (v: unknown) => (typeof v === "string" || typeof v === "number" ? v : undefined);
  const clip = args.clip as { track?: unknown; slot?: unknown; beat?: unknown } | undefined;
  if (clip && typeof clip === "object" && ref(clip.track) !== undefined) {
    const c: NonNullable<CardTarget["clip"]> = { track: ref(clip.track)! };
    if (typeof clip.slot === "number") c.slot = clip.slot;
    else if (typeof clip.beat === "number") c.start = clip.beat;
    return { clip: c };
  }
  if (ref(args.track) !== undefined) return { track: ref(args.track)! };
  const first = Array.isArray(args.tracks) ? args.tracks[0] : Array.isArray(args.updates) ? args.updates[0] : undefined;
  if (ref(first) !== undefined) return { track: ref(first)! };
  if (first && typeof first === "object" && ref((first as { track?: unknown }).track) !== undefined) {
    return { track: ref((first as { track?: unknown }).track)! };
  }
  return undefined;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** What a playing tool will play, from its arguments (mirrors the defaults in audial-live's tools/media.py). */
function playOf(tool: string, args: Record<string, unknown> = {}): { plays?: true; playRange?: PlayRange | null } {
  if (!PLAYS.has(tool)) return {};
  if (tool === "analyze_audio" && args.clip) return {}; // a clip's file is analysed without playing
  const [sb, eb, sbeat, ebeat] = [num(args.start_bar), num(args.end_bar), num(args.start_beat), num(args.end_beat)];
  let range: PlayRange | null = null;
  if (sbeat !== undefined || ebeat !== undefined) {
    if (sb === undefined && eb === undefined && sbeat !== undefined && ebeat !== undefined) range = { start: sbeat, end: ebeat, unit: "beat" };
  } else if (tool === "analyze_audio") {
    const start = sb ?? 1;
    range = { start, end: eb ?? start + 2, unit: "bar" };
  } else if (sb !== undefined && eb !== undefined) {
    range = { start: sb, end: eb, unit: "bar" };
  }
  return { plays: true, playRange: range };
}

function startsPlayback(tool: string, args: Record<string, unknown> = {}): boolean {
  if (tool === "transport") return ["play", "continue", "play_selection"].includes(String(args.action));
  if (tool === "launch") return (Array.isArray(args.clips) && args.clips.length > 0) || (args.scene !== undefined && args.scene !== null);
  return false;
}

function chatIdOf(agent: AgentId, p: any): string | null {
  const v = agent === "opencode" ? p?.sessionID : p?.["thread-id"] ?? p?.thread_id ?? p?.session_id;
  return validChatId(agent, v) ? v : null;
}

export class TurnTracker extends EventEmitter {
  turns: Turn[] = [];
  private open: Turn | null = null;
  private seq = 0;
  private live: LiveCaller;
  private agent: () => AgentId;
  private onTurnEnded?: (t: Turn, o: { late?: boolean }) => void | Promise<void>;
  /** Whether the set's history holds a record of the reply's own carrying this id (its commands, file edits, Audial's
   * results): a reply that ran no Live tool is a turn only then. */
  private recorded: (history: string) => boolean;
  /** Turn ends still running (Live answering turn.end, then onTurnEnded): settled() waits for them. */
  private inFlight = new Set<Promise<unknown>>();
  private launch: string | null = null;
  /** Notes about the actions the user undid or redid (from History or Undo this turn), by the action's history id, for
   * the agent that was running: its next message carries them. */
  private actionNotes: { agent: AgentId | null; notes: Map<string, { kind: "undo" | "redo"; text: string }> } = { agent: null, notes: new Map() };

  /** A call with this tool and number has started and not ended (its card is running), in any turn. */
  callRunning(tool: string, call: number): boolean {
    return callRunning(this.turns, tool, call);
  }

  /** A turn is open in Live (its first tool call came, its end hasn't): an update's restart waits for it. */
  get inTurn(): boolean {
    return this.open !== null;
  }

  /** The running agent's launch id: hooks from an agent the app already replaced are ignored. */
  setLaunch(id: string | null): void {
    this.launch = id;
  }

  constructor(opts: { live: LiveCaller; agent: () => AgentId; onTurnEnded?: (t: Turn, o: { late?: boolean }) => void | Promise<void>;
    recorded?: (history: string) => boolean }) {
    super();
    this.live = opts.live;
    this.agent = opts.agent;
    this.onTurnEnded = opts.onTurnEnded;
    this.recorded = opts.recorded ?? (() => false);
  }

  private newTurn(at = this.turns.length): Turn {
    const t: Turn = { id: `turn-${++this.seq}`, agent: this.agent(), cards: [], startedAt: Date.now() };
    this.turns.splice(at, 0, t);
    if (this.turns.length > MAX_TURNS) this.turns.splice(0, this.turns.length - MAX_TURNS);
    return t;
  }

  /** Another set is open: its turns start from nothing. */
  reset(): void {
    this.turns = [];
    this.open = null;
    this.actionNotes = { agent: null, notes: new Map() };
    this.emit("changed");
  }

  /** What this agent's next message tells it the user undid or redid since its last one, one line per action, left in
   * place (a message may still be stopped before it goes). */
  peekUndoNote(agent: AgentId): string | null {
    if (this.actionNotes.agent !== agent || !this.actionNotes.notes.size) return null;
    return [...this.actionNotes.notes.values()].map((n) => n.text).join("\n");
  }

  /** False for a hook from an agent the app has already replaced. */
  isCurrentLaunch(launch: string | null | undefined): boolean {
    return !launch || !this.launch || launch === this.launch;
  }

  /** The note waiting for the running agent about one action (by its history id): whether the user undid or redid it. */
  actionNote(id: string): "undo" | "redo" | null {
    return this.actionNotes.agent === this.agent() ? this.actionNotes.notes.get(id)?.kind ?? null : null;
  }

  /** Set the note the running agent gets with its next prompt about one action, or take it back (null). */
  setActionNote(id: string, note: { kind: "undo" | "redo"; text: string } | null): void {
    const agent = this.agent();
    if (this.actionNotes.agent !== agent) this.actionNotes = { agent, notes: new Map() };
    if (note) this.actionNotes.notes.set(id, note);
    else this.actionNotes.notes.delete(id);
  }

  /** The notes, as peekUndoNote gives them, for the message that's going now: they're sent once. */
  takeUndoNote(agent: AgentId): string | null {
    const text = this.peekUndoNote(agent);
    if (this.actionNotes.agent === agent) this.actionNotes.notes.clear();
    return text;
  }

  /** Live stopped: whatever the assistant started playing is over. */
  playbackStopped(): void {
    let changed = false;
    for (const t of this.turns) for (const c of t.cards) if (c.playingNow) { c.playingNow = false; changed = true; }
    if (changed) this.emit("changed");
  }

  onToolEvent(e: ToolEvent): void {
    if (e.phase === "end") {
      // The end may arrive after the agent's turn ended (the log is posted from a background thread).
      for (const t of [...this.turns].reverse()) {
        const c = t.cards.find((x) => x.status === "running" && x.tool === e.tool && x.id.endsWith(`:${e.call}`));
        if (c) { this.finish(c, e); this.emit("changed"); return; }
      }
      return; // no running card for it: a duplicate, or a call from before a reset
    }
    if (!this.open) this.open = this.newTurn();
    const id = `${this.open.id}:${e.call}`;
    let card = this.open.cards.find((c) => c.id === id);
    if (!card) {
      card = {
        id, turnId: this.open.id, tool: e.tool, title: e.title || e.tool, kind: e.kind, status: "running", summary: "",
        startedAt: Math.round((e.ts || Date.now() / 1000) * 1000), target: targetOf(e.args),
        ...playOf(e.tool, e.args), ...(startsPlayback(e.tool, e.args) ? { startsPlayback: true } : {}),
      };
      this.open.cards.push(card);
    }
    this.emit("changed");
  }

  private finish(card: Card, e: ToolEvent): void {
    if (card.startsPlayback && e.ok) {
      for (const t of this.turns) for (const c of t.cards) c.playingNow = false;
      card.playingNow = true;
    }
    card.status = e.ok ? "ok" : "error";
    card.ms = e.ms;
    card.summary = (e.ok ? e.summary : e.error) || "";
    if (typeof e.undo?.id === "string") card.undoId = e.undo.id; // what it changed can be undone on its own
  }

  /** Resolves once every turn end in flight has finished, including what runs when a turn ends (the mirror's mark). */
  async settled(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  /**
   * End the agent's turn; resolves to the turn it ended (null: none was open). `late`: the next prompt is closing a
   * turn that was interrupted (Esc sends no Stop hook), so the producer may have changed Live since. `history`: the id
   * the reply's own records carry in History (chat/session.ts, runner.ts), kept on the turn for Undo this turn.
   */
  endTurn(agent: AgentId, payload: any, launch?: string | null, opts: { late?: boolean; history?: string | null } = {}): Promise<Turn | null> {
    const p = this.endTurnNow(agent, payload, launch, opts);
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p)).catch(() => {});
    return p;
  }

  private async endTurnNow(agent: AgentId, payload: any, launch: string | null | undefined,
    opts: { late?: boolean; history?: string | null }): Promise<Turn | null> {
    if (launch && this.launch && launch !== this.launch) return null; // a late hook from a replaced agent
    const chatId = chatIdOf(agent, payload);
    if (chatId) this.emit("chat-id", { agent, chatId });
    // Take the turn now: a tool call that starts while Live answers belongs to the next turn.
    let t = this.open;
    this.open = null;
    const at = this.turns.length;
    let r: { id: string | null; changed: boolean } = { id: null, changed: false };
    try {
      r = await this.live.call("turn.end", {}, 30_000);
    } catch {
      // Live isn't there: its turn ended when the app's connection did
    }
    // A reply that ran no Live tool still has a turn when it was recorded (its commands, file edits, Audial's results).
    // Every reply carries an id for its records: one that only talked has none in History, and makes no turn.
    if (!t && (r.id || (opts.history && this.recorded(opts.history)))) t = this.newTurn(at);
    if (!t) return null;
    t.endedAt = Date.now();
    t.changed = r.changed;
    if (opts.history) t.history = opts.history;
    this.emit("changed");
    try {
      await this.onTurnEnded?.(t, opts);
    } catch { /* what runs at a turn's end never fails the turn */ }
    return t;
  }

  /** The assistant is gone: its open turn ends. `history`: the id the records of the reply it cut off carry. */
  async agentExited(history?: string | null): Promise<void> {
    for (const t of this.turns) {
      for (const c of t.cards) {
        if (c.status === "running") { c.status = "error"; c.summary = "The assistant stopped before this finished."; }
      }
    }
    await this.endTurn(this.agent(), {}, undefined, { history });
  }

  /**
   * Undo this turn: every action recorded during the reply (its cards', and its own commands, file edits and Audial
   * results), newest first, through the set's history, the same as undoing each from History (and the agent hears of
   * each the same way). It stops at the first that changed since or fails, leaving the newer ones undone; the rest
   * can then be undone one action at a time. Any turn that has ended, however Live split it into undo steps of its own.
   */
  async undoTurn(id: string, history: TurnUndoer | null): Promise<UndoResult> {
    const t = this.turns.find((x) => x.id === id);
    if (!t) return { ok: false, message: "That turn isn't listed any more." };
    if (t === this.open || !t.endedAt) return { ok: false, message: "Wait until the assistant has finished, then undo." };
    if (!history) return { ok: false, message: "This set's history isn't open, so nothing was undone." };
    const ids = turnRecords(t, history.entries()).map((e) => e.id);
    if (!ids.length) return { ok: false, message: "Nothing in this turn can be undone." };
    return history.undoTurn(ids);
  }
}
