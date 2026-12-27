import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import { fileConflicts, plainUndoError, undoFiles } from "../../src/main/undo/files";
import { type ActionRecord, type FileChange, UndoStore, stateOf } from "../../src/main/undo/store";
import { tmpdir, WIN } from "./helpers";

let dir: string;
let work: string;
let store: UndoStore;
beforeEach(() => { dir = tmpdir("afl-undo-"); work = tmpdir("afl-work-"); store = new UndoStore(dir); });

function record(id: string, files: FileChange[], status: "pending" | "done" = "done"): ActionRecord {
  return { v: 1, id, at: Date.now(), status, source: "audial-live", tool: "t", title: "T", turn: null, call: null, files, live: [] };
}
const blank = (id: string): ActionRecord => record(id, []);

/** An action that overwrote `p` with `after`. */
function overwrite(p: string, after: string): ActionRecord {
  const id = store.newId();
  const before = store.keep(p, id);
  fs.writeFileSync(p, after);
  const r = record(id, [{ path: p, before, after: stateOf(p) }]);
  store.write(r);
  return r;
}

test("restores an overwritten file", () => {
  const p = path.join(work, "a.txt");
  fs.writeFileSync(p, "old");
  const r = overwrite(p, "new");
  const u = blank(store.newId());
  undoFiles(store, r, u);
  expect(fs.readFileSync(p, "utf8")).toBe("old");
  expect(u.files).toHaveLength(1);
  expect(u.files[0].before.exists).toBe(true);
  expect(fs.readFileSync(path.join(dir, u.files[0].before.copy!), "utf8")).toBe("new");
  expect(u.files[0].after.sha256).toBe(r.files[0].before.sha256);
});

test("moves a created file into history instead of deleting it", () => {
  const p = path.join(work, "new.txt");
  const id = store.newId();
  const before = store.keep(p, id);
  fs.writeFileSync(p, "made");
  const r = record(id, [{ path: p, before, after: stateOf(p) }]);
  const u = blank(store.newId());
  undoFiles(store, r, u);
  expect(fs.existsSync(p)).toBe(false);
  expect(fs.readFileSync(path.join(dir, u.files[0].before.copy!), "utf8")).toBe("made");
  expect(u.files[0].after).toEqual({ exists: false });
});

test("puts back a removed file", () => {
  const p = path.join(work, "gone.txt");
  fs.writeFileSync(p, "keep me");
  const id = store.newId();
  const before = store.keep(p, id);
  fs.unlinkSync(p);
  const r = record(id, [{ path: p, before, after: { exists: false } }]);
  undoFiles(store, r, blank(store.newId()));
  expect(fs.readFileSync(p, "utf8")).toBe("keep me");
});

test("reports a file changed after the action", () => {
  const p = path.join(work, "a.txt");
  fs.writeFileSync(p, "old");
  const r = overwrite(p, "new");
  expect(fileConflicts(r)).toEqual([]);
  fs.writeFileSync(p, "later");
  const c = fileConflicts(r);
  expect(c).toHaveLength(1);
  expect(c[0].kind).toBe("file");
  expect(c[0].what).toBe(p);
  expect(c[0].why).toContain("changed");
});

test("reports a created file that was deleted since", () => {
  const p = path.join(work, "new.txt");
  const id = store.newId();
  const before = store.keep(p, id);
  fs.writeFileSync(p, "made");
  const r = record(id, [{ path: p, before, after: stateOf(p) }]);
  fs.unlinkSync(p);
  const c = fileConflicts(r);
  expect(c[0].what).toBe(p);
  expect(c[0].why).toContain("deleted");
});

test("an interrupted record asks about each file that isn't as it was before", () => {
  const p = path.join(work, "a.txt");
  const q = path.join(work, "b.txt");
  const made = path.join(work, "made.txt");
  fs.writeFileSync(p, "old");
  fs.writeFileSync(q, "same");
  const id = store.newId();
  const files = [p, q, made].map((f) => ({ path: f, before: store.keep(f, id), after: { exists: false } }));
  fs.writeFileSync(p, "new");
  fs.writeFileSync(made, "made");
  // Its `after` is a placeholder: any file not as it was before may hold a later change, so Undo asks.
  const why = "this step was interrupted, so Assist can't tell what changed since";
  expect(fileConflicts(record(id, files, "pending"))).toEqual([{ kind: "file", what: p, why }, { kind: "file", what: made, why }]);
  fs.writeFileSync(p, "old");
  fs.unlinkSync(made);
  expect(fileConflicts(record(id, files, "pending"))).toEqual([]);
});

