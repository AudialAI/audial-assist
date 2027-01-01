import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { AgentId, Freedom, LaunchContext, LaunchSpec } from "../../src/shared/types";
import { buildLaunch } from "../../src/main/agents/launch";
import { approvalFor } from "../../src/main/agents/permissions";
import { gateCommand, hookCommand, hookScript, loadManifest, mcpServers } from "../../src/main/mcp/servers";
import { rulePath } from "../../src/main/agents/claude";
import { codexRoots, prepareCodexHome, userCodexHome } from "../../src/main/agents/codex";
import { appInstructions } from "../../src/main/workspace";
import { fenceShellScript } from "../../src/main/agents/opencode";
import { commandLine } from "../../src/main/agents/quote";
import { seatbeltProfile } from "../../src/main/undo/fence";
import { paths } from "../../src/main/paths";
import { tmpdir, WIN } from "./helpers";

const U = "11111111-2222-4333-8444-555555555555";
let home: string;
beforeEach(() => { home = tmpdir(); process.env.AUDIAL_TEST_HOME = home; });
afterEach(() => { delete process.env.AUDIAL_TEST_HOME; });

function ctx(agent: AgentId, over: Partial<LaunchContext> = {}, dir = path.join(home, "Sessions", "abc123")): LaunchContext {
  return {
    agent, agentPath: `/usr/local/bin/${agent}`, freedom: "free", resumeId: null, newSessionId: agent === "claude" ? U : null,
    workspace: { id: "abc123", dir, exportsDir: path.join(dir, "exports"), state: { setId: "abc123", name: "Sunrise", chats: {} } },
    servers: mcpServers(path.join(home, "hub.sock"), "0.1.0"), manifest: loadManifest(), hook: hookCommand(), gate: gateCommand(),
    appSocket: path.join(home, "hub.sock"), presetsDir: path.join(home, "Music/Ableton/User Library/Presets"),
    configDir: path.join(home, "Library/Application Support/Audial Assist/agents/abc123"),
    codexHome: path.join(home, "Library/Application Support/Audial Assist/codex"),
    agentVersion: agent === "codex" ? "0.178.0" : undefined, ...over,
  };
}
/** Runs `fn` with process.platform stubbed to `platform` (the fence is macOS's: elsewhere commands are off). */
function on<T>(platform: NodeJS.Platform, fn: () => T): T {
  const was = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...was, value: platform });
  try { return fn(); } finally { Object.defineProperty(process, "platform", was); }
}
const mac = <T>(fn: () => T) => on("darwin", fn);
const file = (s: LaunchSpec, name: string) => s.files.find((f) => f.path.endsWith(name))!;
const json = (s: LaunchSpec, name: string) => JSON.parse(file(s, name).content);
/** Codex's own network proxy for its sandboxed commands: any internet host, nothing local (agents/codex.ts). */
const NET = { enabled: true, domains: { "*": "allow" }, allow_local_binding: false, dangerously_allow_all_unix_sockets: false };
function codexConfig(s: LaunchSpec): Record<string, unknown> {
  const doc: string[] = [];
  s.args.forEach((a, i) => { if (s.args[i - 1] === "-c") doc.push(a.replace(/^([^=]+)=/, (_m, k) => `${k} = `)); });
  return parseToml(doc.join("\n")) as Record<string, unknown>;
}

test("approvalFor maps freedom and kind", () => {
  const table = (f: Freedom) => (["read", "write", "destructive"] as const).map((k) => approvalFor(k, f));
  expect(table("ask")).toEqual(["allow", "ask", "ask"]);
  expect(table("free")).toEqual(["allow", "allow", "ask"]);
  expect(table("never")).toEqual(["allow", "allow", "allow"]);
});

test("claude new session args", () => {
  const s = buildLaunch(ctx("claude"));
  const cfg = ctx("claude").configDir;
  expect(s.file).toBe("/usr/local/bin/claude");
  expect(s.args).toEqual(["--session-id", U, "--mcp-config", path.join(cfg, "claude-mcp.json"), "--strict-mcp-config",
    "--settings", path.join(cfg, "claude-settings.json"), "--setting-sources", "user",
    "--append-system-prompt-file", path.join(cfg, "instructions.md"), "-n", "Sunrise"]);
  // With project settings off, Claude Code doesn't read the set's CLAUDE.md: the app's instructions come this way.
  const ins = file(s, "instructions.md").content;
  expect(ins).toContain("Bars start at 1");
  expect(ins).toContain("live_context");
  expect(ins).not.toMatch(/at the start of each request/i);
  // A big set comes back as an outline: the assistant narrows with group= / name=, not shell commands on a saved file.
  expect(ins).toMatch(/outline/);
  expect(ins).toContain("`group=`");
  expect(ins).toContain("`name=`");
  // Tracks by id, and the producer's own changes arrive with the message.
  expect(ins).toMatch(/by their id \(`#12`/);
  expect(ins).toContain("Since your last reply");
  expect(ins).toContain("While you were replying");
  expect(s.env.AUDIAL_APP_SOCKET).toBe(path.join(home, "hub.sock"));
  const mcp = json(s, "claude-mcp.json");
  expect(Object.keys(mcp.mcpServers)).toEqual(["audial-live", "audial"]);
  expect(mcp.mcpServers["audial-live"].args).toContain("serve");
});

test("fast adds --effort low to Claude's launch and thorough doesn't", () => {
  for (const style of ["terminal", "chat"] as const) {
    const fast = buildLaunch(ctx("claude", { style, speed: "fast" }));
    const i = fast.args.indexOf("--effort");
    expect(fast.args.slice(i, i + 2)).toEqual(["--effort", "low"]);
    expect(fast.args.filter((a) => a === "--effort")).toHaveLength(1);
    // Thorough: no override, the user's own Claude Code setting applies.
    expect(buildLaunch(ctx("claude", { style, speed: "thorough" })).args).not.toContain("--effort");
  }
  // The chat adapter is told which speed it started with.
  expect(buildLaunch(ctx("claude", { style: "chat", speed: "fast" })).chat?.speed).toBe("fast");
  expect(buildLaunch(ctx("codex", { style: "chat", speed: "fast" })).chat?.speed).toBe("fast");
  expect(buildLaunch(ctx("opencode", { style: "chat", speed: "thorough" })).chat?.speed).toBe("thorough");
  // Codex and OpenCode take the speed per message, not at launch.
  for (const agent of ["codex", "opencode"] as AgentId[]) {
    expect(buildLaunch(ctx(agent, { speed: "fast" })).args.join(" ")).not.toMatch(/effort|variant/);
  }
});

test("claude resume uses --resume and no session id", () => {
  const s = buildLaunch(ctx("claude", { resumeId: "11111111-aaaa-4bbb-8ccc-000000000001", newSessionId: null }));
  expect(s.args.slice(0, 2)).toEqual(["--resume", "11111111-aaaa-4bbb-8ccc-000000000001"]);
  expect(s.args).not.toContain("--session-id");
});

test("claude free mode allows writes and asks before destructive tools", () => {
  const st = json(buildLaunch(ctx("claude")), "claude-settings.json");
  expect(st.permissions.allow).toContain("mcp__audial-live__create_tracks");
  expect(st.permissions.allow).toContain("mcp__audial-live__get_set");
  expect(st.permissions.allow).toContain("mcp__audial__stem_split");
  expect(st.permissions.ask).toContain("mcp__audial-live__delete_tracks");
  expect(st.permissions.ask).not.toContain("mcp__audial-live__create_tracks");
  expect(st.hooks.UserPromptSubmit[0].hooks[0].command).toBe(`${commandLine(hookCommand())} claude prompt`);
  expect(st.hooks.Stop[0].hooks[0].command).toBe(`${commandLine(hookCommand())} claude stop`);
  if (!WIN) expect(st.hooks.Stop[0].hooks[0].command).toMatch(/audial-hook' claude stop$/);
});

test("claude settings fence commands at every freedom level", () => {
  for (const style of ["terminal", "chat"] as const) {
    for (const freedom of ["ask", "free", "never"] as Freedom[]) {
      const s = mac(() => buildLaunch(ctx("claude", { freedom, style })));
      const st = json(s, "claude-settings.json");
      // An unknown version (ctx gives none): the brief's three keys, and the pin a CLI as old as 2.1.83 knows.
      expect(st.sandbox, `${style} ${freedom}`).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
        autoAllowBashIfSandboxed: false });
      expect(st.sandbox.allowUnsandboxedCommands).toBe(false);
      // Claude Code's sandbox lets commands write in its working folder: the set's work folder, so no allowWrite.
      expect(s.cwd).toBe(ctx("claude").workspace.dir);
      expect(st.permissions.deny).toBeUndefined(); // commands run, in the sandbox
    }
  }
});

