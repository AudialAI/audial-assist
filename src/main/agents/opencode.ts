// OpenCode 1.19 (V1 config): a config file (MCP servers + per-tool permission) and Assist's plugin (the fence, and in
// the terminal view the end of each turn), both in the app's own folder (OPENCODE_CONFIG, OPENCODE_CONFIG_DIR). The
// set's folder holds no OpenCode config, and OpenCode is told to ignore any found there: Codex, sandboxed to that
// folder, could plant a plugin OpenCode would run. With project files off, the app's instructions are named in the
// config (the app's copy: the set's AGENTS.md is writable by Codex).
// OpenCode still reads the user's own setup (~/.config/opencode, ~/.opencode: config, agents, plugins, tool servers;
// OpenCode 1.19.3 src/config/config.ts and src/config/paths.ts have no switch for that short of moving the config
// folder, which would lose the model and provider they picked). The plugin's config hook puts the keys the fence needs
// back to the app's, and the plugin refuses tools that aren't OpenCode's own or Assist's servers'.
import fs from "node:fs";
import path from "node:path";
import type { LaunchContext, LaunchSpec } from "../../shared/types";
import { paths, resourcesDir } from "../paths";
import { commandsFenced, seatbeltProfile } from "../undo/fence";
import { appInstructions } from "../workspace";
import { shq } from "./quote";
import { SERVER_NAMES, toolRules } from "./permissions";

/** What OpenCode is told about its commands, after the app's instructions: what the sandbox they run in allows, or that
 * they're off. */
const COMMANDS_NOTE = {
  fenced: `- Your shell commands run in a sandbox: they can change files only in this set's work folder (and temp folders),
  so every change can be undone. They can reach the internet over IPv4, but not other programs on this computer (Live
  included: use Assist's tools for it).`,
  off: `- Shell commands are off in Assist on this computer: do the work with Assist's tools.`,
};

export const OPENCODE_MCP_TIMEOUT_MS = 60_000;

/** OpenCode's shell in Assist: it hands each command to sh in the sandbox, as the model wrote it. OpenCode runs it as
 * `<shell> -c <command>`; the plugin refuses commands unless OpenCode's shell is still this script, word for word. */
export function fenceShellScript(fenceFile: string): string {
  return `#!/bin/sh\nexec /usr/bin/sandbox-exec -f ${shq(fenceFile)} /bin/sh "$@"\n`;
}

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
  // so the app asks first unless the user chose "Never ask". Where they can't be fenced, they're off.
  const fenced = commandsFenced();
  const configFile = path.join(c.configDir, "opencode.json");
  // The sandbox profile each command runs under (AUDIAL_FENCE): the work folder and temp folders writable. OpenCode's
  // shell (this script) runs every command under it; the plugin checks the script names it.
  const fenceFile = path.join(c.configDir, "fence.sb");
  const fenceShell = path.join(c.configDir, "fence-shell", "sh");
  if (!fenced) permission.bash = "deny";
  else if (c.freedom !== "never") permission.bash = "ask";
  // The fence's second wall: OpenCode's own tools refuse paths outside the session's folder (the plugin asks the app
  // first, which allows only the work folder).
  permission.external_directory = "deny";
  // The chat view has no picker for OpenCode's question tool (a question would hang the reply), so it is off there;
  // the model asks in text instead. `question` is a key of the V1 permission map (opencode-openapi.json, PermissionConfig).
  if (c.style === "chat") permission.question = "deny";
  const config = {
    $schema: "https://opencode.ai/config.json",
    mcp: { [SERVER_NAMES.live]: local(c.servers.live), [SERVER_NAMES.audial]: local(c.servers.audial) },
    permission,
    // Formatters and language servers are programs OpenCode runs itself, outside the sandbox, and can be ones a command
    // put in the work folder (a project's own prettier, say): off, as they are by default, whatever the user's own
    // config says.
    formatter: false,
    lsp: false,
    // The shell OpenCode runs every command with: the sandbox's script (named sh, so OpenCode treats it as sh).
    ...(fenced ? { shell: fenceShell } : {}),
    instructions: [path.join(c.configDir, "instructions.md")],
  };
  const instructions = `${appInstructions("agents").trimEnd()}\n\n## Shell commands\n${COMMANDS_NOTE[fenced ? "fenced" : "off"]}\n`;
  // Each view has its own config folder (OpenCode installs its plugin package there), both with the plugin.
  const configDir = path.join(c.configDir, c.style === "chat" ? "opencode-chat" : "opencode");
  const files = [
    { path: configFile, content: JSON.stringify(config, null, 2) },
    { path: path.join(configDir, "plugins", "audial.js"), content: fs.readFileSync(path.join(resourcesDir(), "opencode-plugin.js"), "utf8") },
    { path: path.join(c.configDir, "instructions.md"), content: instructions },
    // Live's session folder unreadable too: its token would let a command drive Live, unrecorded.
    ...(fenced ? [{ path: fenceFile, content: seatbeltProfile([c.workspace.dir], [path.dirname(paths().liveSession)]) },
      { path: fenceShell, content: fenceShellScript(fenceFile), mode: 0o755 }] : []),
  ];
  // Two of the user's own settings are turned off: OPENCODE_PURE turns every plugin off, the fence's too ("0": OpenCode
  // refuses an empty one), and OPENCODE_CONFIG_CONTENT's plugins would come after the app's (OpenCode 1.19.3
  // src/plugin/index.ts, src/config/config.ts). The question tool is always built in (in the chat view it's denied), so
  // the plugin can tell it from a custom tool of that name.
  const env = { AUDIAL_APP_SOCKET: c.appSocket, ...(fenced ? { AUDIAL_FENCE: fenceFile } : {}),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_CONFIG: configFile, OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_PURE: "0", OPENCODE_CONFIG_CONTENT: "", OPENCODE_ENABLE_QUESTION_TOOL: "1" };
  if (c.style === "chat") {
    // The chat view reads turn ends from the server's event stream: no hook in its environment, so the plugin only
    // fences there.
    return {
      file: c.agentPath,
      args: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
      env,
      cwd: c.workspace.dir,
      chat: { resumeId: c.resumeId, title: c.workspace.state.name || "Untitled set", speed: c.speed ?? "thorough" },
      files,
    };
  }
  return {
    file: c.agentPath,
    args: [...(c.resumeId ? ["--session", c.resumeId] : []), c.workspace.dir],
    // The plugin runs the hook: a path, or (Windows: uv and the Python hook) a JSON list.
    env: { ...env, AUDIAL_HOOK: c.hook.length === 1 ? c.hook[0] : JSON.stringify(c.hook) },
    cwd: c.workspace.dir,
    files,
  };
}

export { isOpenCode2, OPENCODE_V1, OPENCODE_V2_TEXT } from "../../shared/opencode";
