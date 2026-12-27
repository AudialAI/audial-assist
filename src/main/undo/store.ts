/** The undo history on disk: actions/<id>.json (one record per action, written atomically) and copies/<id>/<n> (the
 * bytes of each file as it was before an action touched it). The layout is shared with the tool server's Python store
 * (live/src/audial_live/undo_store.py) and fixed by live/tests/fixtures/undo/record-v1.json. */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Conflict, UndoSource } from "../../shared/types";

export type { Conflict, UndoSource };
/** `link`: the path is a symbolic link, recorded as the link itself (its `sha256` is of the target text), never followed. */
export interface FileState { exists: boolean; dir?: boolean; sha256?: string; size?: number; copy?: string; link?: boolean }
export interface FileChange { path: string; before: FileState; after: FileState }
export interface ActionRecord {
  v: 1; id: string; at: number; status: "pending" | "done"; source: UndoSource;
  tool: string; title: string; turn?: string | null; call?: number | null; files: FileChange[]; live: unknown[];
  irreversible?: string[]; undone?: { at: number; record: string } | null; undoOf?: string | null;
  problem?: string | null; purged?: boolean;
}

const DAY = 86400000;
const ID_RE = /^a-\d{13}-[0-9a-f]{6}$/;

export const isValidId = (id: unknown): id is string => typeof id === "string" && ID_RE.test(id);

/** sha256 of "<relpath>\t<size>\t<mtime ms>\n" for every file under a folder (POSIX relpaths, lines sorted bytewise,
 * symlinks listed by lstat, not followed; `.DS_Store` and `*.asd` files skipped). Python's tree_signature computes the same value. */
export function treeSignature(dir: string): string {
  const lines: Buffer[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full, `${rel}${e.name}/`); continue; }
      if (e.name === ".DS_Store" || e.name.endsWith(".asd")) continue; // Finder and Live regenerate these
      const st = fs.lstatSync(full, { bigint: true });
      lines.push(Buffer.from(`${rel}${e.name}\t${st.size}\t${st.mtimeNs / 1000000n}\n`, "utf8"));
    }
  };
  walk(dir, "");
  lines.sort(Buffer.compare);
  return crypto.createHash("sha256").update(Buffer.concat(lines)).digest("hex");
}

export function sha256File(p: string): string {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

/** What is at `p` now (no copy). A folder carries its tree signature in `sha256`. Something that is neither a file nor a
 * folder (a FIFO, a socket, a device) is known by its existence alone: it is never opened (reading a FIFO waits for a
 * writer forever). */
export function stateOf(p: string): FileState {
  let st: fs.Stats;
  try { st = fs.statSync(p); } catch { return { exists: false }; }
  if (st.isDirectory()) return { exists: true, dir: true, sha256: treeSignature(p) };
  if (!st.isFile()) return { exists: true };
  return { exists: true, sha256: sha256File(p), size: st.size };
}

/** Like stateOf, but a symbolic link is the link itself (its target text is hashed), not what it points at. */
export function linkState(p: string): FileState {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return { exists: false }; }
  if (!st.isSymbolicLink()) return stateOf(p);
  return { exists: true, link: true, sha256: crypto.createHash("sha256").update(fs.readlinkSync(p)).digest("hex") };
}

/** Clone src to dst (copy-on-write where the volume allows, else a full copy). Throws if no copy was made.
 * With `asLink`, a symbolic link at src is copied as a link (same target text) instead of what it points at. */
export function cloneTo(src: string, dst: string, asLink = false): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    if (asLink && fs.lstatSync(src).isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(src), dst);
    } else if (fs.statSync(src).isDirectory()) {
      if (process.platform === "darwin") {
        try { execFileSync("cp", ["-cR", src, dst], { stdio: "ignore" }); return; } catch { fs.rmSync(dst, { recursive: true, force: true }); }
      }
      fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    } else {
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
    }
  } catch (e) {
    fs.rmSync(dst, { recursive: true, force: true });
    throw e;
  }
}

export class UndoStore {
  constructor(readonly dir: string) {}

  private actionPath(id: string): string {
    if (!isValidId(id)) throw new Error(`Not a history id: ${JSON.stringify(id)}`);
    return path.join(this.dir, "actions", `${id}.json`);
  }

  /** Where a record's `copy` (relative to the history folder) is on disk. Throws unless it is inside copies/. */
  copyPath(rel: unknown): string {
    const root = path.resolve(this.dir, "copies");
    const full = typeof rel === "string" ? path.resolve(this.dir, rel) : "";
    if (!full.startsWith(root + path.sep)) throw new Error(`A kept copy points outside the history: ${JSON.stringify(rel)}`);
    return full;
  }

  list(): ActionRecord[] {
    let names: string[];
    try { names = fs.readdirSync(path.join(this.dir, "actions")); } catch { return []; }
    const out: ActionRecord[] = [];
    for (const n of names) {
      if (!n.endsWith(".json")) continue;
      const id = n.slice(0, -5);
      if (!isValidId(id)) continue;
      const r = this.get(id);
      if (r && r.id === id && Number.isFinite(r.at)) out.push(r);
    }
    return out.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
  }

  get(id: string): ActionRecord | null {
    const p = this.actionPath(id);
    try { return JSON.parse(fs.readFileSync(p, "utf8")) as ActionRecord; } catch { return null; }
  }

  write(rec: ActionRecord): void {
    const p = this.actionPath(rec.id);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${crypto.randomBytes(3).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
    fs.renameSync(tmp, p);
  }

  newId(): string { return `a-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`; }

  /** Keep a copy of what is at `p` under copies/<recId>/<n>. A path with nothing there has nothing to keep. */
  keep(p: string, recId: string, asLink = false): FileState {
    if (!isValidId(recId)) throw new Error(`Not a history id: ${JSON.stringify(recId)}`);
    const state = asLink ? linkState(p) : stateOf(p);
    if (!state.exists) return state;
    // A FIFO, a socket or a device: there is nothing to copy (nor to put back), and copying a FIFO would wait forever.
    if (!state.dir && !state.link && state.sha256 === undefined) throw new Error(`Couldn't keep a copy of ${p} (it's not a regular file)`);
    const base = path.join(this.dir, "copies", recId);
    let n = 0;
    try { for (const f of fs.readdirSync(base)) if (/^\d+$/.test(f)) n = Math.max(n, Number(f) + 1); } catch { /* none yet */ }
    const rel = `copies/${recId}/${n}`;
    try {
      cloneTo(p, path.join(this.dir, rel), asLink);
    } catch (e) {
      throw new Error(`Couldn't keep a copy of ${p} (${e instanceof Error ? e.message : String(e)})`, { cause: e });
    }
    return { ...state, copy: rel };
  }

  /** Delete records, and their copies, from more than `maxAgeDays` before `now`. Returns how many records went. */
  prune(now: number, maxAgeDays = 30): number {
    let n = 0;
    for (const r of this.list()) {
      if (now - r.at <= maxAgeDays * DAY) continue;
      fs.rmSync(path.join(this.dir, "copies", r.id), { recursive: true, force: true });
      fs.rmSync(this.actionPath(r.id), { force: true });
      n++;
    }
    return n;
  }
}
