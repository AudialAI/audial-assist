// Help → Report a problem in the running app: gathers what the report holds (report.ts), saves it (save.ts), shows it
// in Finder or File Explorer and opens an email draft to Audial. The app makes no network call for it, whatever the
// usage-data choice: the producer sends the file themselves, or doesn't.
import { app, shell } from "electron";
import os from "node:os";
import path from "node:path";
import type { AgentId, LiveState, ProblemReport } from "../../shared/types";
import { readCredentials } from "../audial/credentials";
import { paths } from "../paths";
import { lastError, scrubContext, telemetry } from "../telemetry";
import { buildReport, readLogTail, type ReportScrub } from "./report";
import { mailtoUrl, reportFolders, saveReport } from "./save";

export interface ReportDeps {
  appVersion: string;
  agent: AgentId | null;
  /** The chosen AI's CLI version, if the app already asked it. */
  cliVersion: string | null;
  live: { state: LiveState; seen: { liveVersion: string | null; surfaceVersion: string | null } };
  /** The bundled audial-live's version. */
  bundled: string | null;
  /** Opens the email draft (the app's own opener: a test logs the address instead). */
  open(url: string): Promise<void>;
}

/** Where the app is installed: the .app on macOS, the folder holding its .exe on Windows. */
function installDir(): string {
  const exe = process.execPath;
  return (process.platform === "darwin" ? exe.match(/^(.*?\.app)(?=\/Contents\/)/)?.[1] : null) ?? path.dirname(exe);
}

function system(): { os: string; version: string; arch: string } {
  const getVersion = (process as { getSystemVersion?: () => string }).getSystemVersion;
  const name = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : process.platform;
  return { os: name, version: typeof getVersion === "function" ? getVersion() : os.release(), arch: process.arch };
}

/** What to take out: the app's own folders are kept; the home, the account, its keys, the computer's name and the
 * names Live shows now go. */
function scrubFor(live: LiveState, install: string): ReportScrub {
  const sc = scrubContext();
  let account: os.UserInfo<string> | null = null;
  try { account = os.userInfo(); } catch { /* no account details */ }
  const homes = [...new Set([os.homedir(), paths().home, account?.homedir ?? ""].filter(Boolean))];
  const c = readCredentials();
  const host = os.hostname();
  return {
    appRoots: [install, ...sc.appRoots],
    homes,
    users: [...new Set([sc.user, ...homes.map((h) => path.basename(h))].filter(Boolean))],
    secrets: [c?.api_key, c?.user_id, c?.email, host === "localhost" ? "" : host].filter((x): x is string => !!x),
    names: [live.name, live.selected_track?.name, live.detail_clip?.name, live.detail_clip?.track_name,
      live.file_path ? path.basename(live.file_path).replace(/\.als$/i, "") : ""].filter((x): x is string => !!x),
  };
}

export async function reportProblem(d: ReportDeps): Promise<ProblemReport> {
  const now = new Date();
  const install = installDir();
  const text = buildReport({
    savedAt: now, appVersion: d.appVersion, installedAt: install, system: system(),
    versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
    agent: d.agent, cliVersion: d.cliVersion,
    live: { connected: d.live.state.connected, version: d.live.seen.liveVersion, surface: d.live.seen.surfaceVersion, bundled: d.bundled },
    usage: telemetry().view(), lastError: lastError().get(), log: readLogTail(paths().logs),
  }, scrubFor(d.live.state, install));
  const folder = (name: "downloads" | "desktop") => { try { return app.getPath(name); } catch { return null; } };
  const saved = saveReport(text, reportFolders({ env: process.env, downloads: folder("downloads"), desktop: folder("desktop"), tmp: os.tmpdir() }), now);
  if (!saved) return null;
  shell.showItemInFolder(saved.file);
  // No mail app: the window gives the address to write to.
  await d.open(mailtoUrl({ version: d.appVersion, fileName: saved.name, platform: process.platform })).catch(() => {});
  return { name: saved.name, where: saved.where };
}
