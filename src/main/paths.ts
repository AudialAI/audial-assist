// Where everything lives, on macOS and Windows. AUDIAL_TEST_HOME moves all of it under one folder (tests never touch
// the real home).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_NAME, CLIENT_ID, LEGACY } from "../shared/brand";

export interface Paths {
  home: string;
  root: string;
  sessions: string;
  appData: string;
  settingsFile: string;
  hubSocket: string;
  audialCredentials: string;
  /** ~/.audial: the Audial sign-in and Live's session token. */
  audialHome: string;
  liveSession: string;
  openAppFlag: string;
  presetsDir: string;
  /** Per-set agent config the app generates (outside the set's folder, which a sandboxed agent may write to). */
  agentConfig: string;
  /** The app's own Codex home (CODEX_HOME), never the user's (agents/codex.ts). */
  codexHome: string;
  logs: string;
}

const homeDir = () => process.env.AUDIAL_TEST_HOME || os.homedir();
const pathFor = (platform: NodeJS.Platform) => (platform === "win32" ? path.win32 : path.posix);

/** The app's own folder: ~/Library/Application Support/<app> on macOS, %APPDATA%\<app> on Windows (under a test home,
 * <home>\AppData\Roaming). Electron's userData is the same folder. */
function appDataDir(home: string, platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env,
  testHome = process.env.AUDIAL_TEST_HOME): string {
  if (platform !== "win32") return path.posix.join(home, "Library", "Application Support", APP_NAME);
  const roaming = (!testHome && env.APPDATA) || path.win32.join(home, "AppData", "Roaming");
  return path.win32.join(roaming, APP_NAME);
}
const rootRecord = (home: string) => path.join(appDataDir(home), "sessions-root.json");

/** Where the sets' folders go. Claude Code keys its saved chats by the folder it runs in (~/.claude/projects/<path>),
 * and the app never writes there, so a set's folder can't move without its chat no longer resuming: an install from
 * before the rename keeps its folder (named LEGACY.name) when that is the only one; a fresh one gets APP_NAME's. The
 * choice is recorded at the first start (recordSessionsRoot) and read back, so a folder appearing later moves nothing. */
function decideRoot(home: string): string {
  const fresh = path.join(home, "Music", APP_NAME);
  const earlier = path.join(home, "Music", LEGACY.name);
  return !fs.existsSync(fresh) && fs.existsSync(earlier) ? earlier : fresh;
}

function recordedRoot(home: string): string | null {
  try {
    const r = JSON.parse(fs.readFileSync(rootRecord(home), "utf8"))?.root;
    return typeof r === "string" && path.isAbsolute(r) ? r : null;
  } catch {
    return null;
  }
}

function sessionsRoot(home: string): string {
  return process.env.AUDIAL_ROOT || recordedRoot(home) || decideRoot(home);
}

/** At start (main.ts, before anything opens a set): records where the sets' folders go, once. Returns it. */
export function recordSessionsRoot(): string {
  const home = homeDir();
  const known = recordedRoot(home);
  if (known) return known;
  const root = decideRoot(home);
  const file = rootRecord(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify({ root }));
  fs.renameSync(file + ".tmp", file);
  return root;
}

/** macOS limits a Unix socket's path to 103 bytes (sun_path is 104, with its NUL). */
const SOCKET_MAX = 103;
const hash16 = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
/** The hub's pipe name on Windows: new for each run of the app, so no other program can take the name first. */
const RUN_NONCE = crypto.randomBytes(8).toString("hex");

/**
 * The hub's address (AUDIAL_APP_SOCKET for the hooks and the Live tools). macOS: a Unix socket in the per-user temp
 * folder (or under a test home), in /tmp named for the user when that path would be too long. Windows: a named pipe,
 * its name random for each run (a test home gets one derived from its path, so a test can reach it).
 */
export function hubAddress(o: { platform: NodeJS.Platform; tmp: string; testHome?: string; uid?: number; nonce?: string }): string {
  if (o.platform === "win32") {
    return `\\\\.\\pipe\\${CLIENT_ID}-${o.testHome ? `test-${hash16(o.testHome)}` : (o.nonce ?? RUN_NONCE)}`;
  }
  const want = o.testHome ? path.posix.join(o.testHome, "hub.sock") : path.posix.join(o.tmp, `${CLIENT_ID}.sock`);
  if (Buffer.byteLength(want) <= SOCKET_MAX) return want;
  return o.testHome ? `/tmp/${CLIENT_ID}-test-${hash16(o.testHome)}.sock` : `/tmp/${CLIENT_ID}-${o.uid ?? process.getuid?.() ?? 0}.sock`;
}

/** The newest `Live x.y.z` preferences folder for Live 12 or later (12.4.16 sorts after 12.4.7). */
function newestPrefs(root: string, P: typeof path.posix): string | null {
  const key = (n: string) => /^Live (\d+(?:\.\d+)*)/.exec(n)?.[1].split(".").map(Number) ?? null;
  const later = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
    return false;
  };
  let best: { dir: string; key: number[] } | null = null;
  let names: string[] = [];
  try { names = fs.readdirSync(root); } catch { return null; }
  for (const n of names) {
    const k = key(n);
    if (k && k[0] >= 12 && (!best || later(k, best.key))) best = { dir: P.join(root, n), key: k };
  }
  return best?.dir ?? null;
}

