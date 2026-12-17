import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { AgentId, Freedom, LaunchContext, LaunchSpec } from "../../src/shared/types";
import { buildLaunch } from "../../src/main/agents/launch";
import { approvalFor } from "../../src/main/agents/permissions";
import { hookCommand, hookScript, loadManifest, mcpServers } from "../../src/main/mcp/servers";
import { rulePath } from "../../src/main/agents/claude";
import { commandLine } from "../../src/main/agents/quote";
import { tmpdir, WIN } from "./helpers";

const U = "11111111-2222-4333-8444-555555555555";
let home: string;
beforeEach(() => { home = tmpdir(); process.env.AUDIAL_TEST_HOME = home; });
afterEach(() => { delete process.env.AUDIAL_TEST_HOME; });

function ctx(agent: AgentId, over: Partial<LaunchContext> = {}, dir = path.join(home, "Sessions", "abc123")): LaunchContext {
  return {
    agent, agentPath: `/usr/local/bin/${agent}`, freedom: "free", resumeId: null, newSessionId: agent === "claude" ? U : null,
    workspace: { id: "abc123", dir, exportsDir: path.join(dir, "exports"), state: { setId: "abc123", name: "Sunrise", chats: {} } },
    servers: mcpServers(path.join(home, "hub.sock"), "0.1.0"), manifest: loadManifest(), hook: hookCommand(),
    appSocket: path.join(home, "hub.sock"), presetsDir: path.join(home, "Music/Ableton/User Library/Presets"),
    configDir: path.join(home, "Library/Application Support/Audial Assist/agents/abc123"), ...over,
  };
}
const file = (s: LaunchSpec, name: string) => s.files.find((f) => f.path.endsWith(name))!;
const json = (s: LaunchSpec, name: string) => JSON.parse(file(s, name).content);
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

test("codex overrides parse as TOML and set servers, approvals and notify", () => {
  const s = buildLaunch(ctx("codex"));
  expect(s.args.slice(0, 7)).toEqual(["-C", s.cwd, "-a", "on-request", "-s", "workspace-write", "-c"]);
  const c = codexConfig(s) as any;
  expect(c.mcp_servers["audial-live"].command).toBe(mcpServers("x", "0").live.command);
  expect(c.mcp_servers["audial-live"].args).toEqual(ctx("codex").servers.live.args);
  expect(c.mcp_servers["audial-live"].env).toEqual({ AUDIAL_APP_SOCKET: path.join(home, "hub.sock") });
  expect(c.mcp_servers["audial-live"].default_tools_approval_mode).toBe("approve");
  expect(c.mcp_servers["audial-live"].tools.delete_tracks.approval_mode).toBe("prompt");
  expect(c.mcp_servers["audial-live"].tools.create_tracks).toBeUndefined();
  expect(c.mcp_servers.audial.env).toEqual({ AUDIAL_CLIENT: "audial-assist/0.1.0" });
  expect(c.notify).toEqual([...hookCommand(), "codex", "turn-end"]);
  expect(c.sandbox_workspace_write.writable_roots).toEqual([path.join(home, "Music/Ableton/User Library/Presets")]);
});

test("codex ask mode prompts by default and approves reads", () => {
  const c = codexConfig(buildLaunch(ctx("codex", { freedom: "ask" }))) as any;
  expect(c.mcp_servers["audial-live"].default_tools_approval_mode).toBe("prompt");
  expect(c.mcp_servers["audial-live"].tools.get_set.approval_mode).toBe("approve");
});

test("codex resume puts the subcommand first", () => {
  const s = buildLaunch(ctx("codex", { resumeId: "01a20964-f077-7ec1-bf49-53b636356ba0" }));
  expect(s.args.slice(0, 3)).toEqual(["resume", "01a20964-f077-7ec1-bf49-53b636356ba0", "-C"]);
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
  const sock = path.join(home, "h.sock");
  const got: string[] = [];
  const server = http.createServer((req, res) => { got.push(req.url!); res.end("ok"); });
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    const c = buildLaunch(ctx("claude", { hook: [hook] }, weird));
    expect(c.args).toContain(path.join(ctx("claude").configDir, "claude-mcp.json"));
    const cmd = json(c, "claude-settings.json").hooks.Stop[0].hooks[0].command;
    await new Promise<void>((resolve) => {
      const p = spawn("sh", ["-c", cmd], { env: { PATH: "/usr/bin:/bin", AUDIAL_APP_SOCKET: sock } });
      p.on("close", () => resolve());
      p.stdin.end("{}");
    });
    expect(got).toEqual(["/hook/claude/stop?launch="]);
    const x = codexConfig(buildLaunch(ctx("codex", { hook: [hook] }, weird))) as any;
    expect(x.notify[0]).toBe(hook);
    expect(buildLaunch(ctx("codex", {}, weird)).args[1]).toBe(weird);
    expect(json(buildLaunch(ctx("opencode", {}, weird)), "opencode.json").mcp.audial.type).toBe("local");
  } finally {
    server.close();
  }
});

test("OpenCode asks before shell commands unless the user chose Never ask", () => {
  const perm = (freedom: Freedom) => json(buildLaunch(ctx("opencode", { freedom })), "opencode.json").permission;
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
  const s = buildLaunch(ctx("codex", { style: "chat" }));
  expect(s.args[0]).toBe("app-server");
  expect(s.args.some((a) => a.startsWith("mcp_servers.audial-live.command="))).toBe(true);
  expect(s.args.some((a) => a.startsWith("notify="))).toBe(false);
  for (const flag of ["-C", "-a", "-s", "resume"]) expect(s.args).not.toContain(flag);
  expect(s.chat).toEqual({ resumeId: null, title: "Sunrise", speed: "thorough" });
});

test("opencode chat style: serve on 127.0.0.1 with a config folder without the plugin", () => {
  const s = buildLaunch(ctx("opencode", { style: "chat" }));
  expect(s.args).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
  expect(s.files.some((f) => f.path.endsWith("plugins/audial.js"))).toBe(false);
  expect(s.env.OPENCODE_CONFIG_DIR.endsWith("opencode-chat")).toBe(true);
  expect(json(s, "opencode.json").instructions).toHaveLength(1);
  expect(s.chat).toEqual({ resumeId: null, title: "Sunrise", speed: "thorough" });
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
