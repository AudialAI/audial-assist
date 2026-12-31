// Which agents are installed, their versions, and whether they're signed in, from each CLI's own status command.
// (Never from what the agent prints in its terminal.)
import type { AgentId, AgentInfo } from "../../shared/types";
import { run } from "./run";
import { isOpenCode2 } from "../../shared/opencode";
import { which } from "./which";

export const AGENTS: AgentId[] = ["claude", "codex", "opencode"];

function version(text: string): string | null {
  const m = text.match(/\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?/);
  return m ? m[0] : text.trim().split("\n")[0] || null;
}

async function signedIn(id: AgentId, bin: string, env: Record<string, string>): Promise<boolean | null> {
  if (id === "claude") {
    const r = await run(bin, ["auth", "status", "--json"], env);
    try {
      const j = JSON.parse(r.stdout);
      return typeof j.loggedIn === "boolean" ? j.loggedIn : null;
    } catch {
      return null;
    }
  }
  if (id === "codex") {
    const r = await run(bin, ["login", "status"], env);
    if (r.code === 0) return true;
    return r.code === null ? null : false;
  }
  const r = await run(bin, ["providers", "list"], env);
  const m = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, "").match(/(\d+)\s+credentials?/);
  return r.code === 0 && m ? Number(m[1]) > 0 : null;
}

/** Each CLI's own sign-in command, run in the app's terminal. Claude Code signs in at the start of its own session.
 * Codex's is `codex login`, which signs in and ends: a Codex session could save a "don't ask again" rule, or trust a
 * folder, in the app's Codex home, which Assist's Codex would then load (agents/codex.ts). */
export function signInArgs(id: AgentId): string[] {
  return id === "codex" ? ["login"] : id === "opencode" ? ["auth", "login"] : [];
}

export async function detectAgent(id: AgentId, env: Record<string, string>): Promise<AgentInfo> {
  const bin = which(id, env);
  if (!bin) return { id, path: null, version: null, signedIn: null };
  const [v, s] = await Promise.all([run(bin, ["--version"], env), signedIn(id, bin, env)]);
  const ver = v.code === 0 ? version(v.stdout) : null;
  return { id, path: bin, version: ver, signedIn: s, ...(id === "opencode" && isOpenCode2(ver) ? { unsupported: true } : {}) };
}

/** `envFor`: the environment each agent is checked in (Codex's names the app's own Codex home). */
export function detectAgents(env: Record<string, string>,
  envFor: (id: AgentId, env: Record<string, string>) => Record<string, string> = (_id, e) => e): Promise<AgentInfo[]> {
  return Promise.all(AGENTS.map((id) => detectAgent(id, envFor(id, env))));
}
