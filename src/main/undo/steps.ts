/** What the assistant's own tools (its commands and file edits, not Assist's) change in a set's work folder: one history
 * record per step in the chat view, one per turn in the terminal view. What Assist's own tools (and undos from History)
 * change is taken into the baseline as their records are written, so it isn't recorded twice. By the time a step is
 * recorded its change has already happened, so nothing here refuses or throws: a failure is logged, the caller says so
 * in plain words, and a new baseline is taken so the steps after it are still recorded. */
import fs from "node:fs";
import path from "node:path";
import { isValidId, type UndoSource, type UndoStore } from "./store";
import { WorkFolder } from "./workfolder";

/** What the user is told when a step's changes couldn't be recorded. */
export const NOT_RECORDED = "Assist couldn't record what that step changed in the work folder, so it can't be undone from History.";
const TITLE_MAX = 120;

export interface StepMeta { source: UndoSource; tool: string; title: string; turn?: string | null }
/**
 * begin: a turn starts. One still open (it never ended: stopped mid-turn, its assistant gone, its end never came) is
 * recorded first, as it began, then the folder as it is now is where the new one starts; `open` says how to record
 * this one if it never ends. settle: record what one step changed. end: record what changed since the turn's last
 * step (as `meta` says, else as it began) and close it. Each returns false, having logged why, when it couldn't.
 * Nothing is recorded without a baseline to compare with (the first turn starts from nothing before it).
 */
export interface WorkSteps { begin(open: StepMeta): boolean; settle(meta: StepMeta): boolean; end(meta?: StepMeta): boolean }

/** Assist's own tools, which keep their own records: its Live and Audial servers, as each assistant names them
 * (mcp__audial-live__set_tempo in Claude Code and Codex, audial_stem_split in OpenCode). */
export function isAssistTool(name: string): boolean {
  return /^(?:mcp__(?:audial-live|audial)__|(?:audial-live|audial)_)./.test(name);
}

/** A record's title: the tool row's title and its detail on one line ("Run a command: python3 mix.py"), at most 120
 * characters. */
export function stepTitle(title: string, detail = ""): string {
  const s = [title, detail].map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean).join(": ");
  return s.length > TITLE_MAX ? `${s.slice(0, TITLE_MAX - 1)}…` : s;
}

const fold = (p: string) => (process.platform === "darwin" ? p.toLowerCase() : p);

export class FolderSteps implements WorkSteps {
  private folder: WorkFolder;
  /** The folders recorded, the work folder first. */
  private roots: string[];
  /** The turn begun and not ended, as it is to be recorded. */
  private open: StepMeta | null = null;

  constructor(private readonly o: { dir: string; store: UndoStore; baseDir: string; log?: (line: string) => void; changed?: () => void }) {
    this.roots = [o.dir];
    this.folder = new WorkFolder(this.roots, o.store, o.baseDir);
  }

  /** Record these folders, the work folder first (for Codex also where Assist stages presets: agents/codex.ts
   * codexRoots), from the next turn on. A turn still open is recorded first, in the folders it began with. */
  recordIn(roots: string[]): this {
    if (roots.length === this.roots.length && roots.every((r, i) => r === this.roots[i])) return this;
    if (this.open && this.folder.hasBaseline) this.settle(this.open);
    this.open = null;
    this.roots = [...roots];
    this.folder = new WorkFolder(this.roots, this.o.store, this.o.baseDir);
    return this;
  }

  /** A record that already holds what changed at its files (Assist's own tool's, from its end event's undo id, or an
   * undo run from History): their state now goes into the baseline, with no record, so a step records only what
   * changes there after it. */
  absorbRecord(id: string): void {
    if (!isValidId(id)) return;
    try {
      const files = this.o.store.get(id)?.files;
      if (!Array.isArray(files)) return;
      const reals = this.roots.map((r) => { try { return fs.realpathSync.native(r); } catch { return null; } }); // null: not there
      const paths = files.flatMap((f) => (typeof f?.path === "string" ? [this.inFolder(f.path, reals)] : []));
      this.folder.absorb(paths);
    } catch (e) {
      this.fail(`take in ${id}`, e);
    }
  }

  begin(open: StepMeta): boolean {
    const before = this.open ? this.record(this.open) : true;
    this.open = open;
    try {
      this.folder.baseline();
      return before;
    } catch (e) {
      this.fail("take a baseline", e);
      return false;
    }
  }

  end(meta?: StepMeta): boolean {
    const begun = this.open;
    this.open = null;
    const m = meta ?? begun;
    if (!m) return true;
    // A turn this began with no baseline left (taking one, or a record into it, failed): what it changed can't be told.
    return begun || this.folder.hasBaseline ? this.record(m) : true;
  }

  /** Record what the turn begun changed, as `meta` says. False, having logged why, when it couldn't: there is no
   * baseline to compare with (taking one failed, or taking a record into it did), or the settle failed. */
  private record(meta: StepMeta): boolean {
    if (this.folder.hasBaseline) return this.settle(meta);
    this.fail(`record "${meta.title}"`, new Error("its baseline was lost during the turn, so there's nothing to compare with"));
    return false;
  }

  settle(meta: StepMeta): boolean {
    try {
      if (this.folder.settle(meta)) this.o.changed?.();
      return true;
    } catch (e) {
      this.fail(`record "${meta.title}"`, e);
      try { this.folder.baseline(); } catch (e2) { this.fail("take a new baseline", e2); }
      return false;
    }
  }

  /** The tool server names a file by where it really is (its working folder is resolved); the scan names it by each
   * root's path as the app has it. `reals`: each root's real path, in the same order. */
  private inFolder(p: string, reals: (string | null)[]): string {
    for (const [i, dir] of this.roots.entries()) {
      for (const root of [dir, reals[i]]) {
        if (root && fold(p).startsWith(fold(root) + path.sep)) return dir + p.slice(root.length);
      }
    }
    return p;
  }

  private fail(what: string, e: unknown): void {
    this.o.log?.(`couldn't ${what} in the work folder: ${e instanceof Error ? e.message : String(e)}`);
  }
}
