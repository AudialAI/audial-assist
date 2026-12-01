// An app started from the Finder gets a bare PATH, so agents installed by Homebrew, npm or the vendors' installers
// aren't found. Ask the user's login shell for its environment once, and fall back to the usual bin folders.
// Windows has no login shell, and an app gets the user's whole environment, but not what an installer added to the
// PATH after the app started: the PATH is read again from the registry, plus the usual install folders.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathKey } from "./agents/which";

const MARK = "__AFL_ENV__";
let cached: Promise<Record<string, string>> | null = null;

export function resetShellEnvCache(): void {
  cached = null;
}

function clean(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") out[k] = v;
  return out;
}

/** nvm's installed Node versions' bin folders, newest first. */
function nvmBins(home: string): string[] {
  const root = path.join(home, ".nvm", "versions", "node");
  let names: string[] = [];
  try { names = fs.readdirSync(root).filter((n) => /^v\d+(\.\d+)*$/.test(n)); } catch { return []; }
  const key = (n: string) => n.slice(1).split(".").map(Number);
  names.sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    return 0;
  });
  return names.map((n) => path.join(root, n, "bin"));
}

/** Windows: where the vendors' installers (Claude Code's in %USERPROFILE%\\.local\\bin), npm, Node, Scoop, Bun, Volta and
 * WinGet put commands. */
function windowsBins(env: Record<string, string>): string[] {
  const W = path.win32;
  const home = env.USERPROFILE || env.HOME || "";
  const roaming = env.APPDATA || (home && W.join(home, "AppData", "Roaming"));
  const local = env.LOCALAPPDATA || (home && W.join(home, "AppData", "Local"));
  const out: string[] = [];
  if (home) out.push(W.join(home, ".local", "bin"), W.join(home, "scoop", "shims"), W.join(home, ".bun", "bin"), W.join(home, ".opencode", "bin"));
  if (roaming) out.push(W.join(roaming, "npm"));
  if (local) out.push(W.join(local, "Volta", "bin"), W.join(local, "Microsoft", "WinGet", "Links"), W.join(local, "pnpm"));
  if (env.ProgramFiles) out.push(W.join(env.ProgramFiles, "nodejs"));
  return out;
}

/** The environment with the usual install folders added to its PATH (one PATH key, "PATH"). */
export function withCommonBins(env: Record<string, string>, platform: NodeJS.Platform = process.platform, more: string[] = []): Record<string, string> {
  const key = pathKey(env, platform);
  const out = { ...env };
  const value = out[key] || "";
  delete out[key];
  if (platform === "win32") {
    const parts = value.split(";").filter(Boolean);
    const has = (d: string) => parts.some((p) => p.toLowerCase() === d.toLowerCase());
    for (const d of [...more, ...windowsBins(env)]) if (!has(d)) parts.push(d);
    return { ...out, PATH: parts.join(";") };
  }
  const home = env.HOME || "";
  const h = (d: string) => path.join(home, d);
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"];
  if (path.isAbsolute(home)) {
    // Where the vendors' installers, npm/pnpm/yarn/bun globals and the Node version managers put commands.
    extra.push(h(".local/bin"), h(".npm-global/bin"), h(".opencode/bin"), h(".claude/local"), h(".bun/bin"),
      h(".volta/bin"), h(".asdf/shims"), h(".local/share/mise/shims"), h(".nodenv/shims"), h("Library/pnpm"),
      h(".local/share/pnpm"), h(".yarn/bin"), h(".config/yarn/global/node_modules/.bin"), ...nvmBins(home),
      h(".local/share/fnm/aliases/default/bin"), h("Library/Application Support/fnm/aliases/default/bin"), h("n/bin"));
  }
  const parts = value.split(":").filter(Boolean);
  for (const d of extra) if (!parts.includes(d)) parts.push(d);
  return { ...out, PATH: parts.join(":") };
}

/** The folders in a `reg query … /v Path` answer, with %VARS% filled in from `env` (empty when there is none). */
export function regPathValue(output: string, env: Record<string, string>): string[] {
  const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(output);
  if (!m) return [];
  const lower = Object.fromEntries(Object.entries(env).map(([k, v]) => [k.toLowerCase(), v]));
  return m[1].trim().split(";").filter(Boolean).map((d) => d.replace(/%([^%]+)%/g, (all, name: string) => lower[name.toLowerCase()] ?? all));
}

const REG_KEYS = ["HKCU\\Environment", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"];

/** Windows: the PATH as the registry has it now (the user's, then the machine's). */
function registryPath(env: Record<string, string>, timeoutMs: number): Promise<string[]> {
  const reg = path.win32.join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "reg.exe");
  return Promise.all(REG_KEYS.map((k) => new Promise<string[]>((resolve) => {
    try {
      execFile(reg, ["query", k, "/v", "Path"], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => resolve(err ? [] : regPathValue(String(stdout), env)));
    } catch { resolve([]); }
  }))).then((lists) => lists.flat());
}

function readShell(shell: string, base: Record<string, string>, timeoutMs: number): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v: Record<string, string> | null) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(shell, ["-ilc", `printf '${MARK}'; env -0`], { env: base, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return finish(null);
    }
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(null); }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.on("error", () => { clearTimeout(timer); finish(null); });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      const i = out.indexOf(MARK);
      if (code !== 0 || i < 0) return finish(null);
      const env: Record<string, string> = {};
      for (const line of out.slice(i + MARK.length).split("\0")) {
        const eq = line.indexOf("=");
        if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1);
      }
      finish(env.PATH ? env : null);
    });
  });
}

export function loginShellEnv(opts: { shell?: string; baseEnv?: NodeJS.ProcessEnv; timeoutMs?: number; platform?: NodeJS.Platform } = {}): Promise<Record<string, string>> {
  if (cached) return cached;
  const base = clean(opts.baseEnv ?? process.env);
  if ((opts.platform ?? process.platform) === "win32") {
    cached = registryPath(base, opts.timeoutMs ?? 5000).then((more) => withCommonBins(base, "win32", more));
    return cached;
  }
  const shell = opts.shell ?? base.SHELL ?? "/bin/zsh";
  cached = readShell(shell, base, opts.timeoutMs ?? 5000).then((env) => withCommonBins(env ? { ...base, ...env } : base));
  return cached;
}

// Variables a running agent sets for its own child processes. If the app was started from inside an agent session
// (a terminal in Claude Code, say), passing them on would make the user's agent think it is a sub-session: Claude
// Code, for one, then stops saving the chat, so it can't be resumed.
const SESSION_MARKERS = new Set([
  "AI_AGENT", "CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION",
]);

/** The environment for an agent the app starts: the user's own settings, without a parent agent's session markers. */
export function agentEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (SESSION_MARKERS.has(k) || /^CODEX_(SANDBOX|THREAD_ID|SESSION_ID|TURN_ID)/.test(k)) continue;
    out[k] = v;
  }
  return out;
}
