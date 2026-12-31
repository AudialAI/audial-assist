// Each vendor's own installer, run visibly in the app's terminal when the user clicks Install.
import path from "node:path";
import type { AgentId } from "../../shared/types";
import { OPENCODE_V2 } from "../../shared/opencode";
import { which } from "./which";

export const INSTALL_LINKS: Record<AgentId, string> = {
  claude: "https://docs.claude.com/en/docs/claude-code/setup",
  codex: "https://developers.openai.com/codex/cli",
  opencode: "https://opencode.ai/docs/",
};

/** The command that installs `agent` (null: none fits; the window links the vendor's instructions). Windows: Claude
 * Code's PowerShell installer; Codex and OpenCode through npm. OpenCode is always OPENCODE_V2, the version Assist was
 * tested with (OpenCode's installer gives its latest otherwise), also in place of an OpenCode 2 Assist can't run: the
 * same installer, or on Windows the same npm package, replaces it, and it keeps OpenCode's chats and sign-ins. */
export function installCommand(agent: AgentId, env: Record<string, string>, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "win32") {
    if (agent === "claude") return "irm https://claude.ai/install.ps1 | iex";
    if (!which("npm", env, platform)) return null;
    if (agent === "codex") return "npm install -g @openai/codex";
    return `npm install -g @opencode/cli@${OPENCODE_V2}`;
  }
  if (agent === "claude") return "curl -fsSL https://claude.ai/install.sh | bash";
  if (agent === "opencode") return `curl -fsSL https://opencode.ai/install | bash -s -- --version ${OPENCODE_V2}`;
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
