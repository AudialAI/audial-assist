/** What Audial's hosted tools download. The `audial` server (audial-mcp) puts each run in a folder of its own,
 * <results folder>/<tool>/<date>_<time>_<name> (its results.py new_job_dir, made as the job starts), and each new run
 * folder becomes a history record: Undo moves it into the history (never deletes it), but the credits the run used
 * don't come back. In the chat view each Audial call records the folder its result names (AudialCalls); the terminal
 * view, which sees no calls, records what is new in the results folder once per turn (withResults). */
import fs from "node:fs";
import path from "node:path";
import { AUDIAL_TOOL_PAGES } from "../../shared/audialTools";
import { toolLabel } from "../../shared/chat";
import { paths } from "../paths";
import { stepTitle, type StepMeta, type WorkSteps } from "./steps";
import { type ActionRecord, type UndoSource, type UndoStore, stateOf } from "./store";

/** What the user is told when a run's results couldn't be recorded. */
export const RESULTS_NOT_RECORDED = "Assist couldn't record what Audial made, so it can't be undone from History.";

/** The Audial tool a call is for (its folder's name in the results folder), as each assistant names it:
 * mcp__audial__stem_split (Claude Code, and Codex's chat rows), audial/stem_split (Codex's requests), audial_stem_split
 * (OpenCode). Null for anything else, Live's tools (audial-live) included. */
export function audialToolOf(name: string | undefined): string | null {
  return /^(?:mcp__audial__|audial\/|audial_)(.+)$/.exec(name ?? "")?.[1] ?? null;
}

/** Where the Audial server downloads, as audial-mcp 0.14.0's config.py reads it: $AUDIAL_RESULTS_DIR (its $VARS and a
 * leading ~ expanded), else ~/Audial. `home`: the home folder (a test's own under AUDIAL_TEST_HOME). */
export function resultsRoot(env: Record<string, string | undefined> = process.env, home = paths().home): string {
  const raw = (env.AUDIAL_RESULTS_DIR || "~/Audial").replace(/\$(\w+)|\$\{([^}]*)\}/g, (m, a, b) => env[a ?? b] ?? m);
  const p = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  return path.resolve(home, p);
}

const isGone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as { code?: string }).code ?? "");
const toolOf = (runFolder: string) => path.basename(path.dirname(runFolder));

/** The folders in `dir` (not links, files or hidden names); none when it isn't there. */
function foldersIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  } catch (e) {
    if (isGone(e)) return [];
    throw e;
  }
}

/** Every run folder under the results folder, two levels down (<tool>/<run>), by its full path. */
export function listResultFolders(root: string): Set<string> {
  const out = new Set<string>();
  for (const tool of foldersIn(root)) for (const run of foldersIn(path.join(root, tool))) out.add(path.join(root, tool, run));
  return out;
}

/** The run folders a tool's result names: its `output_dir` and its files' `path`s (audial-mcp's JobResult, as text,
 * perhaps clipped), as <root>/<tool>/<run>. A file's path is where it really is, so a linked results folder is
 * matched by its real place too. */
