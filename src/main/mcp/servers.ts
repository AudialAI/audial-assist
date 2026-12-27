// How the app starts the two MCP servers: audial-live (Live control, bundled as a wheel) and audial-mcp (Audial's
// tools, pinned on PyPI), both through a bundled uv, so users need no Python of their own.
import fs from "node:fs";
import path from "node:path";
import { CLIENT_ID } from "../../shared/brand";
import type { McpServerSpec, ToolManifest } from "../../shared/types";
import { run } from "../agents/run";
import { which } from "../agents/which";
import { type Paths, installDir, paths, resourcesDir } from "../paths";
import { withCommonBins } from "../shellenv";

export const AUDIAL_MCP_VERSION = "0.15.0";
export const PYTHON = "3.12";
/** uv resolves every Python dependency as PyPI was on this date, so a package published later can't change what
 * an installed app runs. Move it forward on purpose, with a release (and run the live tests). */
export const PY_DEPS_AS_OF = "2026-12-26T17:50:00Z";

/** `uv tool run` for the app's servers. Online, uv checks PyPI whenever its copy of the index is over ~10 minutes old,
 * even with every package cached, and without internet that check hangs (~30 s on a stalled DNS). Offline it reads
 * only its cache: the app runs a server that way once its packages are known to be cached. */
export const uvRun = (offline: boolean, ...rest: string[]) =>
  ["tool", "run", ...(offline ? ["--offline"] : []), "--python", PYTHON, "--exclude-newer", PY_DEPS_AS_OF, ...rest];

/** Which of the two servers can start offline (everything it needs is in uv's cache). */
export interface OfflineFlags { live: boolean; audial: boolean }
const ONLINE: OfflineFlags = { live: false, audial: false };

/** The bundled uv: Resources/bin/uv in the app (bin\\uv.exe on Windows); in the repo resources/bin/<arch>/uv on macOS,
 * resources/bin/win-<arch>/uv.exe on Windows. */
export function uvPath(): string {
  if (process.env.AUDIAL_UV) return process.env.AUDIAL_UV;
  const res = resourcesDir();
  const win = process.platform === "win32";
  const exe = win ? "uv.exe" : "uv";
  for (const p of [path.join(res, "bin", exe), path.join(res, "bin", win ? `win-${process.arch}` : process.arch, exe)]) {
    if (fs.existsSync(p)) return p;
  }
  const env = withCommonBins({ PATH: process.env.PATH || "", HOME: process.env.HOME || "" });
  return which("uv", env) || "uv";
}

export function wheelPath(): string {
  const dir = path.join(resourcesDir(), "python");
  const wheels = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^audial_live-.*\.whl$/.test(f)).sort() : [];
  return path.join(dir, wheels.at(-1) ?? "audial_live-0.1.12-py3-none-any.whl");
}

export function hookScript(): string {
  return path.join(resourcesDir(), "hooks", "audial-hook");
}

/** The fence's gate for Claude Code's file edits, as the start of a command: Claude Code adds `claude pre-edit`. macOS:
 * the sh gate (hooks/audial-gate). Windows has no sh or curl: the Python hook in its gate mode (--gate), which fails
 * closed the same way, run like hookCommand. */
export function gateCommand(platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "win32") return [path.join(resourcesDir(), "hooks", "audial-gate")];
  return [...hookCommand(platform), "--gate"];
}

/** The hook as the start of a command (the agent adds `<agent> <event> [json]`). macOS: the sh script. Windows has no sh
 * or curl: the same hook in Python (hooks/audial_hook.py), run by the bundled uv with the Python the tool servers use,
 * offline (it needs no packages). */
export function hookCommand(platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "win32") return [hookScript()];
  return [uvPath(), "run", "--no-project", "--offline", "--quiet", "--python", PYTHON, path.join(resourcesDir(), "hooks", "audial_hook.py")];
}

/** The variables that tell uv where its cache, Pythons and settings are. Each server gets the ones the cache check ran
 * with: Codex starts tool servers with a cleared environment, where uv would otherwise look in its default folders. */
export function uvSettings(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => /^UV_/.test(k) || /^XDG_(CACHE|DATA|CONFIG)_HOME$/.test(k)));
}

