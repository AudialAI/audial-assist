// Codex: everything through -c overrides at launch (TOML values), in a Codex home of the app's own (CODEX_HOME), so
// the user's own (~/.codex) is never loaded or written. Codex 0.178 loads exec-policy rules from its home and from a
// trusted folder's .codex, and an allow rule there runs a matching command outside the sandbox with no request
// (codex-rs/core/src/exec_policy.rs policy_files); only `codex exec --ignore-rules` turns that off, and app-server takes
// no such switch (codex-rs/cli/src/main.rs runs it with LoaderOverrides::default()). The user's tool servers and
// plugins come from the same home. The app's home signs in with the user's own Codex sign-in (prepareCodexHome).
// It runs only as `app-server`, behind the chat view (shared/types.ts viewFor): there the app answers its approval
// requests, and refuses any that would take a command or file change outside the set's work folder. Its own terminal
// would ask the user directly, and what an approved command changed outside could be neither recorded nor undone.
import fs from "node:fs";
import path from "node:path";
import type { LaunchContext, LaunchSpec } from "../../shared/types";
import { commandsFenced } from "../undo/fence";
import { appInstructions } from "../workspace";
import { SERVER_NAMES, ruleFor } from "./permissions";
import { toml, tomlKey } from "./quote";

/** The user's own Codex home: CODEX_HOME in their environment when it is a full path, as Codex reads it, else ~/.codex. */
export function userCodexHome(env: Record<string, string | undefined>, home: string): string {
  const h = env.CODEX_HOME;
  return h && path.isAbsolute(h) ? h : path.join(home, ".codex");
}

/**
 * Makes the app's Codex home, and links its sign-in to the user's own Codex home when they're signed in there
 * (auth.json, and auth.lock, which Codex locks while it changes it). Codex writes a sign-in through such a link: it
 * follows it, then replaces the file it points to (codex-rs/login/src/auth/storage_file.rs resolve_auth_file, and
 * storage.rs FileAuthStorage::write), so a refreshed token lands in the user's own file and their Codex keeps working.
 * A sign-in of the app home's own (a file, not a link: made while the user wasn't signed in to their own) is kept. A
 * link whose file has gone (they signed out) goes too. Nothing is written in the user's home.
 *
 * The home keeps no settings, command rules or hooks, whatever left them there (an earlier build, a Codex session
 * run in it): Assist gives Codex all its settings itself, on its command line. Codex reads each from its home:
 * config.toml (trusted folders, tool servers, hooks), rules/ (commands it runs outside its sandbox without asking:
 * codex-rs/core/src/exec_policy.rs policy_files) and hooks.json (run outside it: codex-rs/hooks/src/engine/
 * discovery.rs load_hooks_json). A link in their place goes, not what it points to. Saved chats stay.
 */
export function prepareCodexHome(home: string, userHome: string): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const at = (f: string) => path.join(home, f);
  for (const f of ["config.toml", "rules", "hooks.json"]) fs.rmSync(at(f), { recursive: true, force: true });
  const isLink = (p: string) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
  const exists = (p: string) => { try { fs.lstatSync(p); return true; } catch { return false; } };
  const linkTo = (f: string) => {
    const want = path.join(userHome, f);
    if (isLink(at(f)) && fs.readlinkSync(at(f)) === want) return;
    fs.rmSync(at(f), { force: true });
    fs.symlinkSync(want, at(f));
  };
  const drop = (f: string) => { if (isLink(at(f))) fs.unlinkSync(at(f)); };
  if (exists(at("auth.json")) && !isLink(at("auth.json"))) return; // the app home's own sign-in
  if (!fs.existsSync(path.join(userHome, "auth.json"))) return void ["auth.json", "auth.lock"].forEach(drop);
  linkTo("auth.json");
  if (fs.existsSync(path.join(userHome, "auth.lock"))) linkTo("auth.lock");
  else drop("auth.lock");
}

/**
 * Where Codex's own commands and file changes may write, besides temp folders, the work folder first: the set's work
 * folder (its cwd), and the folder Assist stages presets in for Live's browser (<User Library>/Presets/Audial,
 * live/src/audial_live/tools/content.py), where a command of Codex's may stage one too (Codex 0.178 runs tool servers,
 * Assist's included, outside its sandbox). What changes in each is recorded (app.ts).
 */
export function codexRoots(workDir: string, presetsDir: string): string[] {
  return [workDir, path.join(presetsDir, "Audial")];
}

/** The Codex versions its network proxy was checked on, for real: the internet allowed, loopback and local sockets
 * refused ([from, before), major.minor.patch). Any other version, or an unknown one, gets no network in its sandbox:
 * the proxy is experimental, and a Codex that ignores its keys would leave the whole network open. When Codex
 * updates, re-run the Codex spike (internet works, a loopback and a unix-socket connect fail) and then widen this. */
const CODEX_PROXY_TESTED = { from: [0, 178, 0], before: [0, 179, 0] } as const;
function proxyChecked(version: string | null | undefined): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  const cmp = (min: readonly number[]) => { for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] - min[i]; return 0; };
  return cmp(CODEX_PROXY_TESTED.from) >= 0 && cmp(CODEX_PROXY_TESTED.before) < 0;
}