export function namedRunFolders(output: string, root: string): Set<string> {
  const out = new Set<string>();
  let real: string | null = null;
  try { real = fs.realpathSync.native(root); } catch { /* not there */ }
  for (const m of output.matchAll(/"(?:output_dir|path)"\s*:\s*("(?:[^"\\]|\\.)*")/g)) {
    let p: unknown;
    try { p = JSON.parse(m[1]); } catch { continue; }
    if (typeof p !== "string" || !path.isAbsolute(p)) continue;
    for (const r of [root, real]) {
      const rel = r ? path.relative(r, p) : "";
      const parts = rel.split(path.sep);
      if (!rel || path.isAbsolute(rel) || parts[0] === ".." || parts.length < 2) continue;
      out.add(path.join(root, parts[0], parts[1]));
      break;
    }
  }
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** What audial-mcp names a run whose name has nothing it keeps (it keeps only letters and digits, so not "東京"). */
const NAMELESS = new Set(["job", "analysis", "music"]);

/** "2026-12-26_144436_Night_Drive_-_Artist_A_x_Artist_B" -> "Night Drive – Artist A x Artist B". One with no name of
 * its own ("job", or "x" for a mashup of two such songs) goes by its date and time: "Dec 26, 14:44". */
function runName(folder: string): string {
  const base = path.basename(folder);
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})\d{2}_(.*)$/.exec(base);
  const name = (m ? m[6] : base).replace(/_-_/g, " – ").replace(/_+/g, " ").trim();
  const nameless = !name || NAMELESS.has(name.toLowerCase()) || (toolOf(folder) === "mashup" && name.toLowerCase() === "x");
  if (!m || !nameless) return name || base;
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${Number(m[3])}, ${m[4]}:${m[5]}`;
}

/** A tool as Audial's site names it ("AI Stem Splitter", "Text to Vocal"), else as the chat's rows do. */
function toolName(tool: string): string {
  const n = AUDIAL_TOOL_PAGES[tool];
  return n ? n.charAt(0).toUpperCase() + n.slice(1) : toolLabel(tool);
}

/** "Mashup Maker results: Night Drive – Artist A x Artist B", "AI Stem Splitter results: Song A and 1 more", or for
 * runs of several tools "Audial results: Add Vocals, Mashup Maker". */
function resultsTitle(folders: string[]): string {
  const tools = [...new Set(folders.map(toolOf))];
  if (tools.length > 1) return stepTitle("Audial results", tools.map(toolName).join(", "));
  const first = runName(folders[0]);
  return stepTitle(`${toolName(tools[0])} results`, folders.length > 1 ? `${first} and ${folders.length - 1} more` : first);
}

/** Record these run folders as one action (null: none given). Throws if it can't. */
export function recordResults(store: UndoStore, folders: string[], meta: { source: UndoSource; turn?: string | null }): ActionRecord | null {
  const fresh = [...new Set(folders)].sort();
  if (!fresh.length) return null;
  const tools = new Set(fresh.map(toolOf));
  const id = store.newId();
  const rec: ActionRecord = {
    v: 1, id, at: Number(id.split("-")[1]), status: "done", source: meta.source, tool: tools.size === 1 ? [...tools][0] : "audial",
    title: resultsTitle(fresh), turn: meta.turn ?? null, call: null,
    files: fresh.map((p) => ({ path: p, before: { exists: false }, after: stateOf(p) })), live: [], irreversible: ["credits"],
  };
  store.write(rec);
  return rec;
}

/** Record the run folders there now that weren't in `before` as one action (null: none). Throws if it can't. */
export function recordNewResults(store: UndoStore, before: Set<string>, meta: { root: string; source: UndoSource; turn?: string | null }): ActionRecord | null {
  return recordResults(store, [...listResultFolders(meta.root)].filter((p) => !before.has(p)), meta);
}

type ResultMeta = { source: UndoSource; turn: string | null };

/** One set's results folder: list it (null when it couldn't, logged), and record run folders as one action (false when
 * it couldn't, logged). */
export interface ResultRecorder {
  root(): string;
  list(): Set<string> | null;
  record(folders: string[], meta: ResultMeta): boolean;
}

/** One set's Audial results. A run folder is recorded once, so one Redo put back during a later call isn't new. */
export class AudialRuns implements ResultRecorder {
  private recorded = new Set<string>();

  constructor(private readonly o: { root: () => string; store: UndoStore; log?: (line: string) => void; changed?: () => void }) {}

  root(): string { return this.o.root(); }

  list(): Set<string> | null {
    try {
      return listResultFolders(this.o.root());
    } catch (e) {
      this.fail("list", e);
      return null;
    }
  }

  record(folders: string[], meta: ResultMeta): boolean {
    try {
      const rec = recordResults(this.o.store, folders.filter((f) => !this.recorded.has(f)), meta);
      if (!rec) return true;
      for (const f of rec.files) this.recorded.add(f.path);
      this.o.changed?.();
      return true;
    } catch (e) {
      this.fail("record", e);
      return false;
    }
  }

  private fail(what: string, e: unknown): void {
    this.o.log?.(`couldn't ${what} Audial's results: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * The chat view's Audial calls, in one chat. What is in the results folder at a turn's start, and after each record,
 * is no call's (`known`), except folders of a tool a call still open is for: that call may have made them. A call that
 * ends records the new folder its result names, under its own tool. One whose result names none (it failed, say)
 * takes the new folders of its tool, unless another open call for that tool could own them. Each method returns false
 * when something couldn't be listed or recorded.
 */