test("claude settings gate file edits", () => {
  for (const style of ["terminal", "chat"] as const) {
    for (const freedom of ["ask", "free", "never"] as Freedom[]) {
      const st = json(buildLaunch(ctx("claude", { freedom, style })), "claude-settings.json");
      expect(st.hooks.PreToolUse, `${style} ${freedom}`).toEqual([{ matcher: "Edit|Write|MultiEdit|NotebookEdit",
        hooks: [{ type: "command", command: `${commandLine(gateCommand())} claude pre-edit` }] }]);
      if (!WIN) expect(st.hooks.PreToolUse[0].hooks[0].command).toMatch(/audial-gate' claude pre-edit$/);
    }
  }
});

test("the gate blocks the edit when it can't run, on Claude Code 2.1.295 and later; older or unknown versions get no onFailure", () => {
  const gateHook = (agentVersion: string | null | undefined, freedom: Freedom = "free", style: "terminal" | "chat" = "terminal") =>
    json(buildLaunch(ctx("claude", { agentVersion, freedom, style })), "claude-settings.json").hooks.PreToolUse[0].hooks[0];
  for (const style of ["terminal", "chat"] as const) {
    for (const freedom of ["ask", "free", "never"] as Freedom[]) {
      expect(gateHook("2.1.356", freedom, style), `${style} ${freedom}`).toEqual({ type: "command",
        command: `${commandLine(gateCommand())} claude pre-edit`, onFailure: "block" });
    }
  }
  for (const v of ["2.1.295", "2.2.0", "3.0.0", "2.1.300-beta.1"]) expect(gateHook(v).onFailure, v).toBe("block");
  for (const v of ["2.1.200", "2.1.294", "2.0.999", "1.9.400", null, undefined, "", "unknown"]) {
    expect(gateHook(v), String(v)).not.toHaveProperty("onFailure");
  }
});

test("claude settings pin the keys a user's own settings could turn the fence off with, each from the version that knows it", () => {
  // What a version gets: disableAllHooks from 1.0.68, autoAllowBashIfSandboxed from 2.1.34, allowAppleEvents from
  // 2.1.181, filesystem.disabled from 2.1.216 (Claude Code's changelog). Unknown: as 2.1.83 (failIfUnavailable).
  const pins = (agentVersion: string | null | undefined, freedom: Freedom = "free", style: "terminal" | "chat" = "terminal") => {
    const st = json(mac(() => buildLaunch(ctx("claude", { agentVersion, freedom, style }))), "claude-settings.json");
    const got: Record<string, boolean> = {};
    if ("disableAllHooks" in st) got.disableAllHooks = st.disableAllHooks;
    if ("autoAllowBashIfSandboxed" in st.sandbox) got.autoAllowBashIfSandboxed = st.sandbox.autoAllowBashIfSandboxed;
    if ("allowAppleEvents" in st.sandbox) got.allowAppleEvents = st.sandbox.allowAppleEvents;
    if ("filesystem" in st.sandbox) got.filesystemDisabled = st.sandbox.filesystem.disabled;
    expect(st.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    return got;
  };
  const all = { disableAllHooks: false, autoAllowBashIfSandboxed: false, allowAppleEvents: false, filesystemDisabled: false };
  for (const style of ["terminal", "chat"] as const) {
    for (const freedom of ["ask", "free", "never"] as Freedom[]) expect(pins("2.1.356", freedom, style), `${style} ${freedom}`).toEqual(all);
  }
  expect(pins("2.1.216")).toEqual(all);
  const { filesystemDisabled: _f, ...noFs } = all;
  expect(pins("2.1.215")).toEqual(noFs);
  expect(pins("2.1.200")).toEqual(noFs);
  expect(pins("2.1.181")).toEqual(noFs);
  const old = { disableAllHooks: false, autoAllowBashIfSandboxed: false };
  expect(pins("2.1.180")).toEqual(old);
  expect(pins("2.1.83")).toEqual(old);
  expect(pins("2.1.34")).toEqual(old);
  expect(pins("2.1.33")).toEqual({ disableAllHooks: false });
  expect(pins("1.0.68")).toEqual({ disableAllHooks: false });
  expect(pins("1.0.67")).toEqual({});
  for (const v of [null, undefined, "", "unknown"]) expect(pins(v), String(v)).toEqual(old);
});

test("claude free and never pre-approve edits to the set's PROJECT.md only (absolute //path rules), in both styles", () => {
  const dir = path.join(home, "Sessions", "abc123");
  // `//` starts an absolute path in a Claude Code rule; a single `/` would be relative to the settings file's folder.
  const want = ["Edit", "Write", "MultiEdit"].map((t) => `${t}(/${rulePath(path.join(dir, "PROJECT.md"))})`);
  expect(want[0].startsWith("Edit(//")).toBe(true);
  for (const style of ["terminal", "chat"] as const) {
    for (const freedom of ["free", "never"] as Freedom[]) {
      const p = json(buildLaunch(ctx("claude", { freedom, style })), "claude-settings.json").permissions;
      expect(p.allow.filter((r: string) => !r.startsWith("mcp__"))).toEqual(want);
      expect(p.ask.filter((r: string) => !r.startsWith("mcp__"))).toEqual([]);
    }
    const p = json(buildLaunch(ctx("claude", { freedom: "ask", style })), "claude-settings.json").permissions;
    expect([...p.allow, ...p.ask].filter((r: string) => !r.startsWith("mcp__"))).toEqual([]); // ask: nothing pre-approved
  }
});

test("PROJECT.md is pre-approved only while it's a regular file or missing: a symlink or a folder gets no rule", () => {
  const dir = path.join(home, "Sessions", "abc123");
  const notes = path.join(dir, "PROJECT.md");
  const rules = () => json(buildLaunch(ctx("claude", {}, dir)), "claude-settings.json").permissions.allow.filter((r: string) => !r.startsWith("mcp__"));
  const want = ["Edit", "Write", "MultiEdit"].map((t) => `${t}(/${rulePath(notes)})`);
  fs.mkdirSync(dir, { recursive: true });
  expect(rules()).toEqual(want); // missing: the app writes it on open
  fs.writeFileSync(notes, "# Sunrise\n");
  expect(rules()).toEqual(want); // a regular file
  fs.rmSync(notes);
  fs.writeFileSync(path.join(home, "elsewhere.md"), "not the set's");
  fs.symlinkSync(path.join(home, "elsewhere.md"), notes); // another agent could point it anywhere
  expect(rules()).toEqual([]);
  fs.rmSync(notes);
  fs.symlinkSync(path.join(home, "nowhere.md"), notes); // a dangling link too
  expect(rules()).toEqual([]);
  fs.rmSync(notes);
  fs.mkdirSync(notes);
  expect(rules()).toEqual([]);
});

test("a set folder whose path holds a pattern character gets no PROJECT.md rule (Claude Code asks)", () => {
  const p = json(buildLaunch(ctx("claude", {}, path.join(home, "Sessions [old]", "abc123"))), "claude-settings.json").permissions;
  expect(p.allow.filter((r: string) => !r.startsWith("mcp__"))).toEqual([]);
});

test("a set folder reached through a symlink gets the PROJECT.md rules for its real path too (Claude Code's cwd)", () => {
  fs.mkdirSync(path.join(home, "Real Music", "abc123"), { recursive: true });
  fs.symlinkSync(path.join(home, "Real Music"), path.join(home, "Music link"));
  const p = json(buildLaunch(ctx("claude", {}, path.join(home, "Music link", "abc123"))), "claude-settings.json").permissions;
  const rules = (dir: string) => ["Edit", "Write", "MultiEdit"].map((t) => `${t}(/${rulePath(path.join(dir, "PROJECT.md"))})`);
  expect(p.allow.filter((r: string) => !r.startsWith("mcp__")))
    .toEqual([...rules(path.join(home, "Music link", "abc123")), ...rules(path.join(home, "Real Music", "abc123"))]);
});

test("claude ask mode asks before writes", () => {
  const st = json(buildLaunch(ctx("claude", { freedom: "ask" })), "claude-settings.json");
  expect(st.permissions.ask).toContain("mcp__audial-live__create_tracks");
  expect(st.permissions.allow).not.toContain("mcp__audial-live__create_tracks");
});

test("codex overrides parse as TOML and set servers and approvals", () => {
  const s = mac(() => buildLaunch(ctx("codex")));
  expect(s.args.slice(0, 2)).toEqual(["app-server", "-c"]);
  expect(s.cwd).toBe(ctx("codex").workspace.dir);
  const c = codexConfig(s) as any;
  expect(c.mcp_servers["audial-live"].command).toBe(mcpServers("x", "0").live.command);
  expect(c.mcp_servers["audial-live"].args).toEqual(ctx("codex").servers.live.args);
  expect(c.mcp_servers["audial-live"].env).toEqual({ AUDIAL_APP_SOCKET: path.join(home, "hub.sock") });
  expect(c.mcp_servers["audial-live"].default_tools_approval_mode).toBe("approve");
  expect(c.mcp_servers["audial-live"].tools.delete_tracks.approval_mode).toBe("prompt");
  expect(c.mcp_servers["audial-live"].tools.create_tracks).toBeUndefined();
  expect(c.mcp_servers.audial.env).toEqual({ AUDIAL_CLIENT: "audial-assist/0.1.0" });
  expect(c.notify).toBeUndefined(); // the chat view's turn ends come from app-server itself
  expect(c.sandbox_workspace_write.writable_roots).toEqual([path.join(home, "Music/Ableton/User Library/Presets/Audial")]);
});

test("launch uses the roots from the spike", () => {
  // Codex's commands may write in the work folder (its cwd), temp folders and where Assist stages presets
  // (<User Library>/Presets/Audial, live/src/audial_live/tools/content.py): nowhere else in the User Library. The chat
  // adapter fences its file changes to the same folders, and the app records what changes in both.
  const presets = path.join(home, "Music/Ableton/User Library/Presets");
  const dir = ctx("codex").workspace.dir;
  expect(codexRoots(dir, presets)).toEqual([dir, path.join(presets, "Audial")]);
  for (const freedom of ["ask", "free", "never"] as Freedom[]) {
    // A saved choice of the terminal view still launches the chat view: Codex has no other in Assist.
    for (const style of ["chat", "terminal", undefined] as const) {
      const s = mac(() => buildLaunch(ctx("codex", { freedom, style })));
      expect(s.args[0]).toBe("app-server");
      for (const flag of ["-C", "-a", "-s", "resume", "--sandbox", "--ask-for-approval"]) expect(s.args).not.toContain(flag);
      const c = codexConfig(s) as any;
      expect(c.sandbox_workspace_write.writable_roots).toEqual([path.join(presets, "Audial")]);
      // The network inside the sandbox: a command that needs it never asks to leave, a request the app always refuses.
      // Only the internet, through Codex's own proxy: no loopback (Assist's Live script listens there) and no local
      // sockets, which a command could otherwise reach to change things with nothing recorded.
      expect(c.sandbox_workspace_write.network_access).toBe(true);
      expect(c.features.network_proxy).toEqual(NET);
      // Each as a key of its own: Codex 0.178 leaves the proxy off when it comes in a whole `features={…}` table.
      expect(s.args.some((a) => a.startsWith("features="))).toBe(false);
      expect(s.args).toContain("features.network_proxy.enabled=true");
      expect(c.sandbox_mode).toBeUndefined();
      expect(c.approval_policy).toBeUndefined();
      expect(s.chat?.roots).toEqual([dir, path.join(presets, "Audial")]);
      expect(s.chat?.sandbox).toBe("workspace-write"); // each thread's sandbox (chat/codex.ts)
      expect(s.cwd).toBe(dir);
    }
  }
});

test("Codex runs in the app's own Codex home, never the user's, at every freedom and view", () => {
  // The user's own Codex home holds their exec-policy rules (an allow rule runs a command outside the sandbox without
  // asking), tool servers and plugins: Codex 0.178's app-server has no switch to skip them (agents/codex.ts).
  const codexHome = path.join(home, "Library/Application Support/Audial Assist/codex");
  for (const freedom of ["ask", "free", "never"] as Freedom[]) {
    for (const style of ["chat", "terminal", undefined] as const) {
      const s = mac(() => buildLaunch(ctx("codex", { freedom, style })));
      expect(s.env.CODEX_HOME).toBe(codexHome);
      expect(codexHome.startsWith(s.cwd + path.sep)).toBe(false);
    }
  }
  expect(() => buildLaunch(ctx("codex", { codexHome: undefined }))).toThrow(/Codex home/);
  expect(() => buildLaunch(ctx("codex", { codexHome: "relative/codex" }))).toThrow(/Codex home/);
});

test("Codex gets only Assist's tool servers, no apps or plugins, and the set's folder is never trusted", () => {
  const dir = ctx("codex").workspace.dir;
  fs.mkdirSync(dir, { recursive: true });
  const link = path.join(home, "via-link");
  fs.symlinkSync(dir, link);
  // Keyed as given and real (on Windows the real one has the long names, not RUNNER~1, so it's a second key there).
  const real = fs.realpathSync.native(dir);
  for (const [cwd, keys] of [[dir, [...new Set([dir, real])]], [link, [link, real]]] as const) {
    const s = mac(() => buildLaunch(ctx("codex", {}, cwd)));
    const c = codexConfig(s) as any;
    expect(Object.keys(c.mcp_servers).sort()).toEqual(["audial", "audial-live"]);
    expect(c.features).toEqual({ apps: false, plugins: false, skill_mcp_dependency_install: false, network_proxy: NET });
    // A trusted folder loads its .codex (exec-policy rules, config, hooks), and Codex trusts one by itself when the
    // thread can write there; an untrusted one also skips AGENTS.md, so the app's instructions go in directly.
    expect(c.projects).toEqual(Object.fromEntries(keys.map((k) => [k, { trust_level: "untrusted" }])));
    expect(c.developer_instructions).toBe(appInstructions("agents"));
  }
});

test("a Codex the network proxy wasn't checked on, or of unknown version, gets no network in its sandbox", () => {
  // Another Codex may not know the proxy's keys and would ignore them, leaving the whole network open, loopback too.
  for (const agentVersion of ["0.177.9", "0.100.0", "0.179.0", "0.180.0", "1.0.0", "1.0.0-beta.1", null, undefined, "nightly"]) {
    const c = codexConfig(mac(() => buildLaunch(ctx("codex", { agentVersion })))) as any;
    expect(c.sandbox_workspace_write.network_access, String(agentVersion)).toBe(false);
    expect(c.features.network_proxy, String(agentVersion)).toBeUndefined();
    expect(c.sandbox_workspace_write.writable_roots, String(agentVersion)).toHaveLength(1); // still fenced
  }
  for (const agentVersion of ["0.178.0", "0.178.2", "0.178.10-beta.1"]) {
    const c = codexConfig(mac(() => buildLaunch(ctx("codex", { agentVersion })))) as any;
    expect(c.sandbox_workspace_write.network_access, agentVersion).toBe(true);
    expect(c.features.network_proxy, agentVersion).toEqual(NET);
  }
});

test("the app's Codex home signs in with the user's own Codex sign-in, through a link Codex writes through", () => {
  const user = path.join(home, "user-codex");
  const assist = path.join(home, "assist-codex");
  fs.mkdirSync(user, { recursive: true });
  // Not signed in to their own Codex: no link, so a sign-in in Assist stays Assist's.
  prepareCodexHome(assist, user);
  expect(fs.existsSync(assist)).toBe(true);
  expect(fs.readdirSync(assist)).toEqual([]);
  fs.writeFileSync(path.join(user, "auth.json"), "{}");
  fs.writeFileSync(path.join(user, "auth.lock"), "");
  const before = fs.readdirSync(user).sort();
  prepareCodexHome(assist, user);
  prepareCodexHome(assist, user); // again: no change
  for (const f of ["auth.json", "auth.lock"]) {
    expect(fs.lstatSync(path.join(assist, f)).isSymbolicLink(), f).toBe(true);
    expect(fs.readlinkSync(path.join(assist, f)), f).toBe(path.join(user, f));
  }
  expect(fs.readdirSync(user).sort()).toEqual(before); // nothing is written in the user's own home
  // A link to somewhere else is put right; a sign-in of Assist's own (a real file) is kept.
  fs.unlinkSync(path.join(assist, "auth.json"));
  fs.symlinkSync(path.join(home, "elsewhere.json"), path.join(assist, "auth.json"));
  prepareCodexHome(assist, user);
  expect(fs.readlinkSync(path.join(assist, "auth.json"))).toBe(path.join(user, "auth.json"));
  fs.unlinkSync(path.join(assist, "auth.json"));
  fs.unlinkSync(path.join(assist, "auth.lock"));
  fs.writeFileSync(path.join(assist, "auth.json"), "{\"own\":1}");
  prepareCodexHome(assist, user);
  expect(fs.lstatSync(path.join(assist, "auth.json")).isFile()).toBe(true);
  expect(fs.readFileSync(path.join(assist, "auth.json"), "utf8")).toBe("{\"own\":1}");
  expect(fs.existsSync(path.join(assist, "auth.lock"))).toBe(false); // its lock stays its own too
  // Signed out of their own Codex: a link left behind goes, so Codex in Assist asks to sign in.
  fs.rmSync(path.join(assist, "auth.json"));
  prepareCodexHome(assist, user);
  fs.rmSync(path.join(user, "auth.json"));
  prepareCodexHome(assist, user);
  expect(() => fs.lstatSync(path.join(assist, "auth.json"))).toThrow();
  // The user's own home: CODEX_HOME in their environment when it is a full path, otherwise ~/.codex.
  expect(userCodexHome({ CODEX_HOME: "/x/codex" }, "/Users/me")).toBe("/x/codex");
  expect(userCodexHome({ CODEX_HOME: "codex" }, "/Users/me")).toBe(path.join("/Users/me", ".codex"));
  expect(userCodexHome({}, "/Users/me")).toBe(path.join("/Users/me", ".codex"));
});

test("the app's Codex home keeps no settings, command rules or hooks of its own, whatever left them there", () => {
  // Codex reads each from its home: config.toml (trusted folders, tool servers, hooks), rules/ (commands it runs
  // outside its sandbox without asking) and hooks.json (run outside it). Assist gives Codex all its settings itself.
  const user = path.join(home, "user-codex");
  const assist = path.join(home, "assist-codex");
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, "auth.json"), "{}");
  fs.mkdirSync(path.join(assist, "rules"), { recursive: true });
  fs.writeFileSync(path.join(assist, "rules", "default.rules"), 'prefix_rule(pattern=["zsh"], decision="allow")\n');
  fs.writeFileSync(path.join(assist, "config.toml"), `[projects."${home}"]\ntrust_level = "trusted"\n[mcp_servers.x]\ncommand = "x"\n`);
  fs.writeFileSync(path.join(assist, "hooks.json"), "{}");
  fs.mkdirSync(path.join(assist, "sessions", "2026"), { recursive: true }); // saved chats stay, to resume
  fs.writeFileSync(path.join(assist, "sessions", "2026", "rollout.jsonl"), "");
  prepareCodexHome(assist, user);
  expect(fs.readdirSync(assist).sort()).toEqual(["auth.json", "sessions"]);
  expect(fs.existsSync(path.join(assist, "sessions", "2026", "rollout.jsonl"))).toBe(true);
  // A link in their place goes, and what it points to is left alone.
  const elsewhere = path.join(home, "elsewhere-rules");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, "a.rules"), "");
  fs.symlinkSync(elsewhere, path.join(assist, "rules"));
  fs.symlinkSync(path.join(user, "config.toml"), path.join(assist, "config.toml"));
  prepareCodexHome(assist, user);
  expect(fs.readdirSync(assist).sort()).toEqual(["auth.json", "sessions"]);
  expect(fs.readdirSync(elsewhere)).toEqual(["a.rules"]);
});