export function codexLaunch(c: LaunchContext): LaunchSpec {
  if (!c.codexHome || !path.isAbsolute(c.codexHome)) throw new Error("No Codex home of the app's own to run Codex in");
  const over: string[] = [];
  const set = (key: string, value: unknown) => over.push("-c", `${key}=${toml(value)}`);
  for (const key of ["live", "audial"] as const) {
    const srv = c.servers[key];
    const base = `mcp_servers.${tomlKey(SERVER_NAMES[key])}`;
    const dflt = c.freedom === "ask" ? "ask" : "allow";
    set(`${base}.command`, srv.command);
    set(`${base}.args`, srv.args);
    set(`${base}.env`, srv.env);
    set(`${base}.startup_timeout_sec`, 60);
    set(`${base}.default_tools_approval_mode`, dflt === "allow" ? "approve" : "prompt");
    for (const [tool, kind] of Object.entries(c.manifest[key])) {
      const a = ruleFor(key, tool, kind, c.freedom, "chat");
      if (a !== dflt) set(`${base}.tools.${tomlKey(tool)}.approval_mode`, a === "allow" ? "approve" : "prompt");
    }
  }
  const roots = codexRoots(c.workspace.dir, c.presetsDir);
  // Each thread's sandbox (chat/codex.ts): on macOS its commands may write in the roots, elsewhere nowhere (no fence,
  // no commands that change anything; the chat adapter refuses every request to leave it). Its file changes are asked
  // about either way, and judged against the roots.
  const sandbox = commandsFenced() ? "workspace-write" : "read-only";
  if (sandbox === "workspace-write") {
    set("sandbox_workspace_write.writable_roots", roots.slice(1)); // the work folder is its cwd, writable already
    // The network inside the sandbox, at every freedom: the chat adapter refuses every request to run a command outside
    // it (chat/codex.ts), so a command that needs the network has to be able to run without asking. Only with the proxy
    // below, on a Codex it was checked on (CODEX_PROXY_TESTED): another may ignore its keys and leave it all open.
    set("sandbox_workspace_write.network_access", proxyChecked(c.agentVersion));
  }
  // No tool servers but Assist's (the app's home has none of the user's), and none of Codex's own that a fresh home
  // still adds: apps (the remote codex_apps connectors server), plugins, and tool servers a skill asks to install.
  // One key each: Codex 0.178 leaves a feature off when it comes in a whole `features={…}` table (checked on the CLI).
  for (const f of ["apps", "plugins", "skill_mcp_dependency_install"]) set(`features.${f}`, false);
  // The sandbox's network is the internet only, through Codex's own proxy: with it the sandbox lets a command reach
  // only the proxy's port on loopback and no local socket (codex-rs/sandboxing/src/seatbelt.rs
  // dynamic_network_policy_for_network), and the proxy refuses local and private addresses unless a host is named
  // outright ("*" isn't: codex-rs/network-proxy/src/runtime.rs host_blocked_with_lookup). Without it a command could
  // talk to Assist's Live script on 127.0.0.1, or any local service that writes files, with nothing recorded. Tool
  // servers run outside the sandbox and get no proxy settings, so Assist's still reach Live. A command that ignores
  // the proxy settings gets no network at all.
  if (sandbox === "workspace-write" && proxyChecked(c.agentVersion)) {
    set("features.network_proxy.enabled", true);
    set("features.network_proxy.domains", { "*": "allow" });
    set("features.network_proxy.allow_local_binding", false);
    set("features.network_proxy.dangerously_allow_all_unix_sockets", false);
  }
  // The set's folder is never trusted: a trusted one loads its .codex (exec-policy rules, config, hooks), and Codex
  // trusts one by itself, in its home's config.toml, when the thread can write there and no choice is recorded
  // (codex-rs/app-server/src/request_processors/thread_processor.rs). Keyed as Codex looks it up: as given, and real.
  // An untrusted folder's AGENTS.md isn't read either (codex-rs/core/src/agents_md.rs), so the app's instructions go
  // in directly, the app's copy as OpenCode's (the set's AGENTS.md is writable by any assistant).
  const keys = new Set([c.workspace.dir]);
  try { keys.add(fs.realpathSync.native(c.workspace.dir)); } catch { /* not there yet */ }
  set("projects", Object.fromEntries([...keys].map((k) => [k, { trust_level: "untrusted" }])));
  set("developer_instructions", appInstructions("agents"));
  // `app-server` takes its folder and approvals per thread, not as flags; a saved chat is resumed with thread/resume.
  return {
    file: c.agentPath,
    args: ["app-server", ...over],
    env: { AUDIAL_APP_SOCKET: c.appSocket, CODEX_HOME: c.codexHome },
    cwd: c.workspace.dir,
    chat: { resumeId: c.resumeId, title: c.workspace.state.name || "Untitled set", speed: c.speed ?? "thorough", sandbox, roots },
    files: [],
  };
}
