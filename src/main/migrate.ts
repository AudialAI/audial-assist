// Carrying an earlier install's data across to Audial Assist. Before the rename the app's folders were named after its
// old name (LEGACY.name); see legacyPaths(). What comes across: settings.json, agents/ (each set's chat ids,
// transcripts and generated config), live-session and the log. It is copied, not moved, so the old app (or a return to
// it) finds everything as it was. The sets' own folders don't move at all (paths.ts says why).
//
// Only CARRY_MARKER says it's done: until it's written, every start merges again, file by file, never replacing a file
// Audial Assist already has (its own settings, a set it already opened). So a carry-over that failed, or was cut short,
// loses nothing: the next start finishes it, even after the first run wrote its own settings. Each file is copied to a
// temporary name and renamed into place, so none is ever half there.
//
// main.ts runs it only when the earlier app isn't running (two apps on one set would write one chat), and in a
// development run only with AUDIAL_MIGRATE=1 (a dev run uses the real home, and mustn't use up the carry-over).
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { legacyPaths, paths } from "./paths";

export const CARRY_MARKER = "carried-over.json";
/** In the order they're merged: settings.json last. */
const ITEMS = ["agents", "live-session", "settings.json"];
const LOGS = ["main.log", "main.1.log"];
const TMP = ".carry-tmp";

/** Not carried: the old app's OpenCode server pid (the start-up sweep would stop a server the old app may still run),
 * half-written files, and OpenCode's node_modules (tens of MB, full of links; OpenCode installs them again). */
const carried = (name: string) => name !== "opencode-serve.pid" && !name.endsWith(".tmp") && !name.endsWith(TMP) && name !== "node_modules";

export interface CarryResult {
  /** The items that had anything copied ("logs", "agents", "live-session", "settings.json"). */
  copied: string[];
  /** The first thing that couldn't be copied: nothing is marked done, and the next start (or Try again) goes on. */
  error?: string;
  /** Whether the marker was written (false: the data is in place, and the next start checks again). */
  recorded: boolean;
}

/** A development run (not the packaged app) carries nothing over, and leaves Live's open-app flag alone, unless
 * AUDIAL_MIGRATE=1. */
export function carryOverAllowed(packaged: boolean, env: Record<string, string | undefined>): boolean {
  return packaged || env.AUDIAL_MIGRATE === "1";
}

/** The earlier app is running while its hub socket answers (a socket file left by a crash refuses the connection). */
export function legacyAppRunning(sock: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(sock);
    const done = (running: boolean) => { clearTimeout(timer); c.destroy(); resolve(running); };
    const timer = setTimeout(() => done(false), timeoutMs);
    c.once("connect", () => done(true));
    c.once("error", () => done(false));
  });
}

const isFile = (f: string) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const exists = (f: string) => { try { fs.lstatSync(f); return true; } catch { return false; } };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Copies `from` into `to`, file by file, keeping anything `to` already has. Links are copied as they are (a relative
 * link stays relative). `copied` is called for each file placed; `fail` for each that couldn't be. */
function merge(from: string, to: string, copied: () => void, fail: (e: unknown) => void): void {
  if (!carried(path.basename(from))) return;
  let st: fs.Stats;
  try { st = fs.lstatSync(from); } catch (e) { fail(e); return; }
  if (st.isDirectory()) {
    let entries: string[];
    try {
      entries = fs.readdirSync(from);
      fs.mkdirSync(to, { recursive: true, mode: st.mode & 0o777 });
    } catch (e) { fail(e); return; }
    for (const name of entries) merge(path.join(from, name), path.join(to, name), copied, fail);
    return;
  }
  if (!st.isFile() && !st.isSymbolicLink()) return;
  const tmp = to + TMP;
  try { fs.rmSync(tmp, { force: true }); } catch { /* replaced below */ }
  if (exists(to)) return; // Audial Assist's own copy wins
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), tmp);
    else {
      fs.copyFileSync(from, tmp);
      fs.chmodSync(tmp, st.mode & 0o777);
    }
    fs.renameSync(tmp, to);
    copied();
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    fail(e);
  }
}

/** Merges the earlier install's data in, if there is any and the carry-over isn't marked done; null when there's
 * nothing to do. Never throws. */
export function carryOver(): CarryResult | null {
  const p = paths();
  const old = legacyPaths();
  if (!old) return null; // Windows: there was no earlier app
  const marker = path.join(p.appData, CARRY_MARKER);
  if (isFile(marker)) return null;
  if (!exists(path.join(old.appData, "settings.json")) && !exists(path.join(old.appData, "agents"))) return null;
  const copied: string[] = [];
  let error: string | undefined;
  const run = (from: string, to: string, item: string) =>
    merge(from, to, () => { if (!copied.includes(item)) copied.push(item); }, (e) => { error ??= message(e); });
  for (const f of LOGS) if (exists(path.join(old.logs, f))) run(path.join(old.logs, f), path.join(p.logs, f), "logs");
  for (const item of ITEMS) if (exists(path.join(old.appData, item))) run(path.join(old.appData, item), path.join(p.appData, item), item);
  if (error) return { copied, error, recorded: false };
  try {
    fs.mkdirSync(p.appData, { recursive: true });
    fs.writeFileSync(marker + ".tmp", JSON.stringify({ from: old.appData, at: new Date().toISOString(), copied }, null, 2));
    fs.renameSync(marker + ".tmp", marker);
    return { copied, recorded: true };
  } catch {
    try { fs.rmSync(marker + ".tmp", { force: true }); } catch { /* best effort */ }
    return { copied, recorded: false };
  }
}