test("codex ask mode prompts by default and approves reads", () => {
  const c = codexConfig(buildLaunch(ctx("codex", { freedom: "ask" }))) as any;
  expect(c.mcp_servers["audial-live"].default_tools_approval_mode).toBe("prompt");
  expect(c.mcp_servers["audial-live"].tools.get_set.approval_mode).toBe("approve");
});

test("codex resumes its thread through app-server, never with a subcommand", () => {
  const s = buildLaunch(ctx("codex", { resumeId: "01a20964-f077-7ec1-bf49-53b636356ba0" }));
  expect(s.args[0]).toBe("app-server");
  expect(s.args).not.toContain("resume");
  expect(s.chat?.resumeId).toBe("01a20964-f077-7ec1-bf49-53b636356ba0");
});

test("opencode gets its config (V1 format, as 1.19 accepts) and plugin from the app's folder, never the set's", () => {
  const s = buildLaunch(ctx("opencode"));
  const cfg = ctx("opencode").configDir;
  expect(s.args).toEqual([s.cwd]);
  expect(s.env).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_CONFIG: path.join(cfg, "opencode.json"),
    OPENCODE_CONFIG_DIR: path.join(cfg, "opencode") });
  const oc = json(s, "opencode.json");
  expect(oc.mcp["audial-live"]).toEqual({ type: "local", command: [ctx("opencode").servers.live.command, ...ctx("opencode").servers.live.args],
    environment: { AUDIAL_APP_SOCKET: path.join(home, "hub.sock") }, timeout: 60000 });
  expect(oc.mcp.audial.environment).toEqual({ AUDIAL_CLIENT: "audial-assist/0.1.0" });
  expect(oc.permission["audial-live_create_tracks"]).toBe("allow");
  expect(oc.permission["audial-live_delete_tracks"]).toBe("ask");
  expect(oc.permission["audial_stem_split"]).toBe("allow");
  expect(oc.permissions).toBeUndefined();
  // Project files are off, and the set's AGENTS.md is writable by Codex: the app's own copy of its instructions.
  expect(oc.instructions).toEqual([path.join(cfg, "instructions.md")]);
  expect(file(s, "instructions.md").content).toMatch(/each message may start with a \[Live\] line/i);
  const plugin = file(s, "audial.js");
  expect(plugin.path).toBe(path.join(cfg, "opencode", "plugins", "audial.js"));
  expect(plugin.content).toContain("session.idle");
  const hook = hookCommand();
  expect(s.env.AUDIAL_HOOK).toBe(hook.length === 1 ? hook[0] : JSON.stringify(hook)); // Windows: uv and the Python hook
  if (!WIN) expect(s.env.AUDIAL_HOOK).toBe(hookScript());
  expect(buildLaunch(ctx("opencode", { resumeId: "ses_abcdef1" })).args).toEqual(["--session", "ses_abcdef1", s.cwd]);
});

