// How the app starts the two MCP servers: audial-live (Live control, bundled as a wheel) and audial-mcp (Audial's
// tools, pinned on PyPI), both through a bundled uv, so users need no Python of their own.
import fs from "node:fs";
import path from "node:path";
import { CLIENT_ID } from "../../shared/brand";
import type { McpServerSpec, ToolManifest } from "../../shared/types";
import { run } from "../agents/run";
import { which } from "../agents/which";
import { resourcesDir } from "../paths";
import { withCommonBins } from "../shellenv";

export const AUDIAL_MCP_VERSION = "0.13.0";
export const PYTHON = "3.12";
/** uv resolves every Python dependency as PyPI was on this date, so a package published later can't change what
 * an installed app runs. Move it forward on purpose, with a release (and run the live tests). */
export const PY_DEPS_AS_OF = "2026-12-17T00:00:00Z";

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
  return path.join(dir, wheels.at(-1) ?? "audial_live-0.1.11-py3-none-any.whl");
}

export function hookScript(): string {
  return path.join(resourcesDir(), "hooks", "audial-hook");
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

export function mcpServers(appSocket: string, appVersion: string, offline: OfflineFlags = ONLINE, uvEnv: Record<string, string> = {}): { live: McpServerSpec; audial: McpServerSpec } {
  const uv = uvPath();
  return {
    live: {
      command: uv,
      args: uvRun(offline.live, "--from", wheelPath(), "audial-live", "serve"),
      env: { AUDIAL_APP_SOCKET: appSocket, ...uvEnv },
    },
    audial: {
      command: uv,
      args: uvRun(offline.audial, `audial-mcp==${AUDIAL_MCP_VERSION}`),
      env: { AUDIAL_CLIENT: `${CLIENT_ID}/${appVersion}`, ...uvEnv },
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