test("failures are told in plain words, naming the file and not its folder", () => {
  const err = (code: string, extra: object = {}) => Object.assign(new Error(`${code}: raw text, open '/x/y'`), { code }, extra);
  const at = { file: "/Users/someone/Music/song.mid" };
  expect(plainUndoError(Object.assign(new Error("Couldn't keep a copy of /a/b (ENOSPC: no space left)", { cause: err("ENOSPC") }), at)))
    .toBe("There isn't enough free space to keep a copy, so nothing more was changed.");
  expect(plainUndoError(err("EACCES", at))).toBe("Assist isn't allowed to change song.mid.");
  expect(plainUndoError(err("EPERM", at))).toBe("Assist isn't allowed to change song.mid.");
  expect(plainUndoError(err("EIO", at))).toBe("Something went wrong putting song.mid back, so Assist stopped there.");
  expect(plainUndoError(new Error("boom"))).toBe("Something went wrong, so Assist stopped before putting anything back.");
  expect(plainUndoError(err("EACCES", { ...at, done: 1, total: 3 })))
    .toBe("Assist isn't allowed to change song.mid. 1 of 3 files were already put back; the rest weren't.");
  // A kept copy that's gone, as undoFiles reports it.
  const p = path.join(work, "song.mid");
  fs.writeFileSync(p, "old");
  const r = overwrite(p, "new");
  fs.rmSync(path.join(dir, r.files[0].before.copy!));
  let thrown: unknown;
  try { undoFiles(store, r, blank(store.newId())); } catch (e) { thrown = e; }
  expect(plainUndoError(thrown)).toBe("The saved copy of song.mid is gone, so it can't be put back.");
});

test("undoing anyway keeps the later version in the undo record", () => {
  const p = path.join(work, "a.txt");
  fs.writeFileSync(p, "old");
  const r = overwrite(p, "new");
  fs.writeFileSync(p, "later");
  const u = blank(store.newId());
  undoFiles(store, r, u);
  expect(fs.readFileSync(p, "utf8")).toBe("old");
  expect(fs.readFileSync(path.join(dir, u.files[0].before.copy!), "utf8")).toBe("later");
});

test("a missing kept copy is an error", () => {
  const p = path.join(work, "a.txt");
  fs.writeFileSync(p, "old");
  const r = overwrite(p, "new");
  fs.rmSync(path.join(dir, r.files[0].before.copy!));
  expect(() => undoFiles(store, r, blank(store.newId()))).toThrow(`The kept copy of ${p} is missing`);
  expect(fs.readFileSync(p, "utf8")).toBe("new");
});

test("moves a created folder into history", () => {
  const d = path.join(work, "made");
  const id = store.newId();
  const before = store.keep(d, id);
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, "f.txt"), "inside");
  const r = record(id, [{ path: d, before, after: stateOf(d) }]);
  const u = blank(store.newId());
  undoFiles(store, r, u);
  expect(fs.existsSync(d)).toBe(false);
  expect(fs.readFileSync(path.join(dir, u.files[0].before.copy!, "f.txt"), "utf8")).toBe("inside");
});

test("a move the files tool recorded (both paths) is put back where it was", () => {
  const src = path.join(work, "kick.wav");
  const dest = path.join(work, "Samples", "kick.wav");
  fs.writeFileSync(src, "kick");
  const id = store.newId();
  const a = store.keep(src, id);
  const b = store.keep(dest, id);
  fs.mkdirSync(path.dirname(dest));
  fs.renameSync(src, dest);
  const r = record(id, [{ path: src, before: a, after: { exists: false } }, { path: dest, before: b, after: stateOf(dest) }]);
  expect(fileConflicts(r)).toEqual([]);
  undoFiles(store, r, blank(store.newId()));
  expect(fs.readFileSync(src, "utf8")).toBe("kick");
  expect(fs.existsSync(dest)).toBe(false);
});

