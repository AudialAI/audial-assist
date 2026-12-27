/** Records what an agent's command or file tool changed in the set's work folder: a clone of the folder is kept as the
 * baseline, and after each tool call the folder is compared with it. Whatever differs becomes one history record. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type ActionRecord, type FileChange, type FileState, type UndoSource, type UndoStore, linkState, stateOf } from "./store";

/** One file or symbolic link as it was seen. Folders aren't entries; their files are. Nothing else is (a FIFO, a socket):
 * reading or copying one could wait forever, and there is nothing in it to put back. */
interface Seen { path: string; kind: "file" | "link"; size: bigint; mtime: bigint; ctime: bigint; ino: bigint }
interface Change { was?: Seen; now?: Seen }

const ignored = (name: string) => name === ".DS_Store" || name.endsWith(".asd"); // Finder and Live regenerate these
const differs = (a: Seen, b: Seen) => a.path !== b.path || a.kind !== b.kind || a.size !== b.size || a.mtime !== b.mtime || a.ctime !== b.ctime || a.ino !== b.ino;
// On a Mac the same file can be reached by names that differ only in letter case, so entries are matched on the folded name.
const keyOf = (p: string) => (process.platform === "darwin" ? p.toLowerCase() : p);
const isGone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as { code?: string }).code ?? "");

/** Whether a path is one of these, or under one (names matched as entries are). */
function within(paths: Iterable<string>): (p: string | undefined) => boolean {
  const keys = new Set([...paths].map(keyOf));
  return (p) => {
    for (let q = p; q && keys.size; q = path.dirname(q)) {
      if (keys.has(keyOf(q))) return true;
      if (path.dirname(q) === q) break;
    }
    return false;
  };
}

function scan(dir: string, out: Map<string, Seen>): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { scan(full, out); continue; }
    if (ignored(e.name)) continue;
    try {
      const st = fs.lstatSync(full, { bigint: true });
      if (!st.isFile() && !st.isSymbolicLink()) continue; // a FIFO, a socket, a device: nothing to copy (a FIFO would block)
      const k = out.has(keyOf(full)) ? full : keyOf(full); // two names differing only in case: a case-sensitive volume
      out.set(k, { path: full, kind: st.isSymbolicLink() ? "link" : "file", size: st.size, mtime: st.mtimeNs, ctime: st.ctimeNs, ino: st.ino });
    } catch { /* gone since the listing */ }
  }
}

/** A root given through a symbolic link is copied as the folder it names (-H), not as the link. */
function cloneTree(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    execFileSync("/bin/cp", ["-cRH", src, dst], { stdio: "ignore" });
  } catch {
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(fs.realpathSync(src), dst, { recursive: true, verbatimSymlinks: true });
  }
}

/** What is at a path whose file went: nothing, or something else (a folder) in its place. A folder that can't be read
 * all through is recorded by its existence alone (undo/files.ts accepts that), so it can't fail every later settle. */
function goneOrFolder(p: string): FileState {
  try { return linkState(p); } catch { return { exists: true, dir: true }; }
}

export class WorkFolder {
  private seen = new Map<string, Seen>();
  private valid = false; // true only while `seen` and the baseline folder match each other
  constructor(private roots: string[], private store: UndoStore, private baseDir: string) {}

  /** A baseline to compare with is there (settle would not throw for want of one). */
  get hasBaseline(): boolean { return this.valid; }

  private baselinePath(p: string): string {
    for (let i = 0; i < this.roots.length; i++) {
      const rel = path.relative(this.roots[i], p);
      if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return path.join(this.baseDir, String(i), rel);
    }
    throw new Error(`Not in the work folder: ${p}`);
  }

  /** Clone each root into baseDir and note every file's size, times and inode. Throws (leaving settle unusable until a
   * baseline succeeds) if a root can't be cloned. */
  baseline(): void {
    this.valid = false;
    fs.rmSync(this.baseDir, { recursive: true, force: true });
    const seen = new Map<string, Seen>();
    this.roots.forEach((r, i) => {
      if (!fs.existsSync(r)) return;
      cloneTree(r, path.join(this.baseDir, String(i)));
      scan(r, seen);
    });
    this.seen = seen;
    this.valid = true;
  }

