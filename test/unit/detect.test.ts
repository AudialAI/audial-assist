import path from "node:path";
import fs from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { detectAgents, signInArgs } from "../../src/main/agents/detect";
import { installCommand } from "../../src/main/agents/install";
import { loginShellEnv, resetShellEnvCache } from "../../src/main/shellenv";
import { cmdPath, fakeAgents, pathOf, script, SYS_PATH, tmpdir, WIN } from "./helpers";

beforeEach(() => resetShellEnvCache());

test("detect finds fake agents, versions and sign-in", async () => {
  const bin = fakeAgents(tmpdir());
  const agents = await detectAgents({ PATH: pathOf(bin), HOME: tmpdir() });
  expect(agents).toEqual([
    { id: "claude", path: cmdPath(bin, "claude"), version: "2.1.330", signedIn: true },
    { id: "codex", path: cmdPath(bin, "codex"), version: "0.153.4", signedIn: true },
    { id: "opencode", path: cmdPath(bin, "opencode"), version: "1.19.3", signedIn: true },
  ]);
});

test("signed out agents report false", async () => {
  const bin = fakeAgents(tmpdir(), false);
  const agents = await detectAgents({ PATH: pathOf(bin), HOME: tmpdir() });
  expect(agents.map((a) => a.signedIn)).toEqual([false, false, false]);
});

test("signedIn null when the status command fails", async () => {
  const bin = tmpdir();
  script(bin, "claude", `case "$1" in --version) echo "2.1.0";; *) echo "boom" >&2; exit 3;; esac`);
  const [claude] = await detectAgents({ PATH: pathOf(bin), HOME: tmpdir() });
  expect(claude).toMatchObject({ path: cmdPath(bin, "claude"), version: "2.1.0", signedIn: null });
});

test("missing agents report no path", async () => {
  const agents = await detectAgents({ PATH: SYS_PATH, HOME: tmpdir() });
  expect(agents.every((a) => a.path === null && a.version === null && a.signedIn === null)).toBe(true);
});

// macOS: the login shell's environment and Homebrew (Windows: windows.test.ts).
test.skipIf(WIN)("detect resolves agents through the login shell PATH", async () => {
  const bin = fakeAgents(tmpdir());
  const shell = script(tmpdir(), "fakeshell", `echo "welcome noise"; printf '__AFL_ENV__'; printf 'PATH=${bin}:/usr/bin:/bin\\000HOME=/x\\000'`);
  const env = await loginShellEnv({ shell, baseEnv: { PATH: "/usr/bin:/bin", HOME: tmpdir() } });
  expect(env.PATH.startsWith(`${bin}:/usr/bin:/bin`)).toBe(true);
  const agents = await detectAgents(env);
  expect(agents.find((a) => a.id === "claude")?.path).toBe(`${bin}/claude`);
});

test.skipIf(WIN)("login shell failure falls back to the process env plus common bins", async () => {
  const shell = script(tmpdir(), "badshell", "exit 1");
  const env = await loginShellEnv({ shell, baseEnv: { PATH: "/usr/bin:/bin", HOME: "/Users/x" } });
  expect(env.PATH.split(":")).toEqual(expect.arrayContaining(["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin", "/Users/x/.local/bin"]));
});

test.skipIf(WIN)("installCommand picks brew, then npm, for codex", () => {
  const withBrew = fakeAgents(tmpdir());
  script(withBrew, "brew", "exit 0");
  script(withBrew, "npm", "exit 0");
  expect(installCommand("codex", { PATH: withBrew })).toBe("brew install --cask codex");
  const npmOnly = tmpdir();
  script(npmOnly, "npm", "exit 0");
  expect(installCommand("codex", { PATH: npmOnly })).toBe("npm install -g @openai/codex");
  expect(installCommand("codex", { PATH: tmpdir() })).toBeNull();
  expect(installCommand("claude", { PATH: "" })).toBe("curl -fsSL https://claude.ai/install.sh | bash");
  expect(installCommand("opencode", { PATH: "" })).toBe("curl -fsSL https://opencode.ai/install | bash");
});

test("agentEnv drops a parent agent session's markers but keeps the user's own settings", async () => {
  const { agentEnv } = await import("../../src/main/shellenv");
  const env = agentEnv({
    PATH: "/usr/bin", HOME: "/h", CLAUDE_CODE_USE_BEDROCK: "1", OPENCODE_ENABLE_EXA: "1", ANTHROPIC_MODEL: "x",
    CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ID: "s",
    CLAUDE_CODE_SSE_PORT: "1", CLAUDE_CODE_EXECPATH: "/x", CLAUDE_CODE_MESSAGING_SOCKET: "/s", CLAUDE_CODE_MESSAGING_TOKEN: "t",
    CLAUDE_CODE_SESSION_ATTENDED: "1", CLAUDE_CODE_BRIDGE_SESSION_ID: "b", CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION: "3",
    CLAUDE_PID: "1", CLAUDE_EFFORT: "high", AI_AGENT: "claude", CODEX_SANDBOX: "seatbelt", CODEX_THREAD_ID: "t",
  });
  expect(env).toEqual({ PATH: "/usr/bin", HOME: "/h", CLAUDE_CODE_USE_BEDROCK: "1", OPENCODE_ENABLE_EXA: "1", ANTHROPIC_MODEL: "x" });
});

test.skipIf(WIN)("the PATH fallback covers Node version managers and pnpm/yarn folders", async () => {
  const { withCommonBins } = await import("../../src/main/shellenv");
  const home = tmpdir();
  for (const v of ["v18.20.4", "v22.11.0", "v9.0.0"]) fs.mkdirSync(path.join(home, ".nvm/versions/node", v, "bin"), { recursive: true });
  const parts = withCommonBins({ PATH: "/usr/bin", HOME: home }).PATH.split(":");
  expect(parts[0]).toBe("/usr/bin");
  for (const d of [".volta/bin", ".asdf/shims", ".local/share/mise/shims", ".nodenv/shims", "Library/pnpm", ".local/share/pnpm",
    ".yarn/bin", ".npm-global/bin", ".bun/bin", ".local/bin"]) {
    expect(parts).toContain(path.join(home, d));
  }
  const nvm = parts.filter((p) => p.includes(".nvm"));
  expect(nvm).toEqual(["v22.11.0", "v18.20.4", "v9.0.0"].map((v) => path.join(home, ".nvm/versions/node", v, "bin")));
  expect(withCommonBins({ PATH: "/usr/bin", HOME: "/nonexistent-home" }).PATH).toContain("/opt/homebrew/bin");
});

test("each agent signs in with its own sign-in command; Codex's opens no session to answer", () => {
  // A Codex session could save a "don't ask again" rule, or trust a folder, in the app's Codex home (agents/codex.ts).
  expect(signInArgs("codex")).toEqual(["login"]);
  expect(signInArgs("opencode")).toEqual(["auth", "login"]);
  expect(signInArgs("claude")).toEqual([]); // Claude Code signs in at the start of its own session
});
