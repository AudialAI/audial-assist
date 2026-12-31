// Which agents are installed, their versions, and whether they're signed in, from each CLI's own status command.
// (Never from what the agent prints in its terminal.)
import type { AgentId, AgentInfo } from "../../shared/types";
import { run } from "./run";
import { opencodeSupport } from "../../shared/opencode";
import { which } from "./which";

export const AGENTS: AgentId[] = ["claude", "codex", "opencode"];

function version(text: string): string | null {
  const m = text.match(/\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?/);
  return m ? m[0] : text.trim().split("\n")[0] || null;
}

async function signedIn(id: AgentId, bin: string, env: Record<string, string>, ver: string | null): Promise<boolean | null> {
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
  // An OpenCode Assist can't run: nothing is run (its sign-in command may not take --standalone, and without it
  // OpenCode 2 leaves its shared background service running).
  if (opencodeSupport(ver) === "update") return null;
  if (opencodeSupport(ver) === "v2") return opencode2SignedIn(bin, env);
  const r = await run(bin, ["providers", "list"], env);
  const m = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, "").match(/(\d+)\s+credentials?/);
  return r.code === 0 && m ? Number(m[1]) > 0 : null;
}

/**
 * OpenCode 2 lists its sign-ins with `auth list` (it has no `providers` command). --standalone: without it, OpenCode 2
 * starts its shared background service to answer, and leaves it running. True when any provider has a credential;
 * otherwise null, not false: OpenCode 2's own free models need no sign-in, so having none doesn't stop the user.
 */
async function opencode2SignedIn(bin: string, env: Record<string, string>): Promise<boolean | null> {
  const r = await run(bin, ["auth", "list", "--standalone", "--format", "json"], env);
  if (r.code !== 0) return null;
  try {
    const list = JSON.parse(r.stdout);
    if (!Array.isArray(list)) return null;
    return list.some((p) => Array.isArray(p?.connections) && p.connections.length > 0) ? true : null;
  } catch {
    return null;
  }
}

/** Each CLI's own sign-in command, run in the app's terminal. Claude Code signs in at the start of its own session.
 * Codex's is `codex login`, which signs in and ends: a Codex session could save a "don't ask again" rule, or trust a
 * folder, in the app's Codex home, which Assist's Codex would then load (agents/codex.ts). OpenCode 2's runs on its
 * own (--standalone), not in OpenCode's shared background service. */
export function signInArgs(id: AgentId, version: string | null = null): string[] {
  if (id === "opencode") return opencodeSupport(version) === "v1" ? ["auth", "login"] : ["auth", "login", "--standalone"];
  return id === "codex" ? ["login"] : [];
}

export async function detectAgent(id: AgentId, env: Record<string, string>): Promise<AgentInfo> {
  const bin = which(id, env);
  if (!bin) return { id, path: null, version: null, signedIn: null };
  // OpenCode's sign-in check depends on its version; the others' run alongside it.
  const v = run(bin, ["--version"], env).then((r) => (r.code === 0 ? version(r.stdout) : null));
  const [ver, s] = await Promise.all([v, id === "opencode" ? v.then((x) => signedIn(id, bin, env, x)) : signedIn(id, bin, env, null)]);
  return { id, path: bin, version: ver, signedIn: s, ...(id === "opencode" && opencodeSupport(ver) === "update" ? { unsupported: true } : {}) };
}

/** `envFor`: the environment each agent is checked in (Codex's names the app's own Codex home). */
export function detectAgents(env: Record<string, string>,
  envFor: (id: AgentId, env: Record<string, string>) => Record<string, string> = (_id, e) => e): Promise<AgentInfo[]> {
  return Promise.all(AGENTS.map((id) => detectAgent(id, envFor(id, env))));
}
