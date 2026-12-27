// Undo one action from the set's history, or each of a turn's actions, newest first. An undo is recorded too (source
// "assist", undoOf: the action it undid), so undoing an undo is Redo. Files come back from their kept copies (files.ts);
// what the action changed in Live goes back through Live's undo.apply, which answers with the undo's own changes.
import { APP_NAME } from "../../shared/brand";
import type { Conflict, KeptItem, KeptItems, PurgeResult, UndoEntry, UndoResult } from "../../shared/types";
import type { LiveCaller } from "../hub/turns";
import { fileConflicts, plainUndoError, undoFiles } from "./files";
import type { ActionRecord, UndoStore } from "./store";

const NOT_FOUND = "That action isn't in the history any more.";
const NO_LIVE = "Live isn't connected.";
/** On the records of the actions that kept what the user removed for good: they can't be undone after that. */
const PURGED = "Removed for good by you";
const PURGED_UNDO = "Assist can't undo this any more: you removed what it kept for good.";

const PARTLY = "Live stopped this undo partway, so only part of it was put back.";
const PARTLY_UNREAD = "Live stopped this undo partway, and Assist couldn't record what it did put back.";
const REDO_NO_LIVE = "Assist couldn't record what this undo changed in Live, so Redo can't put that back.";

/** Why Live didn't do it, in plain words (Live's own text, which may be a Python error, goes to the log only). */
function liveRefusal(e: { code?: unknown }, otherwise = "Live couldn't undo it, so nothing was undone."): string {
  switch (e.code) {
    case "TURN_OPEN": return "Wait until the assistant has finished, then undo.";
    case "BUSY": return "Assist is still busy with another change in Live. Try again when it's done.";
    case "NOT_RUNNING": return NO_LIVE;
    case "TIMEOUT": return "Live didn't answer in time, so Assist can't tell what it put back. Check the set before you try again.";
    default: return otherwise;
  }
}

/** How long to wait for undo.apply: past Live's own deadline for it. ops_undo_apply waits at most WAIT_S (2 s) per
 * step plus one, plus 5 s, and its dispatcher gives up 10 s after that; each change plans at most 3 steps (a clip's
 * values, its copy put back, its end checked), plus 2 for moves. So 6n + 21 s at most, for n changes
 * (live/tests/mcp/test_undo_live.py checks that bound). */
export const applyWaitMs = (changes: number): number => 30_000 + 6_000 * changes;

const liveConflict = (c: { what?: unknown; why?: unknown; forceable?: unknown }): Conflict =>
  ({ kind: "live", what: String(c?.what ?? "Live"), why: String(c?.why ?? ""), forceable: c?.forceable !== false });

/** What the agent is told with its next prompt after the user undid one of its actions. */
export function undoNote(rec: ActionRecord): string {
  return `[${APP_NAME}] The user undid "${rec.title}" from the app and it's back as it was. Don't do it again unless they ask.`;
}

/** What the agent is told after the user redid `rec` (undid its undo). */
export function redoNote(rec: ActionRecord): string {
  return `[${APP_NAME}] The user redid "${rec.title}" from the app, so it's in place again.`;
}

/** Where the notes wait for the agent's next prompt (the turn tracker), one per action, by the action's history id. */
export interface UndoNotes {
  actionNote(id: string): "undo" | "redo" | null;
  setActionNote(id: string, note: { kind: "undo" | "redo"; text: string } | null): void;
}

const getRecord = (store: UndoStore, id: string): ActionRecord | null => {
  try { return store.get(id); } catch { return null; } // not a history id
};

/** An Undoer's `onUndone` that tells the agent about the action itself: undone (the undo note) or back (the redo note).
 * A note that hasn't gone yet and the one that reverses it cancel out, so neither is sent. */
export function agentNotes(store: UndoStore, notes: UndoNotes): (rec: ActionRecord) => void {
  return (rec) => {
    // Back to the action itself: undoing it is an undo, undoing its undo a redo, undoing that an undo again.
    let action: ActionRecord | null = rec;
    let redo = false;
    for (let i = 0; action?.undoOf && i < 100; i++) { action = getRecord(store, action.undoOf); redo = !redo; }
    if (!action || action.undoOf) return;
    const kind = redo ? "redo" : "undo";
    const waiting = notes.actionNote(action.id);
    if (waiting && waiting !== kind) notes.setActionNote(action.id, null);
    else notes.setActionNote(action.id, { kind, text: redo ? redoNote(action) : undoNote(action) });
  };
}

const liveOf = (r: ActionRecord): unknown[] => (Array.isArray(r.live) ? r.live : []);
const newestFirst = (a: ActionRecord, b: ActionRecord) => b.at - a.at || (a.id < b.id ? 1 : -1);

function entryOf(r: ActionRecord): UndoEntry {
  return {
    id: r.id, at: r.at, title: String(r.title || r.tool || ""), tool: String(r.tool ?? ""), source: r.source, turn: r.turn ?? null,
    files: Array.isArray(r.files) ? r.files.length : 0, live: liveOf(r).length, undone: !!r.undone, undoOf: r.undoOf ?? null,
    irreversible: Array.isArray(r.irreversible) ? r.irreversible : [], pending: r.status === "pending", problem: r.problem ?? null,
    call: typeof r.call === "number" ? r.call : null, purged: !!r.purged,
  };
}

