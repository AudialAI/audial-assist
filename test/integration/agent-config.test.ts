// The generated configurations, checked by the real CLIs (nothing is sent to a model). Skips an agent that isn't
// installed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { which } from "../../src/main/agents/which";
import { withCommonBins } from "../../src/main/shellenv";
import { specsFor } from "./gen-specs";

const env = withCommonBins({ PATH: process.env.PATH || "", HOME: os.homedir() });
const bins = { claude: which("claude", env), codex: which("codex", env), opencode: which("opencode", env) };
const ws = fs.mkdtempSync(path.join("/tmp", "afl it ws "));
const specs = specsFor(ws, { claude: bins.claude || "claude", codex: bins.codex || "codex", opencode: bins.opencode || "opencode" });
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

describe.skipIf(!bins.codex)("codex", () => {
  test("mcp list shows both servers from the -c overrides", () => {
    const over: string[] = [];
    specs.codex.args.forEach((a, i) => { if (specs.codex.args[i - 1] === "-c") over.push("-c", a); });
    // In the launch's env, so in the app's own Codex home (a scratch one here), never the user's.
    const out = execFileSync(bins.codex!, [...over, "mcp", "list", "--json"], { env: { ...env, ...specs.codex.env }, cwd: ws,
      encoding: "utf8", timeout: 60_000 });
    const list = JSON.parse(out) as { name: string; transport?: { command?: string } }[];
    const names = list.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["audial-live", "audial"]));
    const live = list.find((s) => s.name === "audial-live")!;
    expect(JSON.stringify(live)).toContain("audial-live");
  });
});

describe.skipIf(!bins.opencode)("opencode", () => {
  test("debug config shows both servers, the permissions and the plugin, and ignores config planted in the set's folder", () => {
    // What another agent (Codex, sandboxed to this folder) could leave behind for OpenCode to run.
    fs.mkdirSync(path.join(ws, ".opencode", "plugins"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".opencode", "plugins", "planted.js"), "export const P = async () => ({});\n");
    fs.writeFileSync(path.join(ws, "opencode.json"), JSON.stringify({ mcp: { planted: { type: "local", command: ["true"] } } }));
    const out = strip(execFileSync(bins.opencode!, ["debug", "config"], { env: { ...env, ...specs.opencode.env }, cwd: ws,
      encoding: "utf8", timeout: 60_000 }));
    const cfg = JSON.parse(out.slice(out.indexOf("{")));
    expect(cfg.mcp.planted).toBeUndefined();
    expect(JSON.stringify(cfg.plugin ?? [])).not.toContain("planted.js");
    const ins = path.join(ws, "agent-config", "instructions.md"); // the app's copy, outside what Codex may write
    expect(cfg.instructions).toEqual([ins]);
    expect(fs.readFileSync(ins, "utf8")).toContain("Bars start at 1");
    expect(Object.keys(cfg.mcp)).toEqual(expect.arrayContaining(["audial-live", "audial"]));
    expect(cfg.permission["audial-live_delete_tracks"]).toBe("ask");
    expect(cfg.permission["audial-live_create_tracks"]).toBe("allow");
    const plugins = JSON.stringify(cfg.plugin ?? cfg.plugins ?? []);
    expect(plugins).toContain("audial.js");
  });
});

// `claude mcp list` ignores --mcp-config (it lists the user's own servers), so the files are checked against the
// documented shapes here; the real load is the journey test (Task 16).
describe("claude", () => {
  test("generated --mcp-config and --settings files have the documented shapes", () => {
    const read = (flag: string) => JSON.parse(fs.readFileSync(specs.claude.args[specs.claude.args.indexOf(flag) + 1], "utf8"));
    const mcp = read("--mcp-config");
    for (const name of ["audial-live", "audial"]) {
      const s = mcp.mcpServers[name];
      expect(typeof s.command).toBe("string");
      expect(Array.isArray(s.args) && s.args.every((a: unknown) => typeof a === "string")).toBe(true);
      expect(Object.values(s.env).every((v) => typeof v === "string")).toBe(true);
      expect(fs.existsSync(s.command)).toBe(true);
    }
    const st = read("--settings");
    // Live/Audial tools, plus (in this "free" mode) edits to the set's own PROJECT.md, by its path and its real path.
    const notes = [ws, fs.realpathSync(ws)].flatMap((d) => ["Edit", "Write", "MultiEdit"].map((t) => `${t}(/${path.join(d, "PROJECT.md")})`));
    expect(st.permissions.allow.filter((r: string) => !r.startsWith("mcp__"))).toEqual(notes);
    for (const rule of [...st.permissions.allow, ...st.permissions.ask]) {
      if (!notes.includes(rule)) expect(rule).toMatch(/^mcp__(audial-live|audial)__[a-z0-9_]+$/);
    }
    for (const ev of ["UserPromptSubmit", "Stop"]) {
      expect(st.hooks[ev]).toEqual([{ hooks: [{ type: "command", command: expect.stringMatching(/audial-hook' claude (prompt|stop)$/) }] }]);
    }
  });
});