test("a removed link comes back as the same link, as the files tool keeps one", () => {
  const target = path.join(work, "kick.wav");
  fs.writeFileSync(target, "kick");
  const lnk = path.join(work, "kick link.wav");
  fs.symlinkSync(target, lnk);
  const id = store.newId();
  const before = store.keep(lnk, id, true);
  expect(before).toMatchObject({ exists: true, link: true });
  fs.unlinkSync(lnk);
  const r = record(id, [{ path: lnk, before, after: { exists: false } }]);
  expect(fileConflicts(r)).toEqual([]);
  undoFiles(store, r, blank(store.newId()));
  expect(fs.readlinkSync(lnk)).toBe(target);
});

test("walks changes newest first", () => {
  const a = path.join(work, "a.txt");
  fs.writeFileSync(a, "v0");
  const id = store.newId();
  const b1 = store.keep(a, id);
  fs.writeFileSync(a, "v1");
  const b2 = store.keep(a, id);
  fs.writeFileSync(a, "v2");
  const r = record(id, [
    { path: a, before: b1, after: { exists: true, sha256: b2.sha256, size: 2 } },
    { path: a, before: b2, after: stateOf(a) },
  ]);
  undoFiles(store, r, blank(store.newId()));
  expect(fs.readFileSync(a, "utf8")).toBe("v0");
});

test("a user file added to an agent-made folder is a conflict", () => {
  const d = path.join(work, "made");
  const id = store.newId();
  const before = store.keep(d, id);
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, "f.txt"), "inside");
  const r = record(id, [{ path: d, before, after: stateOf(d) }]);
  expect(fileConflicts(r)).toEqual([]);
  fs.writeFileSync(path.join(d, "mine.txt"), "later");
  const c = fileConflicts(r);
  expect(c[0].what).toBe(d);
  expect(c[0].why).toContain("changed");
});

test("a folder state without a signature compares existence only", () => {
  const d = path.join(work, "old");
  fs.mkdirSync(d);
  const r = record(store.newId(), [{ path: d, before: { exists: false }, after: { exists: true, dir: true } }]);
  fs.writeFileSync(path.join(d, "x"), "1");
  expect(fileConflicts(r)).toEqual([]);
});

// A read-only folder is what makes the restore fail: Windows has no such folder (and root can write in one anyway).
test.skipIf(WIN || process.getuid?.() === 0)("when the second restore fails, the first stays undone and every kept copy is recorded", () => {
  const a = path.join(work, "a.txt");
  const lockedDir = path.join(work, "locked");
  fs.mkdirSync(lockedDir);
  const b = path.join(lockedDir, "b.txt");
  fs.writeFileSync(a, "a-old");
  fs.writeFileSync(b, "b-old");
  const id = store.newId();
  const ba = store.keep(a, id);
  const bb = store.keep(b, id);
  fs.writeFileSync(a, "a-new");
  fs.writeFileSync(b, "b-new");
  const r = record(id, [{ path: a, before: ba, after: stateOf(a) }, { path: b, before: bb, after: stateOf(b) }]);
  const u = blank(store.newId());
  // Newest first: b is put back, then a. Make a's folder read-only so removing a fails.
  const aDir = path.join(work, "adir");
  fs.mkdirSync(aDir);
  const a2 = path.join(aDir, "a.txt");
  fs.renameSync(a, a2);
  r.files[0].path = a2;
  fs.chmodSync(aDir, 0o555);
  try {
    expect(() => undoFiles(store, r, u)).toThrow(/1 of 2 files were already put back/);
  } finally {
    fs.chmodSync(aDir, 0o755);
  }
  expect(fs.readFileSync(b, "utf8")).toBe("b-old");
  expect(fs.readFileSync(a2, "utf8")).toBe("a-new");
  const onDisk = store.get(u.id)!;
  expect(onDisk.status).toBe("pending");
  // What History shows: plain words, the file's name only.
  expect(onDisk.problem).toBe("Assist isn't allowed to change a.txt. 1 of 2 files were already put back; the rest weren't.");
  expect(onDisk.files.map((f) => f.path)).toEqual([b, a2]);
  for (const f of onDisk.files) expect(fs.existsSync(path.join(dir, f.before.copy!))).toBe(true);
  expect(fs.readFileSync(path.join(dir, onDisk.files[0].before.copy!), "utf8")).toBe("b-new");
  expect(onDisk.files[0].after.exists).toBe(true);
});