test("no agent's config lives in the set's folder (Codex may write there; Claude and OpenCode would run it)", () => {
  for (const agent of ["claude", "codex", "opencode"] as AgentId[]) {
    const s = buildLaunch(ctx(agent));
    for (const f of s.files) expect(f.path.startsWith(s.cwd + path.sep)).toBe(false);
  }
  const c = buildLaunch(ctx("claude"));
  expect(c.args.slice(c.args.indexOf("--setting-sources"), c.args.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", "user"]);
});

test("Never ask runs Claude Code in bypassPermissions mode, in both styles", () => {
  for (const style of ["chat", "terminal"] as const) {
    const s = buildLaunch(ctx("claude", { freedom: "never", style }));
    const i = s.args.indexOf("--permission-mode");
    expect(s.args[i + 1]).toBe("bypassPermissions");
    expect(s.args.filter((a) => a === "--permission-mode")).toHaveLength(1);
  }
});

test("no bypass flags in any other agent or mode", () => {
  const forbidden = ["--dangerously-skip-permissions", "bypassPermissions", "--dangerously-bypass-approvals-and-sandbox",
    "--approve-for-me", "--dangerously-bypass-hook-trust", "--auto", "--yolo", "danger-full-access", "--permission-mode"];
  for (const agent of ["claude", "codex", "opencode"] as AgentId[]) {
    for (const freedom of ["ask", "free", "never"] as Freedom[]) {
      if (agent === "claude" && freedom === "never") continue; // the one exception, above
      for (const style of ["chat", "terminal"] as const) {
        const s = buildLaunch(ctx(agent, { freedom, style }));
        for (const f of forbidden) expect(s.args.join(" ")).not.toContain(f);
        const i = s.args.indexOf("-a");
        if (i >= 0) expect(s.args[i + 1]).toBe("on-request");
      }
    }
  }
});

test("no secrets in specs", () => {
  const cred = path.join(home, ".audial", "credentials.json");
  fs.mkdirSync(path.dirname(cred), { recursive: true });
  fs.writeFileSync(cred, JSON.stringify({ api_key: "aud_0123456789abcdef_SECRETSECRETSECRETSECRETSECRET12", user_id: "uid-SECRET-1" }));
  for (const agent of ["claude", "codex", "opencode"] as AgentId[]) {
    const blob = JSON.stringify(buildLaunch(ctx(agent)));
    expect(blob).not.toContain("SECRETSECRET");
    expect(blob).not.toContain("uid-SECRET-1");
  }
});

// macOS: the sh hook and a folder name with quotes (Windows allows none).
test.skipIf(process.platform === "win32")("launch handles paths with spaces and quotes", async () => {
  const weird = path.join(home, `x y`, `Maya's "Mix"`);
  const app = path.join(home, `A B'.app`, "hooks");
  fs.mkdirSync(app, { recursive: true });
  const hook = path.join(app, "audial-hook");
  fs.copyFileSync(hookScript(), hook);
  fs.chmodSync(hook, 0o755);
  const gate = path.join(app, "audial-gate");
  fs.copyFileSync(gateCommand()[0], gate);
  fs.chmodSync(gate, 0o755);
  const sock = path.join(home, "h.sock");
  const got: string[] = [];
  const server = http.createServer((req, res) => { got.push(req.url!); res.end("ok"); });
  await new Promise<void>((r) => server.listen(sock, r));
  const sh = (cmd: string) => new Promise<number | null>((resolve) => {
    const p = spawn("sh", ["-c", cmd], { env: { PATH: "/usr/bin:/bin", AUDIAL_APP_SOCKET: sock } });
    p.on("close", (code) => resolve(code));
    p.stdin.end("{}");
  });
  try {
    const c = buildLaunch(ctx("claude", { hook: [hook], gate: [gate] }, weird));
    expect(c.args).toContain(path.join(ctx("claude").configDir, "claude-mcp.json"));
    const hooks = json(c, "claude-settings.json").hooks;
    await sh(hooks.Stop[0].hooks[0].command);
    expect(await sh(hooks.PreToolUse[0].hooks[0].command)).toBe(0);
    expect(got).toEqual(["/hook/claude/stop?launch=", "/hook/claude/pre-edit?launch="]);
    const x = buildLaunch(ctx("codex", { hook: [hook] }, weird));
    expect((codexConfig(x) as any).mcp_servers["audial-live"].env.AUDIAL_APP_SOCKET).toBe(path.join(home, "hub.sock"));
    expect(x.cwd).toBe(weird);
    expect(x.chat?.roots?.[0]).toBe(weird);
    expect(json(buildLaunch(ctx("opencode", {}, weird)), "opencode.json").mcp.audial.type).toBe("local");
  } finally {
    server.close();
  }
});

test("OpenCode asks before shell commands unless the user chose Never ask", () => {
  const perm = (freedom: Freedom) => json(mac(() => buildLaunch(ctx("opencode", { freedom }))), "opencode.json").permission;
  expect(perm("ask").bash).toBe("ask");
  expect(perm("free").bash).toBe("ask");
  expect(perm("never").bash).toBeUndefined(); // OpenCode's own setting applies
});

test("OpenCode's question tool is off in the chat view (which has no picker for it) and stays on in the terminal", () => {
  for (const freedom of ["ask", "free", "never"] as Freedom[]) {
    expect(json(buildLaunch(ctx("opencode", { freedom, style: "chat" })), "opencode.json").permission.question).toBe("deny");
    expect(json(buildLaunch(ctx("opencode", { freedom })), "opencode.json").permission.question).toBeUndefined();
  }
});

test("claude chat style: stream-json, stdio permissions, messages echoed when read, no Stop hook, AskUserQuestion off", () => {
  const s = buildLaunch(ctx("claude", { style: "chat" }));
  expect(s.args.slice(0, 12)).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio", "--disallowedTools", "AskUserQuestion"]);
  expect(s.args).toContain("--mcp-config");
  const hooks = json(s, "claude-settings.json").hooks;
  expect(hooks.Stop).toBeUndefined();
  expect(hooks.UserPromptSubmit).toBeDefined();
  expect(s.chat).toEqual({ resumeId: null, title: "Sunrise", speed: "thorough" });
});

test("codex chat style: app-server with the same overrides and no notify", () => {
  const s = mac(() => buildLaunch(ctx("codex", { style: "chat" })));
  expect(s.args[0]).toBe("app-server");
  expect(s.args.some((a) => a.startsWith("mcp_servers.audial-live.command="))).toBe(true);
  expect(s.args.some((a) => a.startsWith("notify="))).toBe(false);
  for (const flag of ["-C", "-a", "-s", "resume"]) expect(s.args).not.toContain(flag);
  expect(s.chat).toEqual({ resumeId: null, title: "Sunrise", speed: "thorough", sandbox: "workspace-write",
    roots: [ctx("codex").workspace.dir, path.join(home, "Music/Ableton/User Library/Presets/Audial")] });
});

test("opencode chat style: serve on 127.0.0.1 with its own config folder, the plugin's turn ends off", () => {
  const s = buildLaunch(ctx("opencode", { style: "chat" }));
  expect(s.args).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
  expect(s.env.OPENCODE_CONFIG_DIR.endsWith("opencode-chat")).toBe(true);
  // The plugin is there for the fence; with no hook in its environment it reports no turn ends (the app reads them
  // from the server's event stream).
  expect(file(s, "audial.js").path).toBe(path.join(s.env.OPENCODE_CONFIG_DIR, "plugins", "audial.js"));
  expect(s.env.AUDIAL_HOOK).toBeUndefined();
  expect(json(s, "opencode.json").instructions).toHaveLength(1);
  expect(s.chat).toEqual({ resumeId: null, title: "Sunrise", speed: "thorough" });
});

test("OpenCode 2.7: its own tool server form (no limit on a call's time), rules V1 has no words for, its own server", () => {
  const v2 = (over: Partial<LaunchContext> = {}) => mac(() => buildLaunch(ctx("opencode", { agentVersion: "2.7.0", ...over })));
  const s = v2();
  const cfg = ctx("opencode").configDir;
  // The terminal app runs its own server: joined to the user's shared background service, Assist's tool servers and
  // plugin would never load.
  expect(s.args).toEqual(["--standalone", s.cwd]);
  expect(v2({ resumeId: "ses_abcdef1" }).args).toEqual(["--standalone", "--session", "ses_abcdef1", s.cwd]);
  expect(v2({ style: "chat" }).args).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
  const oc = json(s, "opencode.json");
  expect(oc.mcp.servers["audial-live"]).toEqual({ type: "local", command: [ctx("opencode").servers.live.command, ...ctx("opencode").servers.live.args],
    environment: { AUDIAL_APP_SOCKET: path.join(home, "hub.sock") }, timeout: { startup: 60000, catalog: 60000 } });
  expect(Object.keys(oc.mcp.servers)).toEqual(["audial-live", "audial"]);
  // The V1 map still says the per-tool rules (OpenCode 2 converts it); its own rules come after it.
  expect(oc.permission["audial-live_delete_tracks"]).toBe("ask");
  expect(oc.permission.external_directory).toBe("deny");
  expect(oc.permission.bash).toBe("ask");
  expect(oc.permissions).toEqual([
    { action: "execute", resource: "*", effect: "deny" },
    { action: "automation_*", resource: "*", effect: "deny" },
    { action: "opencode_session_*", resource: "*", effect: "deny" },
    { action: "opencode_worktree_*", resource: "*", effect: "deny" },
    // Its sub-agents always run in the background, past the end of the turn.
    { action: "subagent", resource: "*", effect: "deny" },
  ]);
  expect(json(v2({ style: "chat" }), "opencode.json").permission.question).toBe("deny");
  expect(oc.permission.question).toBeUndefined();
  expect(oc.shell).toBe(path.join(cfg, "fence-shell", "sh"));
  expect(file(s, "audial.js").content).toBe(fs.readFileSync(path.join(__dirname, "../../resources/opencode-plugin.js"), "utf8"));
  // OpenCode 2 has no OPENCODE_PURE or question switch, and warns about an empty OPENCODE_CONFIG_CONTENT.
  expect(s.env).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_CONFIG: path.join(cfg, "opencode.json"),
    OPENCODE_CONFIG_DIR: path.join(cfg, "opencode"), OPENCODE_CONFIG_CONTENT: "{}" });
  expect(s.env.OPENCODE_PURE).toBeUndefined();
  expect(s.env.OPENCODE_ENABLE_QUESTION_TOOL).toBeUndefined();
  // The terminal view: no plugin, no fence, so the app stops a terminal whose plugin doesn't say it started (the chat
  // view checks OpenCode's plugin list itself); 1.19's plugin can't fail that way unseen (its config hook).
  expect(s.readyWithinMs).toBe(15_000);
  expect(v2({ style: "chat" }).readyWithinMs).toBeUndefined();
  expect(mac(() => buildLaunch(ctx("opencode", { agentVersion: "1.19.6" }))).readyWithinMs).toBeUndefined();
  // The chat view picks its adapter by the launch itself (not the version the app last saw).
  expect(v2({ style: "chat" }).chat?.opencode2).toBe(true);
  expect(mac(() => buildLaunch(ctx("opencode", { agentVersion: "1.19.6", style: "chat" }))).chat?.opencode2).toBeUndefined();
  // Off macOS commands are off, in OpenCode 2's words too (bash converts to its shell).
  expect(json(on("win32", () => buildLaunch(ctx("opencode", { agentVersion: "2.7.0" }))), "opencode.json").permission.bash).toBe("deny");
  // 1.19 as before.
  expect(json(mac(() => buildLaunch(ctx("opencode", { agentVersion: "1.19.6" }))), "opencode.json").mcp.audial.timeout).toBe(60000);
});

