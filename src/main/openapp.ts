// "Open Audial Assist when Live starts": a flag file Live's Audial control surface reads when Live starts
// (~/.audial/live/open-app.json). macOS: it opens the app by its bundle id (`open -g -b <id>`); Windows: it starts the
// app's .exe (`win_exe`).
import fs from "node:fs";
import path from "node:path";
import { BUNDLE_ID } from "../shared/brand";

/** What the flag names: this platform, and (Windows) the app's own .exe. */
export interface AppTarget { platform: NodeJS.Platform; exe: string }
const here = (): AppTarget => ({ platform: process.platform, exe: process.execPath });

const flagBody = (t: AppTarget): Record<string, string> => (t.platform === "win32" ? { win_exe: t.exe } : { mac_bundle_id: BUNDLE_ID });

/** On: Live opens this app when it starts. Off: the flag is removed. */
export function writeOpenAppFlag(file: string, on: boolean, target: AppTarget = here()): void {
  if (on) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(flagBody(target)));
  } else {
    try { fs.unlinkSync(file); } catch { /* off already */ }
  }
}

/** At start: when the setting is on, the flag names this app. A flag an install from before the rename wrote names
 * the old app id, so Live would keep opening the old app (or nothing, once it's gone); on Windows the app's .exe may
 * have moved. True if it was written. */
export function refreshOpenAppFlag(file: string, s: { onboarded: boolean; openWithLive: boolean }, target: AppTarget = here()): boolean {
  if (!s.onboarded || !s.openWithLive) return false;
  let cur: unknown = null;
  try { cur = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* missing or unreadable: written again */ }
  const want = flagBody(target);
  if (cur && typeof cur === "object" && Object.entries(want).every(([k, v]) => (cur as Record<string, unknown>)[k] === v)) return false;
  try { writeOpenAppFlag(file, true, target); return true; } catch { return false; }
}