/**
 * Live's User Library: where Live's own Library.cfg (in the newest Live 12+ preferences) says it is, else the default
 * (~/Music/Ableton/User Library on macOS, Documents\Ableton\User Library on Windows). The same rules as audial-live's
 * installer, which puts the control surface there.
 */
export function userLibrary(home: string, platform: NodeJS.Platform, env: Record<string, string | undefined>, testHome?: string): string {
  const P = pathFor(platform);
  const win = platform === "win32";
  const prefsRoot = win ? P.join((!testHome && env.APPDATA) || P.join(home, "AppData", "Roaming"), "Ableton")
    : P.join(home, "Library", "Preferences", "Ableton");
  const prefs = newestPrefs(prefsRoot, P);
  if (prefs) {
    for (const cfg of [P.join(prefs, "Preferences", "Library.cfg"), P.join(prefs, "Library.cfg")]) {
      let text: string;
      try { text = fs.readFileSync(cfg, "latin1"); } catch { continue; }
      const block = /<UserLibrary>([\s\S]*?)<\/UserLibrary>/.exec(text)?.[1];
      const loc = block && /<ProjectLocation\s+Value="([^"]*)"/.exec(block)?.[1];
      const name = block && /<ProjectName\s+Value="([^"]*)"/.exec(block)?.[1];
      if (loc) return P.join(loc, name || "User Library");
    }
  }
  return win ? P.join(home, "Documents", "Ableton", "User Library") : P.join(home, "Music", "Ableton", "User Library");
}

/** Every path, for one platform and home (paths() is this for the running app). */
export function layout(o: { home: string; platform: NodeJS.Platform; env: Record<string, string | undefined>; tmp: string; root: string; testHome?: string }): Paths {
  const P = pathFor(o.platform);
  const appData = appDataDir(o.home, o.platform, o.env, o.testHome);
  return {
    home: o.home,
    root: o.root,
    sessions: P.join(o.root, "Sessions"),
    appData,
    settingsFile: P.join(appData, "settings.json"),
    hubSocket: hubAddress({ platform: o.platform, tmp: o.tmp, testHome: o.testHome }),
    audialCredentials: P.join(o.home, ".audial", "credentials.json"),
    audialHome: P.join(o.home, ".audial"),
    liveSession: P.join(o.home, ".audial", "live", "session.json"),
    openAppFlag: P.join(o.home, ".audial", "live", "open-app.json"),
    presetsDir: P.join(userLibrary(o.home, o.platform, o.env, o.testHome), "Presets"),
    agentConfig: P.join(appData, "agents"),
    codexHome: P.join(appData, "codex"),
    logs: o.platform === "win32" ? P.join(appData, "logs") : P.join(o.home, "Library", "Logs", APP_NAME),
  };
}

/** Where a set's undo history lives: actions/<id>.json and copies/<id>/<n> (passed to the tool server as AUDIAL_UNDO_DIR). */
export function undoDir(setId: string): string {
  return path.join(paths().agentConfig, setId, "undo");
}

export function paths(): Paths {
  const home = homeDir();
  return layout({ home, platform: process.platform, env: process.env, tmp: os.tmpdir(), root: sessionsRoot(home), testHome: process.env.AUDIAL_TEST_HOME });
}

/** The app's own folders as an install from before the rename left them (read once, to carry its data across), and
 * its hub socket, which answers while that app runs. None on Windows: that app only ever shipped for macOS. */
export function legacyLayout(o: { home: string; platform: NodeJS.Platform; tmp: string; testHome?: string }): { appData: string; logs: string; hubSocket: string } | null {
  if (o.platform === "win32") return null;
  const P = path.posix;
  return { appData: P.join(o.home, "Library", "Application Support", LEGACY.name), logs: P.join(o.home, "Library", "Logs", LEGACY.name),
    hubSocket: o.testHome ? P.join(o.testHome, "legacy-hub.sock") : P.join(o.tmp, `${LEGACY.marker}.sock`) };
}

export function legacyPaths(): { appData: string; logs: string; hubSocket: string } | null {
  return legacyLayout({ home: homeDir(), platform: process.platform, tmp: os.tmpdir(), testHome: process.env.AUDIAL_TEST_HOME });
}

/** The installed app's own folder: the .app bundle on macOS, the install folder on Windows. Null when it runs from the
 * repo. */
export function installDir(o: { resourcesPath?: string; dirname: string; execPath: string; platform: NodeJS.Platform } = {
  resourcesPath: (process as { resourcesPath?: string }).resourcesPath, dirname: __dirname, execPath: process.execPath, platform: process.platform,
}): string | null {
  if (!o.resourcesPath || !o.dirname.includes(".asar")) return null;
  const P = pathFor(o.platform);
  return o.platform === "darwin" ? P.resolve(o.resourcesPath, "..", "..") : P.dirname(o.execPath);
}

/** The app's bundled files: Contents/Resources in the packaged app, ./resources in the repo. */
export function resourcesDir(): string {
  if (process.env.AUDIAL_RESOURCES) return process.env.AUDIAL_RESOURCES;
  const rp = (process as { resourcesPath?: string }).resourcesPath;
  if (rp && __dirname.includes(".asar")) return rp;
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, "resources");
    if (fs.existsSync(path.join(candidate, "hooks"))) return candidate;
    dir = path.dirname(dir);
  }
  return path.resolve(__dirname, "..", "resources");
}