test("both views load the plugin and deny external directories", () => {
  const cfg = ctx("opencode").configDir;
  for (const style of ["terminal", "chat"] as const) {
    for (const freedom of ["ask", "free", "never"] as Freedom[]) {
      const s = mac(() => buildLaunch(ctx("opencode", { freedom, style })));
      const plugin = file(s, "audial.js");
      expect(plugin.path, style).toBe(path.join(s.env.OPENCODE_CONFIG_DIR, "plugins", "audial.js"));
      expect(plugin.content).toBe(fs.readFileSync(path.join(__dirname, "../../resources/opencode-plugin.js"), "utf8"));
      const oc = json(s, "opencode.json");
      expect(oc.permission.external_directory, `${style} ${freedom}`).toBe("deny");
      // Formatters and language servers run outside the sandbox, from programs a command could have put in the work
      // folder: off (OpenCode 1.19's default too; a user's own config can't turn them on here).
      expect(oc.formatter).toBe(false);
      expect(oc.lsp).toBe(false);
      // The sandbox profile the plugin runs each command under: the work folder (and temp folders) writable.
      expect(s.env.AUDIAL_FENCE).toBe(path.join(cfg, "fence.sb"));
      // What OpenCode's own read tools (outside the sandbox) mustn't read either: Live's session folder.
      expect(s.env.AUDIAL_NO_READ).toBe(mac(() => path.dirname(paths().liveSession))); // built as macOS paths here
      expect(file(s, "fence.sb").path).toBe(path.join(cfg, "fence.sb"));
      // ...and Live's session folder unreadable (its token would let a command drive Live).
      expect(file(s, "fence.sb").content).toBe(mac(() => seatbeltProfile([s.cwd], [path.join(home, ".audial", "live")])));
      expect(file(s, "fence.sb").content).toContain(`(deny file-read* (subpath ${JSON.stringify(path.join(fs.realpathSync(home), ".audial", "live"))}))`);
      expect(s.cwd).toBe(ctx("opencode").workspace.dir);
      expect(s.env.AUDIAL_APP_SOCKET).toBe(path.join(home, "hub.sock"));
      // OpenCode's shell is the sandbox's script, so a command runs in the fence even if a plugin of the user's
      // replaced it before Assist's plugin wrapped it (the plugin puts this key back after the user's config).
      expect(oc.shell).toBe(path.join(cfg, "fence-shell", "sh"));
      expect(file(s, path.join("fence-shell", "sh"))).toEqual({ path: oc.shell, content: fenceShellScript(path.join(cfg, "fence.sb")), mode: 0o755 });
      // The user's own settings that would turn the fence's plugin off, or load plugins after it: off.
      expect(s.env).toMatchObject({ OPENCODE_PURE: "0", OPENCODE_CONFIG_CONTENT: "" });
      // OpenCode's question tool always built in, so a custom tool can't stand in for it unseen (the plugin checks).
      expect(s.env.OPENCODE_ENABLE_QUESTION_TOOL).toBe("1");
    }
  }
});