export class Undoer {
  /** `live`: null while Live isn't connected (an action that changed the set can't be undone then). `onUndone` runs
   * after each undo that went through, with the action and the undo's own record. `opts.running`: that tool call is
   * still under way, so its unfinished record may still be being written. `opts.log`: the full reason an undo failed.
   * `opts.liveChanging`: an undo is about to change the set in Live (what the producer changed until now is kept to be
   * told); `opts.liveChanged`: it did (so what it put back isn't taken for the producer's edits). */
  constructor(private readonly store: UndoStore, private readonly live: LiveCaller | null,
    private readonly onUndone: (rec: ActionRecord, undoRec: ActionRecord) => void,
    private readonly opts: { running?: (tool: string, call: number) => boolean; log?: (line: string) => void;
      liveChanging?: () => void | Promise<void>; liveChanged?: () => void | Promise<void> } = {}) {}

  /** Every action in the history, newest first, the unfinished ones included. */
  entries(): UndoEntry[] {
    return this.store.list().map(entryOf);
  }

  /** Undo one action: puts back what it changed and records that as an action of its own (undoOf = id). Without
   * `force`, an action something changed since comes back as conflicts, and nothing is changed. */
  async undo(id: string, force = false): Promise<UndoResult> {
    const rec = this.find(id);
    if (!rec) return { ok: false, message: NOT_FOUND };
    if (rec.undone) return { ok: false, message: "That's already undone." };
    return this.apply(rec, force);
  }

  /** Undo each of these actions, newest first (any order given). Stops at the first conflict (saying which action, by
   * its title), or the first that fails, leaving the ones before it undone. */
  async undoTurn(ids: string[], force = false): Promise<UndoResult> {
    const recs = [...new Set(ids)].map((id) => this.find(id))
      .filter((r): r is ActionRecord => !!r && !r.undone && (r.files.length > 0 || liveOf(r).length > 0))
      .sort(newestFirst);
    if (!recs.length) return { ok: false, message: "Nothing in this turn is left to undo." };
    let last: UndoResult = { ok: false, message: NOT_FOUND };
    for (const r of recs) {
      last = await this.apply(r, force);
      if (!last.ok) return "conflicts" in last ? { ...last, stoppedAt: String(r.title || r.tool || "") } : last;
    }
    return last;
  }

  /** What Assist keeps in the set instead of having deleted it, so those deletes can be undone (null without Live). */
  async kept(): Promise<KeptItems | null> {
    if (!this.live) return null;
    try {
      const r = await this.live.call("undo.kept", {}, 10_000);
      return { tracks: Array.isArray(r?.tracks) ? r.tracks : [], devices: Array.isArray(r?.devices) ? r.devices : [] };
    } catch (e) {
      this.opts.log?.(`couldn't list what's kept for undo: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** Remove these (as kept() lists them) from the set for good. The actions that kept them can't be undone after, and
   * their records say so. */
  async purgeKept(items: KeptItem[]): Promise<PurgeResult> {
    if (!this.live) return { ok: false, message: NO_LIVE };
    let r: { removed?: KeptItem[]; failed?: { why?: unknown }[] };
    try {
      r = await this.live.call("undo.purge_kept", { items }, 30_000);
    } catch (e) {
      this.opts.log?.(`couldn't remove what's kept for undo: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, message: liveRefusal(e as { code?: unknown }, "Live couldn't remove them, so nothing was removed.") };
    }
    const removed = Array.isArray(r?.removed) ? r.removed : [];
    for (const id of new Set(removed.map((x) => x?.kept?.action))) {
      const rec = typeof id === "string" ? this.find(id) : null;
      if (!rec || rec.purged) continue;
      rec.purged = true;
      rec.problem = PURGED;
      try { this.store.write(rec); } catch (e) { this.opts.log?.(`couldn't mark ${rec.id} removed for good: ${e instanceof Error ? e.message : String(e)}`); }
    }
    const failed = (Array.isArray(r?.failed) ? r.failed : []).map((f) => String(f?.why ?? "")).filter(Boolean);
    return { ok: true, removed: removed.length, failed };
  }

  /** The record, or null when there's none by that id (an id that isn't a history id included). */
  private find(id: string): ActionRecord | null {
    let r: ActionRecord | null;
    try { r = this.store.get(id); } catch { return null; }
    return r && r.id === id && Array.isArray(r.files) ? r : null;
  }