  /** Record what changed since the last baseline or settle, then bring the baseline up to date. Null if nothing did.
   * Paths in `meta.skip` (in the roots' form), and everything under them, are not recorded (they already were) but the
   * baseline still moves on for them. Throws, with nothing recorded and the baseline untouched, if the baseline is
   * missing or can't be read. */
  settle(meta: { source: UndoSource; tool: string; title: string; turn?: string | null; skip?: Set<string> }): ActionRecord | null {
    if (!this.valid) throw new Error("The work folder has no baseline to compare with");
    const skipped = within(meta.skip ?? []);
    const changes = this.changes(() => true);
    // Deepest names first, so undoing in reverse order clears a path before anything under it is put back.
    const at = (c: Change) => (c.was ?? c.now!).path;
    changes.sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));

    const id = this.store.newId();
    const files: FileChange[] = [];
    try {
      for (const c of changes) {
        const { was, now: cur } = c;
        if (skipped(cur?.path) || skipped(was?.path)) continue;
        const rename = !!(was && cur && was.path !== cur.path); // only the letter case of the name changed
        const wasLink = was?.kind === "link";
        let base = "";
        if (was) {
          base = this.baselinePath(was.path);
          try { fs.lstatSync(base); } catch { throw new Error(`The baseline copy of ${was.path} is missing`); }
        }
        const after: FileState = cur ? (cur.kind === "link" ? linkState(cur.path) : stateOf(cur.path)) : goneOrFolder(was!.path);
        if (was && cur && !rename && was.kind === cur.kind) {
          const old = wasLink ? linkState(base) : stateOf(base);
          if (old.sha256 === after.sha256) continue; // touched, not changed
        }
        const before: FileState = was ? this.store.keep(base, id, wasLink) : { exists: false };
        files.push({ path: was ? was.path : cur!.path, before, after }); // a renamed file is undone through its old name
      }
    } catch (e) {
      fs.rmSync(path.join(this.store.dir, "copies", id), { recursive: true, force: true });
      throw e;
    }
    let rec: ActionRecord | null = null;
    if (files.length) {
      rec = { v: 1, id, at: Date.now(), status: "done", source: meta.source, tool: meta.tool, title: meta.title, turn: meta.turn ?? null, files, live: [] };
      try { this.store.write(rec); } catch (e) { fs.rmSync(path.join(this.store.dir, "copies", id), { recursive: true, force: true }); throw e; }
    }
    // The record is safe; now move the baseline on.
    this.moveOn(changes);
    return rec;
  }

  /** Take these paths, and what is under them, into the baseline as they are now, recording nothing: another record
   * (Assist's own tool's, or an undo's) already holds what changed there. A later settle records only what changes
   * after this. Nothing happens without a baseline (the next settle can't run either). */
  absorb(paths: string[]): void {
    if (!this.valid || !paths.length) return;
    const under = within(paths);
    this.moveOn(this.changes((p) => under(p)));
  }

  /** What differs between the baseline and the folder now, for the paths `include` takes. */
  private changes(include: (p: string) => boolean): Change[] {
    const now = new Map<string, Seen>();
    for (const r of this.roots) scan(r, now);
    const changes: Change[] = [];
    for (const [k, s] of now) { const was = this.seen.get(k); if (include(s.path) && (!was || differs(was, s))) changes.push({ was, now: s }); }
    for (const [k, w] of this.seen) if (!now.has(k) && include(w.path)) changes.push({ was: w });
    return changes;
  }

  /** Bring the baseline up to date for these changes. If that fails, the next settle must not trust it. */
  private moveOn(changes: Change[]): void {
    try {
      for (const c of changes) if (!c.now) this.refresh(c);
      for (const c of changes) if (c.now) this.refresh(c);
    } catch {
      this.valid = false;
    }
  }

  private refresh({ was, now }: Change): void {
    if (was) {
      try { fs.rmSync(this.baselinePath(was.path), { recursive: true, force: true }); } catch (e) { if (!isGone(e)) throw e; }
    }
    if (!now) { this.seen.delete(keyOf(was!.path)); return; }
    const base = this.baselinePath(now.path);
    fs.rmSync(base, { recursive: true, force: true }); // whatever the baseline had there (a folder, say) is stale
    fs.mkdirSync(path.dirname(base), { recursive: true });
    if (now.kind === "link") fs.symlinkSync(fs.readlinkSync(now.path), base);
    else fs.copyFileSync(now.path, base, fs.constants.COPYFILE_FICLONE);
    this.seen.set(keyOf(now.path), now);
  }
}
