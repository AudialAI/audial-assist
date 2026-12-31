// Each vendor's own installer, run visibly in the app's terminal when the user clicks Install.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentId } from "../../shared/types";
import { OPENCODE_V1 } from "../../shared/opencode";
import { which } from "./which";

export const INSTALL_LINKS: Record<AgentId, string> = {
  claude: "https://docs.claude.com/en/docs/claude-code/setup",
  codex: "https://developers.openai.com/codex/cli",
  opencode: "https://opencode.ai/docs/",
};

/** The command that installs `agent` (null: none fits; the window links the vendor's instructions). Windows: Claude
 * Code's PowerShell installer; Codex and OpenCode through npm. OpenCode is always OPENCODE_V1 (OpenCode's installer
 * gives OpenCode 2 otherwise); `replacing` an OpenCode 2 on Windows removes its npm package first, which owns the same
 * `opencode` command. */
export function installCommand(agent: AgentId, env: Record<string, string>, platform: NodeJS.Platform = process.platform,
  replacing = false): string | null {
  if (platform === "win32") {
    if (agent === "claude") return "irm https://claude.ai/install.ps1 | iex";
    if (!which("npm", env, platform)) return null;
    if (agent === "codex") return "npm install -g @openai/codex";
    return `${replacing ? "npm uninstall -g @opencode/cli; " : ""}npm install -g opencode-ai@${OPENCODE_V1}`;
  }
  if (agent === "claude") return "curl -fsSL https://claude.ai/install.sh | bash";
  if (agent === "opencode") return `curl -fsSL https://opencode.ai/install | bash -s -- --version ${OPENCODE_V1}`;
  if (which("brew", env, platform)) return "brew install --cask codex";
  if (which("npm", env, platform)) return "npm install -g @openai/codex";
  return null;
}

/** How a setup command runs: Windows PowerShell (no profile, this one command allowed to run scripts), or the user's
 * login shell on macOS. */
export function setupShell(cmd: string, env: Record<string, string>, platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  if (platform === "win32") {
    const ps = path.win32.join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return { file: ps, args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd] };
  }
  return { file: env.SHELL || "/bin/zsh", args: ["-lc", cmd] };
}

/** OpenCode's data folder (its chats, and its sign-ins): $XDG_DATA_HOME/opencode, else ~/.local/share/opencode, on
 * every platform. */
export function opencodeDataDir(env: Record<string, string | undefined>, home: string = os.homedir()): string {
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode");
}

/**
 * OpenCode 1.19 won't start on a data folder OpenCode 2 has used ("Database is not empty and has no session table"),
 * so before it replaces OpenCode 2 the folder is moved aside, never deleted: opencode-v2-<date> beside it. Returns where
 * it went, or null when there was none.
 */
export function moveOpenCodeDataAside(env: Record<string, string | undefined>, now: Date = new Date(), home?: string): string | null {
  const dir = opencodeDataDir(env, home);
  if (!fs.existsSync(dir)) return null;
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, "-");
  let to = `${dir}-v2-${stamp}`;
  for (let i = 2; fs.existsSync(to); i++) to = `${dir}-v2-${stamp}-${i}`;
  fs.renameSync(dir, to);
  return to;
}
