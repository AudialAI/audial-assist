/** Undo for the files an action changed: spot what changed since, and put the kept copies back. */
import fs from "node:fs";
import path from "node:path";
import { type ActionRecord, type Conflict, type FileState, type UndoStore, cloneTo, linkState, stateOf } from "./store";

/** The code on the error undoFiles throws when a file's kept copy is no longer in the history. */
const COPY_GONE = "EUNDOCOPYGONE";
const INTERRUPTED = "this step was interrupted, so Assist can't tell what changed since";

/** What went wrong, in plain words for the window: the file's name, never its folder, and no system error text (that goes
 * to the log). Reads the `code` (on the error or its causes) and the `file`, `done` and `total` undoFiles puts on it. */
export function plainUndoError(e: unknown): string {
  let code: unknown;
  for (let c = e as { code?: unknown; cause?: unknown } | undefined, i = 0; c && code === undefined && i < 5; c = c.cause as typeof c, i++) code = c.code;
  const at = (e ?? {}) as { file?: unknown; done?: unknown; total?: unknown };
  const name = typeof at.file === "string" ? path.basename(at.file) : null;
  let s: string;
  if (code === "ENOSPC" || code === "EDQUOT") s = "There isn't enough free space to keep a copy, so nothing more was changed.";
  else if (code === COPY_GONE) s = `The saved copy of ${name ?? "a file"} is gone, so it can't be put back.`;
  else if (code === "EACCES" || code === "EPERM" || code === "EROFS") s = `Assist isn't allowed to change ${name ?? "one of the files"}.`;
  else s = name ? `Something went wrong putting ${name} back, so Assist stopped there.` : "Something went wrong, so Assist stopped before putting anything back.";
  if (typeof at.done === "number" && at.done > 0 && typeof at.total === "number") s += ` ${at.done} of ${at.total} files were already put back; the rest weren't.`;
  return s;
}

/** Why `now` is not the recorded `after`, or null when it is. */
function whyDifferent(now: FileState, after: FileState): string | null {
  if (!after.exists) return now.exists ? "it was created again since" : null;
  if (!now.exists) return "it was deleted since";
  if (!!now.dir !== !!after.dir) return "it changed from a file to a folder (or back) since";
  if (!!now.link !== !!after.link) return "it changed from a link to a file (or back) since";
  if (after.dir && !after.sha256) return null; // an older record: existence only
  return now.sha256 === after.sha256 ? null : after.dir ? "files in it changed since" : "it changed since";
}

/** Is anything there (a link counts even when its target is missing)? */
const present = (p: string) => { try { fs.lstatSync(p); return true; } catch { return false; } };

const same = (a: FileState, b: FileState) => a.exists === b.exists && !!a.dir === !!b.dir && !!a.link === !!b.link && a.sha256 === b.sha256;

/** Files that are no longer as the action left them. A pending (interrupted) record's `after` is a placeholder, so any
 * file not as it was before may hold a later change: each one asks. */
export function fileConflicts(rec: ActionRecord): Conflict[] {
  const out: Conflict[] = [];
  for (const f of rec.files) {
    const now = f.before.link || f.after.link ? linkState(f.path) : stateOf(f.path);
    const why = rec.status === "pending" ? (same(now, f.before) ? null : INTERRUPTED) : whyDifferent(now, f.after);
    if (why) out.push({ kind: "file", what: f.path, why });
  }
  return out;
}

/** Put every file back as it was before `rec`, newest change first. What is there now is kept in `undoRec` first, so
 * nothing is lost. Each kept copy is written into `undoRec` (pending) right away, so a failure or crash partway still
 * leaves a record of everything that was set aside. The caller writes `undoRec` when it is done. */
export function undoFiles(store: UndoStore, rec: ActionRecord, undoRec: ActionRecord): void {
  const sources = new Map<string, string>();
  for (const f of rec.files) {
    if (!f.before.exists) continue;
    const src = f.before.copy ? store.copyPath(f.before.copy) : "";
    if (!src || !present(src)) throw Object.assign(new Error(`The kept copy of ${f.path} is missing`), { code: COPY_GONE, file: f.path });
    sources.set(f.before.copy!, src);
  }
  const status = undoRec.status;
  undoRec.status = "pending";
  let done = 0;
  // The error keeps the system's text (for the log); the record's `problem` is the plain words History shows.
  const fail = (e: unknown, file: string): never => {
    const msg = e instanceof Error ? e.message : String(e);
    const note = done ? `${msg}. ${done} of ${rec.files.length} files were already put back; the rest were not` : msg;
    const err = Object.assign(new Error(note, { cause: e }), { file, done, total: rec.files.length });
    undoRec.problem = plainUndoError(err);
    try { store.write(undoRec); } catch { /* the original error matters more */ }
    throw err;
  };
  for (const f of [...rec.files].reverse()) {
    let current: FileState;
    const links = !!(f.before.link || f.after.link); // a link is put back as a link, never followed
    try {
      current = store.keep(f.path, undoRec.id, links);
    } catch (e) { return fail(e, f.path); }
    const entry = { path: f.path, before: current, after: { exists: false } as FileState };
    undoRec.files.push(entry);
    try { store.write(undoRec); } catch (e) { return fail(e, f.path); }
    try {
      if (current.exists) fs.rmSync(f.path, { recursive: true, force: true }); // its bytes are safe in history first
      if (f.before.exists) cloneTo(sources.get(f.before.copy!)!, f.path, !!f.before.link);
    } catch (e) {
      try {
        // Put back what was there, unless the failure left it untouched.
        if (current.exists && !same(links ? linkState(f.path) : stateOf(f.path), current)) {
          fs.rmSync(f.path, { recursive: true, force: true });
          cloneTo(store.copyPath(current.copy), f.path, !!current.link);
        }
      } catch { /* the kept copy is still recorded in undoRec */ }
      return fail(e, f.path);
    }
    entry.after = links ? linkState(f.path) : stateOf(f.path);
    done++;
    try { store.write(undoRec); } catch (e) { return fail(e, f.path); }
  }
  undoRec.status = status;
}
