// Claude Code: flags for MCP servers and settings (permissions + hooks) pointing at files in the app's own folder,
// so the user's own ~/.claude settings are never touched. Project settings in the set's folder are not loaded
// (--setting-sources user): another agent (Codex, sandboxed to that folder) could have written hooks there.
import fs from "node:fs";
import path from "node:path";
import type { LaunchContext, LaunchSpec } from "../../shared/types";
import { appInstructions } from "../workspace";
import { SERVER_NAMES, toolRules } from "./permissions";
import { commandLine } from "./quote";

export function claudeLaunch(c: LaunchContext): LaunchSpec {
  const dir = c.configDir;
  const mcpFile = path.join(dir, "claude-mcp.json");
  const settingsFile = path.join(dir, "claude-settings.json");
  // Without project settings Claude Code doesn't read the set's CLAUDE.md, so the app's instructions go in this way.
  const instructionsFile = path.join(dir, "instructions.md");
  const rules = toolRules(c.manifest, c.freedom, c.style);
  const allow = rules.filter((r) => r[2] === "allow").map(([s, t]) => `mcp__${s}__${t}`);
  const ask = rules.filter((r) => r[2] === "ask").map(([s, t]) => `mcp__${s}__${t}`);
  allow.push(...projectNotesRules(c));
  const hook = (event: string) => [{ hooks: [{ type: "command", command: `${commandLine(c.hook)} claude ${event}` }] }];
  // The chat view reads turn ends from the structured stream, so it needs no Stop hook.
  const chat = c.style === "chat";
  const settings = { permissions: { allow, ask },
    hooks: { UserPromptSubmit: hook("prompt"), ...(chat ? {} : { Stop: hook("stop") }) } };
  const mcp = { mcpServers: { [SERVER_NAMES.live]: c.servers.live, [SERVER_NAMES.audial]: c.servers.audial } };
  const session = c.resumeId ? ["--resume", c.resumeId] : c.newSessionId ? ["--session-id", c.newSessionId] : [];
  const title = c.workspace.state.name || "Untitled set";
  // Structured mode: permission questions come over stdio, and AskUserQuestion (a terminal-only picker) is off. A
  // message sent mid-reply is echoed when Claude Code reads it, so the chat can show it as read.
  const structured = chat ? ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio", "--disallowedTools", "AskUserQuestion"] : [];
  // Fast: less thinking for this session. Thorough: no flag, so the user's own effort setting applies.
  const effort = c.speed === "fast" ? ["--effort", "low"] : [];
  // "Never ask" means never: Claude Code runs commands and edits files without a question (the user chose it).
  // The terminal shows Claude Code's own one-time warning about this mode; the chat view has no such step.
  const mode = c.freedom === "never" ? ["--permission-mode", "bypassPermissions"] : [];
  return {
    file: c.agentPath,
    args: [...structured, ...session, "--mcp-config", mcpFile, "--strict-mcp-config", "--settings", settingsFile,
      "--setting-sources", "user", "--append-system-prompt-file", instructionsFile, "-n", title, ...effort, ...mode],
    env: { AUDIAL_APP_SOCKET: c.appSocket },
    cwd: c.workspace.dir,
    ...(chat ? { chat: { resumeId: c.resumeId, title, speed: c.speed ?? "thorough" } } : {}),
    files: [
      { path: mcpFile, content: JSON.stringify(mcp, null, 2) },
      { path: settingsFile, content: JSON.stringify(settings, null, 2) },
      { path: instructionsFile, content: appInstructions("claude") },
    ],
  };
}

/**
 * "Change freely" and "Never ask": Claude Code may edit the set's own notes (PROJECT.md, which the app's instructions
 * ask it to keep up) without a question every turn. Every other file keeps Claude Code's own question. In a rule,
 * `//` starts an absolute path (a single `/` would be relative to the settings file's folder, the app's). The path is
 * a gitignore-style pattern, so a folder whose path holds a pattern character gets no rule (Claude Code asks). A folder
 * reached through a symlink also gets rules for its real path: Claude Code's working folder is the real one. Only a
 * PROJECT.md that is a regular file (or not there yet) gets them: another agent could make it a link to anywhere.
 */
function projectNotesRules(c: LaunchContext): string[] {
  if (c.freedom === "ask") return [];
  try {
    if (!fs.lstatSync(path.join(c.workspace.dir, "PROJECT.md")).isFile()) return []; // a symlink, a folder, …
  } catch (e: any) {
    if (e?.code !== "ENOENT") return [];
  }
  const dirs = [c.workspace.dir];
  try {
    const real = fs.realpathSync(c.workspace.dir);
    if (real !== c.workspace.dir) dirs.push(real);
  } catch { /* not made yet */ }
  return dirs.flatMap((dir) => {
    const file = path.join(dir, "PROJECT.md");
    const rule = rulePath(file);
    if (!path.isAbsolute(file) || !rule.startsWith("/") || /[*?[\]\\!#]/.test(rule)) return [];
    return ["Edit", "Write", "MultiEdit"].map((tool) => `${tool}(/${rule})`);
  });
}

/** A path as Claude Code's permission rules write it. Windows paths are matched in POSIX form: C:\\Users\\ana becomes
 * /c/Users/ana (Claude Code's permissions docs). */
export function rulePath(file: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return file;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(file);
  return m ? `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}` : file.replace(/\\/g, "/");
}