/**
 * What the Live tool server's files tool won't touch (AUDIAL_PROTECT; it also knows most of these itself). A write in
 * any of them could take an undo away, loosen the fence, or run code outside it:
 * - the app's data (the undo history, the Codex home, the agents' configs), its logs, and ~/.audial (the Audial
 *   sign-in, Live's session token);
 * - the app itself: its resources (the gate and hook scripts, the OpenCode plugin, the bundled uv and wheel) and,
 *   installed, its install folder;
 * - uv's cache, data and config, where `uv tool run` keeps the tool servers' code and the Python they run on;
 * - the assistants' own settings (Claude Code, Codex, OpenCode, Claude Desktop) and what runs at login;
 * - Live's control surfaces (<User Library>/Remote Scripts, where Live's Library.cfg says and the default one), which
 *   load with Live, and the shell's startup files (zsh's in ZDOTDIR too), which run in every terminal.
 * Only absolute paths: the tool refuses a list with any other.
 */
export function protectedPaths(o: { paths: Paths; platform: NodeJS.Platform; env: Record<string, string | undefined>;
  resources: string; install: string | null }): string[] {
  const P = o.platform === "win32" ? path.win32 : path.posix;
  const { home } = o.paths;
  const e = o.env;
  const config = [e.XDG_CONFIG_HOME, P.join(home, ".config")].filter((x): x is string => !!x);
  const roaming = e.APPDATA || P.join(home, "AppData", "Roaming");
  const uv = [e.UV_CACHE_DIR, e.UV_PYTHON_INSTALL_DIR, e.UV_TOOL_DIR,
    ...([["XDG_CACHE_HOME", [".cache"]], ["XDG_DATA_HOME", [".local", "share"]], ["XDG_CONFIG_HOME", [".config"]]] as const)
      .flatMap(([v, d]) => [e[v] ? P.join(e[v]!, "uv") : undefined, P.join(home, ...d, "uv")]),
    ...(o.platform === "win32" ? [P.join(e.LOCALAPPDATA || P.join(home, "AppData", "Local"), "uv"), P.join(roaming, "uv")] : [])];
  const login = o.platform === "darwin" ? [P.join(home, "Library", "LaunchAgents")]
    : o.platform === "win32" ? [P.join(roaming, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")]
    : config.map((c) => P.join(c, "autostart"));
  const desktop = o.platform === "darwin" ? [P.join(home, "Library", "Application Support", "Claude")]
    : o.platform === "win32" ? [P.join(roaming, "Claude")] : [];
  const defaultLibrary = o.platform === "win32" ? P.join(home, "Documents", "Ableton", "User Library") : P.join(home, "Music", "Ableton", "User Library");
  const scripts = [P.dirname(o.paths.presetsDir), defaultLibrary].map((ul) => P.join(ul, "Remote Scripts"));
  const zsh = [".zshrc", ".zprofile", ".zshenv", ".zlogin"];
  const shell = [...[...zsh, ".bash_profile", ".bashrc", ".profile"].map((f) => P.join(home, f)),
    ...(e.ZDOTDIR && P.isAbsolute(e.ZDOTDIR) ? zsh.map((f) => P.join(e.ZDOTDIR!, f)) : [])];
  const all = [o.paths.appData, o.paths.logs, o.paths.audialHome, o.resources, o.install, ...uv,
    P.join(home, ".claude"), P.join(home, ".claude.json"), P.join(home, ".codex"), P.join(home, ".opencode"),
    ...config.map((c) => P.join(c, "opencode")), ...desktop, ...login, ...scripts, ...shell];
  return [...new Set(all.filter((x): x is string => !!x && P.isAbsolute(x)))];
}

const protectedNow = (uvEnv: Record<string, string>) => JSON.stringify(protectedPaths({ paths: paths(), platform: process.platform,
  env: { ...process.env, ...uvEnv }, resources: resourcesDir(), install: installDir() }));

/** `undoDir`: the set's undo history (paths.ts undoDir), where the Live tool server keeps a copy of each file before it
 * changes it. `resultsDir`: where the Audial server downloads (undo/results.ts resultsRoot), so it is where Assist
 * records new runs from, whatever environment the assistant gives its servers. `workDir`: the set's work folder, where
 * the Live tool server copies the samples of a project brought into a set never saved (its own folder otherwise). */
export function mcpServers(appSocket: string, appVersion: string, offline: OfflineFlags = ONLINE, uvEnv: Record<string, string> = {},
  undoDir?: string, resultsDir?: string, workDir?: string): { live: McpServerSpec; audial: McpServerSpec } {
  const uv = uvPath();
  return {
    live: {
      command: uv,
      args: uvRun(offline.live, "--from", wheelPath(), "audial-live", "serve"),
      env: { AUDIAL_APP_SOCKET: appSocket, ...(undoDir ? { AUDIAL_UNDO_DIR: undoDir, AUDIAL_PROTECT: protectedNow(uvEnv) } : {}),
        ...(workDir ? { AUDIAL_WORK_DIR: workDir } : {}), ...uvEnv },
    },
    audial: {
      command: uv,
      args: uvRun(offline.audial, `audial-mcp==${AUDIAL_MCP_VERSION}`),
      env: { AUDIAL_CLIENT: `${CLIENT_ID}/${appVersion}`, ...(resultsDir ? { AUDIAL_RESULTS_DIR: resultsDir } : {}), ...uvEnv },
    },
  };
}

// Each check imports the server's package in its own environment, offline: ~0.1 s when cached, an instant refusal when not.
const probe = (env: Record<string, string>, from: string, module: string) =>
  run(uvPath(), uvRun(true, "--from", from, "python", "-c", `import ${module}`), env, 20_000).then((r) => r.code === 0);

/** Asks uv, without the network, whether each server's packages are all cached. */
export async function toolsCached(env: Record<string, string>): Promise<OfflineFlags> {
  const [live, audial] = await Promise.all([
    probe(env, wheelPath(), "audial_live"),
    probe(env, `audial-mcp==${AUDIAL_MCP_VERSION}`, "audial_mcp"),
  ]);
  return { live, audial };
}

/** toolsCached, remembered for the app's run: a server found cached stays so (uv keeps what it fetched); one that wasn't
 * is asked about again next time (a first online start fetches it). Callers asking at once share one check. */
export class OfflineTools {
  private known: OfflineFlags = { ...ONLINE };
  /** Servers that failed after an offline start: online for the rest of the run (they may need the network). */
  private distrusted = new Set<keyof OfflineFlags>();
  private pending: Promise<OfflineFlags> | null = null;
  constructor(private readonly ask: (env: Record<string, string>) => Promise<OfflineFlags> = toolsCached) {}

  /** Both servers are known to start offline, or distrusted: check() answers from memory. */
  get settled(): boolean {
    return (this.known.live || this.distrusted.has("live")) && (this.known.audial || this.distrusted.has("audial"));
  }

  /** Servers by their names in the assistant's config ("audial-live", "audial"). */
  distrust(names: string[]): void {
    for (const n of names) this.distrusted.add(n === "audial-live" ? "live" : "audial");
  }

  check(env: Record<string, string>): Promise<OfflineFlags> {
    const answer = () => ({ live: this.known.live && !this.distrusted.has("live"), audial: this.known.audial && !this.distrusted.has("audial") });
    if (this.settled) return Promise.resolve(answer());
    this.pending ??= this.ask(env).catch(() => ONLINE).then((r) => {
      this.known = { live: this.known.live || r.live, audial: this.known.audial || r.audial };
      this.pending = null;
      return answer();
    });
    return this.pending.then(answer);
  }
}

export function loadManifest(): ToolManifest {
  return JSON.parse(fs.readFileSync(path.join(resourcesDir(), "tools.json"), "utf8"));
}

/** Let uv fetch Python and both servers' packages ahead of the first agent start (it needs the network once). */
export async function warmUp(env: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
  const uv = uvPath();
  const jobs = [
    run(uv, uvRun(false, "--from", wheelPath(), "python", "-c", "import audial_live"), env, 300_000),
    run(uv, uvRun(false, "--from", `audial-mcp==${AUDIAL_MCP_VERSION}`, "python", "-c", "import audial_mcp"), env, 300_000),
  ];
  const results = await Promise.all(jobs);
  const bad = results.find((r) => r.code !== 0);
  return bad ? { ok: false, error: (bad.stderr || bad.error || "uv failed").trim().split("\n").slice(-3).join("\n") } : { ok: true };
}