  private async apply(rec: ActionRecord, force: boolean): Promise<UndoResult> {
    // An unfinished record whose own call is still running (shared/undo.ts inProgress).
    if (rec.status === "pending" && !rec.problem && typeof rec.call === "number" && this.opts.running?.(rec.tool, rec.call)) {
      return { ok: false, message: "Wait for the current step to finish." };
    }
    if (rec.purged) return { ok: false, message: PURGED_UNDO };
    if (liveOf(rec).length && !this.live) return { ok: false, message: NO_LIVE };
    if (!rec.files.length && !liveOf(rec).length) return { ok: false, message: "Nothing in this action can be put back." };
    const failed = (e: unknown): UndoResult => {
      this.opts.log?.(`couldn't undo ${rec.id}: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, message: `Couldn't undo "${rec.title}". ${plainUndoError(e)}` };
    };
    let conflicts: Conflict[] = [];
    if (!force) {
      try { conflicts = fileConflicts(rec); } catch (e) { return failed(e); }
    }
    const id = this.store.newId();
    const undoRec: ActionRecord = { v: 1, id, at: Number(id.split("-")[1]), status: "pending", source: "assist", tool: "undo",
      title: `Undo "${rec.title}"`, turn: null, call: null, files: [], live: [], irreversible: [], undone: null, undoOf: rec.id };
    if (liveOf(rec).length) {
      const stopped = await this.undoLive(rec, undoRec, force, conflicts);
      if (stopped) return stopped;
    } else if (conflicts.length) {
      return { ok: false, conflicts };
    }
    try {
      if (rec.files.length) undoFiles(this.store, rec, undoRec);
      undoRec.status = "done";
      this.store.write(undoRec);
      rec.undone = { at: undoRec.at, record: undoRec.id };
      this.store.write(rec);
      // Redo: the action this undo undid is back, so it no longer shows as undone. If that action was itself an undo,
      // what it undid is undone again.
      const orig = rec.undoOf ? this.find(rec.undoOf) : null;
      if (orig && orig.undone?.record === rec.id) {
        orig.undone = null;
        this.store.write(orig);
        const first = orig.undoOf ? this.find(orig.undoOf) : null;
        if (first && !first.undone) {
          first.undone = { at: undoRec.at, record: orig.id };
          this.store.write(first);
        }
      }
    } catch (e) {
      if (undoRec.live.length && !undoRec.problem) { // Live's part is back: what it changed stays recorded, to put back
        undoRec.problem = plainUndoError(e);
        try { this.store.write(undoRec); } catch { /* the original error matters more */ }
      }
      return failed(e);
    }
    this.onUndone(rec, undoRec);
    return { ok: true, record: undoRec.id };
  }

  /** Live's part goes back first: when Live refuses it, nothing has changed yet. Null once it's back (its changes in
   * `undoRec.live`, so undoing the undo is Redo). With `files` (what changed since at its files, unforced), Live is only
   * asked what changed since there too, so nothing changes before the user has seen both. */
  private async undoLive(rec: ActionRecord, undoRec: ActionRecord, force: boolean, files: Conflict[]): Promise<UndoResult | null> {
    const check = !force && files.length > 0;
    const changes = liveOf(rec);
    if (!check) await this.tell(this.opts.liveChanging, "before an undo in Live");
    try {
      const r = await this.live!.call("undo.apply", { changes, force, action: undoRec.id, ...(check ? { check } : {}) }, applyWaitMs(changes.length));
      if (check) return { ok: false, conflicts: files };
      undoRec.live = Array.isArray(r?.changes) ? r.changes : [];
      await this.liveChanged();
      return null;
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown; data?: { conflicts?: unknown; changes?: unknown } };
      if (e.code === "CHANGED" && Array.isArray(e.data?.conflicts)) return { ok: false, conflicts: [...files, ...e.data.conflicts.map(liveConflict)] };
      this.opts.log?.(`couldn't undo ${rec.id} in Live: ${String(e.code)}: ${String(e.message)}`);
      if (e.code === "NOT_RECORDED") { // it all went back, unread: the files go too, and Redo can't put Live's part back
        undoRec.problem = REDO_NO_LIVE;
        await this.liveChanged();
        return null;
      }
      if (e.code !== "PARTLY") return { ok: false, message: `Couldn't undo "${rec.title}". ${liveRefusal(e)}` };
      // Live put back part of it: what it says it changed is recorded, so its own Undo puts that back. It stopped
      // before the files, and the action isn't undone.
      await this.liveChanged();
      undoRec.live = Array.isArray(e.data?.changes) ? e.data.changes : [];
      undoRec.status = "done";
      undoRec.problem = PARTLY;
      if (!undoRec.live.length) return { ok: false, message: `Couldn't finish undoing "${rec.title}". ${PARTLY_UNREAD}` };
      try { this.store.write(undoRec); } catch (w) { this.opts.log?.(`couldn't record the part undone: ${w instanceof Error ? w.message : String(w)}`); }
      return { ok: false, message: `Couldn't finish undoing "${rec.title}". ${PARTLY}` };
    }
  }

  private async liveChanged(): Promise<void> {
    await this.tell(this.opts.liveChanged, "after an undo in Live");
  }

  private async tell(fn: (() => void | Promise<void>) | undefined, when: string): Promise<void> {
    try { await fn?.(); } catch (e) { this.opts.log?.(`${when}: ${e instanceof Error ? e.message : String(e)}`); }
  }
}