export class AudialCalls {
  private known: Set<string> | null = null;
  /** The calls under way, by id: the Audial tool each is for. */
  private open = new Map<string, string>();
  /** The calls ended this turn (a late event for one doesn't start it again). */
  private ended = new Set<string>();

  constructor(private readonly runs: ResultRecorder) {}

  /** A turn starts (or the chat does). */
  begin(): boolean {
    this.ended.clear();
    return this.refresh();
  }

  /** An event for one of Audial's calls: the first starts it; one with an end status ends it, with its result. */
  event(id: string, tool: string, ended: boolean, output: string | undefined, meta: ResultMeta): boolean {
    if (this.ended.has(id)) return true;
    let ok = true;
    if (!this.open.has(id)) {
      this.open.set(id, tool);
      if (!this.known) ok = this.refresh(); // nothing listed yet: what is there now is no call's
    }
    return ended ? this.end(id, output, meta) && ok : ok;
  }

  /** A turn ends: the calls still open (a stopped reply) record what they have made so far. */
  finish(meta: ResultMeta): boolean {
    let ok = true;
    for (const id of [...this.open.keys()]) ok = this.end(id, undefined, meta) && ok;
    return ok;
  }

  private end(id: string, output: string | undefined, meta: ResultMeta): boolean {
    const tool = this.open.get(id)!;
    this.open.delete(id);
    this.ended.add(id);
    const known = this.known;
    if (!known) return this.refresh() && false; // nothing to tell this call's folder from
    const named = namedRunFolders(output ?? "", this.runs.root());
    let mine: string[] = [];
    if (named.size) {
      mine = [...named].filter((f) => toolOf(f) === tool && !known.has(f) && fs.existsSync(f));
    } else if (![...this.open.values()].includes(tool)) {
      const now = this.runs.list();
      if (!now) return false;
      mine = [...now].filter((f) => toolOf(f) === tool && !known.has(f));
    }
    const ok = mine.length ? this.runs.record(mine, meta) : true;
    for (const f of mine) known.add(f);
    return this.refresh() && ok;
  }

  /** Take what is in the results folder now as no call's, but for the tools of calls still open. */
  private refresh(): boolean {
    const now = this.runs.list();
    if (!now) return false;
    const busy = new Set(this.open.values());
    const known = this.known;
    if (!known) { this.known = now; return true; }
    for (const f of now) if (!busy.has(toolOf(f))) known.add(f);
    return true;
  }
}

/** The terminal view's steps, with what the turn's Audial runs download recorded beside them: listed as the turn begins,
 * recorded (one action) as it ends, or as the next begins when it never ended. `failed` tells the user, once a turn;
 * the steps' own result is what each call returns. */
export function withResults(steps: WorkSteps, runs: ResultRecorder, failed: (text: string) => void): WorkSteps {
  let open: { before: Set<string>; meta: StepMeta } | null = null;
  let said = false;
  const fail = () => { if (!said) failed(RESULTS_NOT_RECORDED); said = true; };
  const close = (meta?: StepMeta) => {
    const o = open;
    open = null;
    const m = meta ?? o?.meta;
    if (!o || !m) return;
    const now = runs.list();
    if (!now || !runs.record([...now].filter((f) => !o.before.has(f)), { source: m.source, turn: m.turn ?? null })) fail();
  };
  return {
    begin(meta) {
      const ok = steps.begin(meta);
      close();
      said = false;
      const before = runs.list();
      if (before) open = { before, meta };
      else fail();
      return ok;
    },
    settle: (meta) => steps.settle(meta),
    end(meta) {
      const ok = steps.end(meta);
      close(meta);
      return ok;
    },
  };
}