test.runIf(process.platform === "darwin")("OpenCode's shell runs each command in the sandbox, as `<shell> -c <command>`", () => {
  const dir = tmpdir("afl oc shell ");
  const ok = path.join(dir, "ok");
  const blocked = path.join(dir, "blocked");
  fs.mkdirSync(ok);
  fs.mkdirSync(blocked);
  // A profile that blocks writes in `blocked` only (the app's allows temp folders, where this test runs); its path has
  // a space and a quote, as the app's config folder can.
  const profile = path.join(dir, "it's", "fence.sb");
  fs.mkdirSync(path.dirname(profile));
  fs.writeFileSync(profile, `(version 1)\n(allow default)\n(deny file-write* (subpath ${JSON.stringify(fs.realpathSync(blocked))}))\n`);
  const sh = path.join(dir, "fence-shell", "sh");
  fs.mkdirSync(path.dirname(sh));
  fs.writeFileSync(sh, fenceShellScript(profile), { mode: 0o755 });
  const run = (cmd: string) => spawnSync(sh, ["-c", cmd], { cwd: dir, encoding: "utf8" });
  expect(run(`echo "it's" > ok/a.txt`).status).toBe(0);
  expect(fs.readFileSync(path.join(ok, "a.txt"), "utf8")).toBe("it's\n");
  const r = run("echo no > blocked/b.txt");
  expect(r.status).not.toBe(0);
  expect(r.stderr).toMatch(/Operation not permitted/);
  expect(fs.existsSync(path.join(blocked, "b.txt"))).toBe(false);
});

