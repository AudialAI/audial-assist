// Turns as the app shows them: the cards for each tool call between two of the agent's turn ends, and the Live turn
// (one undo step) each turn made. Live decides whether an undo is still safe (see ops_turns.py).
import { EventEmitter } from "node:events";
import { APP_NAME } from "../../shared/brand";
import type { AgentId, Card, CardTarget, PlayRange, ToolEvent, Turn } from "../../shared/types";
import { validChatId } from "../agents/chatid";

export interface LiveCaller { call(op: string, args?: object, timeoutMs?: number): Promise<any> }

const PLAYS = new Set(["export_audio", "export_clip_audio", "analyze_audio"]);
const MAX_TURNS = 50;
export const UNDO_NOTE = `[${APP_NAME}] The user undid your last turn from the app: everything it changed in Live is ` +
  "back to how it was before. Don't make those changes again unless they ask.";

const UNDO_MESSAGES: Record<string, string> = {
  EDITED: "You've changed the set since this turn. Use Live's Undo (⌘Z) instead.",
  NO_CHANGES: "That turn didn't change the set.",
  TURN_OPEN: "Wait for the assistant to finish.",
  NO_TURN: "Only the latest turn can be undone.",
  NOT_RUNNING: "Live isn't connected.",
};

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
  /** Turn ends still running (Live answering turn.end, then onTurnEnded): settled() waits for them. */
  private inFlight = new Set<Promise<unknown>>();
  private launch: string | null = null;
  private undoNote: { agent: AgentId; text: string } | null = null;

  /** A turn is open in Live (its first tool call came, its end hasn't): an update's restart waits for it. */
  get inTurn(): boolean {
    return this.open !== null;
  }

  /** The running agent's launch id: hooks from an agent the app already replaced are ignored. */
  setLaunch(id: string | null): void {
    this.launch = id;
  }

  constructor(opts: { live: LiveCaller; agent: () => AgentId; onTurnEnded?: (t: Turn, o: { late?: boolean }) => void | Promise<void> }) {
    super();
    this.live = opts.live;
    this.agent = opts.agent;
    this.onTurnEnded = opts.onTurnEnded;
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
    this.undoNote = null;
    this.emit("changed");
  }

  /** Live restarted: the undo steps the earlier turns made are no longer Live's to undo by id. */
  forgetLiveTurns(): void {
    for (const t of this.turns) t.liveTurnId = null;
    this.emit("changed");
  }

  /** What to tell this agent with its next prompt after the user undid its turn (once, and only that agent). */
  /** The undo note, left in place (a message may still be stopped before it goes). */
  peekUndoNote(agent: AgentId): string | null {
    const n = this.undoNote;
    return n && n.agent === agent ? n.text : null;
  }

  /** False for a hook from an agent the app has already replaced. */
  isCurrentLaunch(launch: string | null | undefined): boolean {
    return !launch || !this.launch || launch === this.launch;
  }

  takeUndoNote(agent: AgentId): string | null {
    const n = this.undoNote;
    if (!n || n.agent !== agent) return null;
    this.undoNote = null;
    return n.text;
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
  }

  /** Resolves once every turn end in flight has finished, including what runs when a turn ends (the mirror's mark). */
  async settled(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  /**
   * End the agent's turn; resolves to the turn it ended (null: none was open). `late`: the next prompt is closing a
   * turn that was interrupted (Esc sends no Stop hook), so the producer may have changed Live since.
   */
  endTurn(agent: AgentId, payload: any, launch?: string | null, opts: { late?: boolean } = {}): Promise<Turn | null> {
    const p = this.endTurnNow(agent, payload, launch, opts);
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p)).catch(() => {});
    return p;
  }

  private async endTurnNow(agent: AgentId, payload: any, launch: string | null | undefined, opts: { late?: boolean }): Promise<Turn | null> {
    if (launch && this.launch && launch !== this.launch) return null; // a late hook from a replaced agent
    const chatId = chatIdOf(agent, payload);
    if (chatId) this.emit("chat-id", { agent, chatId });
    // Take the turn now: a tool call that starts while Live answers belongs to the next turn.
    let t = this.open;
    this.open = null;
    const at = this.turns.length;
    let r: { id: string | null; ids?: string[]; changed: boolean } = { id: null, changed: false };
    try {
      r = await this.live.call("turn.end", {}, 30_000);
    } catch {
      // Live isn't there: its turn ended when the app's connection did
    }
    if (!t && r.id) t = this.newTurn(at);
    if (!t) return null;
    t.endedAt = Date.now();
    // An idle gap split the agent's turn into several Live undo steps: show it, but don't offer a partial undo.
    const split = (r.ids?.length ?? 0) > 1;
    t.liveTurnId = split ? null : r.id;
    t.changed = r.changed;
    if (split) t.split = true;
    this.emit("changed");
    try {
      await this.onTurnEnded?.(t, opts);
    } catch { /* what runs at a turn's end never fails the turn */ }
    return t;
  }

  async agentExited(): Promise<void> {
    for (const t of this.turns) {
      for (const c of t.cards) {
        if (c.status === "running") { c.status = "error"; c.summary = "The assistant stopped before this finished."; }
      }
    }
    await this.endTurn(this.agent(), {});
  }

  /** The turn whose "Undo this turn" button is live, if any. */
  undoableId(): string | null {
    if (this.open) return null;
    const t = [...this.turns].reverse().find((x) => x.liveTurnId);
    return t && t.changed && !t.undone ? t.id : null;
  }

  async undoLatest(): Promise<{ ok: true } | { ok: false; message: string }> {
    const id = this.undoableId();
    const t = this.turns.find((x) => x.id === id);
    if (!t || !t.liveTurnId) return { ok: false, message: this.open ? UNDO_MESSAGES.TURN_OPEN : UNDO_MESSAGES.NO_TURN };
    try {
      await this.live.call("turn.undo", { id: t.liveTurnId }, 15_000);
    } catch (e: any) {
      return { ok: false, message: UNDO_MESSAGES[e?.code] ?? `Live couldn't undo that turn (${e?.message ?? e}).` };
    }
    t.undone = true;
    this.undoNote = { agent: t.agent, text: UNDO_NOTE };
    this.emit("changed");
    return { ok: true };
  }
}
