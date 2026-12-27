// The one line about Live that rides along with each prompt, so "this clip" and "the selected track" mean what the
// user sees: Claude Code gets it from its UserPromptSubmit hook, the chat view's Codex and OpenCode before each message.
import type { AgentId, LiveState } from "../../shared/types";

const num = (x: number) => String(Number(x.toFixed(2)));
const KIND: Record<string, string> = { midi: "MIDI", audio: "audio", group: "group", return: "return", master: "main" };

export function liveContextText(s: LiveState): string {
  if (!s.connected) return "[Live] Live isn't connected (the Audial control surface is off or Live is closed).";
  const [n, d] = s.signature ?? [4, 4];
  const bpb = (n * 4) / d;
  const parts = [`Set "${s.name || "Untitled set"}"`];
  if (typeof s.tempo === "number") parts.push(`${num(s.tempo)} BPM`);
  parts.push(s.playing ? (typeof s.position === "number" ? `playing at bar ${num(s.position / bpb + 1)}` : "playing") : "stopped");
  // Tracks by id (#n, as tools take them); a control surface from before ids gives positions, counted as tools do.
  const t = s.selected_track;
  if (t) {
    const kind = KIND[t.kind] ?? t.kind;
    parts.push(`selected track: ${t.name}` + (typeof t.ref === "number" ? ` (${kind}, #${t.ref})` : t.index !== null ? ` (${kind}, index ${t.index})` : ""));
  }
  const c = s.detail_clip;
  if (c) {
    const where = [typeof c.track_ref === "number" ? `#${c.track_ref}` : c.track !== null ? `track index ${c.track}` : null,
      c.slot !== null ? `slot index ${c.slot}` : c.start !== null ? `at bar ${num(c.start / bpb + 1)}` : null,
      typeof c.length === "number" ? `${num(c.length / bpb)} bars` : null].filter(Boolean).join(", ");
    parts.push(`selected clip: "${c.name}" on ${c.track_name}` + (where ? ` (${where})` : ""));
  }
  return "[Live] " + parts.join(" · ");
}

/**
 * What goes with a prompt: the [Live] line, what the producer changed in Live since the last reply (from the set
 * mirror), and, once, the notes on what the user undid or redid from Assist since then (TurnTracker.takeUndoNote).
 */
export function promptContext(s: LiveState, undoNote: string | null, changes = ""): string {
  return [liveContextText(s), changes, undoNote].filter(Boolean).join("\n");
}

/**
 * The text the chat view puts before each of the user's messages for an agent that has no prompt hook there (Codex,
 * OpenCode); read when the message is sent. Claude Code's UserPromptSubmit hook adds the same, so it gets none.
 */
export function chatContextFor(agent: AgentId, live: { state: LiveState },
  turns: { peekUndoNote(a: AgentId): string | null; takeUndoNote(a: AgentId): string | null; settled(): Promise<void> },
  mirror: { read(): Promise<{ text: string; accept(): void }> }): (() => Promise<{ text: string; sent: () => void }>) | undefined {
  if (agent === "claude") return undefined;
  return async () => {
    // A reply that has just ended marks Live's baseline when its turn ends: ask what changed only after that, or the
    // assistant's own changes would come back as the producer's.
    await turns.settled();
    const changes = await mirror.read();
    const note = turns.peekUndoNote(agent);
    // The undo note and Live's baseline are used up only when the message really goes (Stop keeps both).
    return { text: promptContext(live.state, note, changes.text), sent: () => { if (note) turns.takeUndoNote(agent); changes.accept(); } };
  };
}

/**
 * Claude Code runs its prompt hook again for a message it reads mid-reply (one sent while it worked), with the reply's
 * own prompt_id. Such a message joins the turn in progress: the turn doesn't end there, and it gets only the [Live]
 * line (Live's changes since the last reply are partly the reply's own).
 */
export class PromptIds {
  private last: string | null = null;

  /** True when this prompt belongs to the reply the last one started. */
  midReply(payload: unknown): boolean {
    const id = (payload as { prompt_id?: unknown } | null)?.prompt_id;
    const ok = typeof id === "string" && id !== "" ? id : null;
    const same = ok !== null && ok === this.last;
    this.last = ok;
    return same;
  }
}