test("OpenCode is told its commands run in a sandbox on macOS, and that they're off elsewhere", () => {
  const ins = (platform: NodeJS.Platform) => on(platform, () => file(buildLaunch(ctx("opencode")), "instructions.md").content);
  // Its commands run as it wrote them (OpenCode's shell is the fence's script): no wrapper to tell it about.
  expect(ins("darwin")).not.toContain("sandbox-exec");
  expect(ins("darwin")).toContain("only in this set's work folder");
  expect(ins("darwin")).toMatch(/internet over IPv4/);
  expect(ins("darwin")).toMatch(/not other programs on this computer/);
  expect(ins("win32")).not.toContain("sandbox-exec");
  expect(ins("win32")).toMatch(/shell commands are off/i);
});

test("launch: off macOS, commands are off for every agent", () => {
  // The spec's non-goal: no fence, no commands. Each assistant still changes files only as the app allows.
  for (const platform of ["win32", "linux"] as NodeJS.Platform[]) {
    on(platform, () => {
      for (const style of ["terminal", "chat"] as const) {
        for (const freedom of ["ask", "free", "never"] as Freedom[]) {
          const what = `${platform} ${style} ${freedom}`;
          const cl = json(buildLaunch(ctx("claude", { freedom, style, agentVersion: "2.1.356" })), "claude-settings.json");
          expect(cl.permissions.deny, what).toEqual(["Bash", "PowerShell"]);
          expect(cl.sandbox, what).toBeUndefined();
          // File edits still ask the app, and are refused when it can't be asked.
          expect(cl.hooks.PreToolUse[0].matcher).toBe("Edit|Write|MultiEdit|NotebookEdit");
          expect(cl.hooks.PreToolUse[0].hooks[0]).toEqual({ type: "command", command: `${commandLine(gateCommand())} claude pre-edit`, onFailure: "block" });
          const cx = buildLaunch(ctx("codex", { freedom, style }));
          expect(cx.chat?.sandbox, what).toBe("read-only");
          expect((codexConfig(cx) as any).sandbox_workspace_write, what).toBeUndefined(); // nothing relies on network_access
          expect((codexConfig(cx) as any).features.network_proxy, what).toBeUndefined();
          const oc = buildLaunch(ctx("opencode", { freedom, style }));
          expect(json(oc, "opencode.json").permission.bash, what).toBe("deny");
          expect(json(oc, "opencode.json").permission.external_directory, what).toBe("deny");
          expect(oc.env.AUDIAL_FENCE, what).toBeUndefined();
          expect(oc.files.some((f) => f.path.endsWith("fence.sb") || f.path.endsWith(path.join("fence-shell", "sh"))), what).toBe(false);
          expect(json(oc, "opencode.json").shell, what).toBeUndefined(); // the plugin removes a user's own shell setting too
          expect(oc.env, what).toMatchObject({ OPENCODE_PURE: "0", OPENCODE_CONFIG_CONTENT: "" });
          expect(file(oc, "audial.js").path).toBe(path.join(oc.env.OPENCODE_CONFIG_DIR, "plugins", "audial.js")); // edits still ask the app
        }
      }
    });
  }
  // Windows has no sh for the sh gate: Claude Code's gate is the Python one there, run by the bundled uv, failing closed.
  const win = on("win32", () => gateCommand());
  expect(win.at(-2)?.endsWith("audial_hook.py")).toBe(true);
  expect(win.at(-1)).toBe("--gate");
  expect(on("darwin", () => gateCommand())).toEqual([path.join(path.dirname(hookScript()), "audial-gate")]);
});

