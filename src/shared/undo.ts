// What the main process and the window decide alike about the history: which records belong to a tool call that's
// still running, and what of a turn is left to undo.
import type { Turn, UndoEntry } from "./types";

/** A call with this tool and number has started and not ended: its card (id "<turn>:<call>") is running, in any turn. */
export function callRunning(turns: Turn[], tool: string, call: number): boolean {
  return turns.some((t) => t.cards.some((c) => c.status === "running" && c.tool === tool && c.id.endsWith(`:${call}`)));
}

/** An unfinished record whose own call is still running may still be being written, so it can't be undone yet. An undo
 * that stopped partway has a problem: it isn't a call's. */
export function inProgress(e: Pick<UndoEntry, "pending" | "problem" | "undone" | "tool" | "call">, turns: Turn[]): boolean {
  return e.pending && !e.problem && !e.undone && typeof e.call === "number" && callRunning(turns, e.tool, e.call);
}

/** What a turn did, as History has it, newest first: its cards' records, and every record made during that reply under
 * its `history` id (the assistant's own commands and file edits, what Audial's runs downloaded). Undos are no turn's. */
export function turnRecords(t: Turn, entries: UndoEntry[]): UndoEntry[] {
  const cards = new Set(t.cards.flatMap((c) => (c.undoId ? [c.undoId] : [])));
  return entries.filter((e) => !e.undoOf && (cards.has(e.id) || (!!t.history && e.turn === t.history)))
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
}

/** A turn's actions in History (`total`: its records that changed something): `left`, those that can still be undone,
 * newest first; `undone`, how many are undone. Some left and some not is a split turn (one undone on its own, one that
 * changed since stopped Undo this turn, or one removed for good): the rest is undone one action at a time. */
export function turnActions(t: Turn, entries: UndoEntry[]): { left: string[]; undone: number; total: number } {
  const recs = turnRecords(t, entries).filter((e) => e.files + e.live > 0);
  return { left: recs.filter((e) => !e.undone && !e.purged).map((e) => e.id), undone: recs.filter((e) => e.undone).length, total: recs.length };
}
