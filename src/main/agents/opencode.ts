// OpenCode 1.19 (V1 config): a config file (MCP servers + per-tool permission) and a plugin that reports the end of
// each turn, both in the app's own folder (OPENCODE_CONFIG, OPENCODE_CONFIG_DIR). The set's folder holds no
// OpenCode config, and OpenCode is told to ignore any found there: Codex, sandboxed to that folder, could plant
// a plugin OpenCode would run. With project files off, the app's instructions are named in the config (the app's
// copy: the set's AGENTS.md is writable by Codex).
import fs from "node:fs";
import path from "node:path";
import type { LaunchContext, LaunchSpec } from "../../shared/types";
import { resourcesDir } from "../paths";
import { appInstructions } from "../workspace";
import { SERVER_NAMES, toolRules } from "./permissions";

export const OPENCODE_MCP_TIMEOUT_MS = 60_000;

/** OpenCode names MCP tools <server>_<tool>, with anything but letters, digits, _ and - turned into _. */
export function opencodeToolName(server: string, tool: string): string {
  return `${server}_${tool}`.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function opencodeLaunch(c: LaunchContext): LaunchSpec {
  const local = (s: { command: string; args: string[]; env: Record<string, string> }) =>
    ({ type: "local", command: [s.command, ...s.args], environment: s.env, timeout: OPENCODE_MCP_TIMEOUT_MS });
  const permission: Record<string, "allow" | "ask" | "deny"> = {};
  for (const [server, tool, a] of toolRules(c.manifest, c.freedom, c.style)) permission[opencodeToolName(server, tool)] = a;
  // OpenCode runs shell commands without asking by default. The set's folder can hold text another agent wrote,
  // so the app asks first unless the user chose "Never ask".
  if (c.freedom !== "never") permission.bash = "ask";
  // The chat view has no picker for OpenCode's question tool (a question would hang the reply), so it is off there;
  // the model asks in text instead. `question` is a key of the V1 permission map (opencode-openapi.json, PermissionConfig).
  if (c.style === "chat") permission.question = "deny";
  const config = {
    $schema: "https://opencode.ai/config.json",
    mcp: { [SERVER_NAMES.live]: local(c.servers.live), [SERVER_NAMES.audial]: local(c.servers.audial) },
    permission,
    instructions: [path.join(c.configDir, "instructions.md")],
  };
  const configFile = path.join(c.configDir, "opencode.json");
  const shared = [
    { path: configFile, content: JSON.stringify(config, null, 2) },
    { path: path.join(c.configDir, "instructions.md"), content: appInstructions("agents") },
  ];
  if (c.style === "chat") {
    // The chat view reads turn ends from the server's event stream, so its config folder holds no plugin.
    return {
      file: c.agentPath,
      args: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
      env: { AUDIAL_APP_SOCKET: c.appSocket, OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_CONFIG: configFile, OPENCODE_CONFIG_DIR: path.join(c.configDir, "opencode-chat") },
      cwd: c.workspace.dir,
      chat: { resumeId: c.resumeId, title: c.workspace.state.name || "Untitled set", speed: c.speed ?? "thorough" },
      files: shared,
    };
  }
  const configDir = path.join(c.configDir, "opencode");
  const plugin = fs.readFileSync(path.join(resourcesDir(), "opencode-plugin.js"), "utf8");
  return {
    file: c.agentPath,
    args: [...(c.resumeId ? ["--session", c.resumeId] : []), c.workspace.dir],
    // The plugin runs the hook: a path, or (Windows: uv and the Python hook) a JSON list.
    env: { AUDIAL_APP_SOCKET: c.appSocket, AUDIAL_HOOK: c.hook.length === 1 ? c.hook[0] : JSON.stringify(c.hook), OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG: configFile, OPENCODE_CONFIG_DIR: configDir },
    cwd: c.workspace.dir,
    files: [shared[0], { path: path.join(configDir, "plugins", "audial.js"), content: plugin }, shared[1]],
  };
}