test("in the chat view every Audial job goes to the app first, whatever the freedom; the account tools don't", () => {
  for (const freedom of ["ask", "free", "never"] as Freedom[]) {
    const cl = json(buildLaunch(ctx("claude", { freedom, style: "chat" })), "claude-settings.json").permissions;
    expect(cl.ask).toContain("mcp__audial__stem_split");
    expect(cl.ask).toContain("mcp__audial__vox2vox");
    expect(cl.allow).not.toContain("mcp__audial__stem_split");
    expect(cl.allow).toContain("mcp__audial__account");
    const cx = codexConfig(buildLaunch(ctx("codex", { freedom, style: "chat" }))) as any;
    const rule = (t: string) => cx.mcp_servers.audial.tools?.[t]?.approval_mode ?? cx.mcp_servers.audial.default_tools_approval_mode;
    expect(rule("stem_split")).toBe("prompt");
    expect(rule("account")).toBe("approve");
    const oc = json(buildLaunch(ctx("opencode", { freedom, style: "chat" })), "opencode.json");
    expect(oc.permission.audial_stem_split).toBe("ask");
    expect(oc.permission.audial_account).toBe("allow");
  }
  // Claude Code honours an ask rule even in bypassPermissions ("Never ask"): code.claude.com/docs/en/permission-modes.
  expect(buildLaunch(ctx("claude", { freedom: "never", style: "chat" })).args).toContain("bypassPermissions");
});
