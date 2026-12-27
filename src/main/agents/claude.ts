// Claude Code: flags for MCP servers and settings (permissions + hooks) pointing at files in the app's own folder,
// so the user's own ~/.claude settings are never touched. Project settings in the set's folder are not loaded
// (--setting-sources user): another agent (Codex, sandboxed to that folder) could have written hooks there.
import fs from "node:fs";
import path from "node:path";
import type { LaunchContext, LaunchSpec } from "../../shared/types";
import { commandsFenced } from "../undo/fence";
import { appInstructions } from "../workspace";
import { SERVER_NAMES, toolRules } from "./permissions";
import { commandLine } from "./quote";

/** The first Claude Code to know each settings key the app writes beyond the sandbox's first ones, from Claude Code's
 * changelog ("Added …", or for autoAllowBashIfSandboxed the earliest entry that names it). An older CLI could refuse a
 * settings file with a key it doesn't know, and then nothing in it would apply, so each key goes only to a CLI known
 * to take it. */
const SINCE = {
  disableAllHooks: [1, 0, 68],
  autoAllowBashIfSandboxed: [2, 1, 34],
  failIfUnavailable: [2, 1, 83], // always written (the fence needs it): the floor for a CLI of unknown version
  allowAppleEvents: [2, 1, 181],
  filesystemDisabled: [2, 1, 216],
  onFailure: [2, 1, 295], // "onFailure": "block" on a command hook
};
type Version = number[];

/** x.y.z (a suffix such as -beta.1 is ignored); anything else: null. */
function parseVersion(v: string | null | undefined): Version | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const atLeast = (v: Version, min: Version) => {
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
  return true;
};

/** Does this CLI know a key Claude Code added in `min`? An unknown version is taken as the floor: it is given
 * failIfUnavailable anyway, so a key at least that old adds no new risk. onFailure needs a known version. */
const knows = (version: string | null | undefined, min: Version) =>
  atLeast(parseVersion(version) ?? SINCE.failIfUnavailable, min);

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
  // The fence, at every freedom level ("Never ask" too: bypassPermissions skips questions, not hooks or the sandbox).
  // Commands run in Claude Code's sandbox, which lets them write only in its working folder (the set's work folder,
  // below) and temp folders, with no way to run one outside it. File edits ask the app first (hooks/audial-gate), which
  // refuses any outside the work folder, and refuses them all when it can't be asked.
  // The user's own settings load too (--setting-sources user), and these settings outrank them only for keys they set,
  // so the ones a user could turn part of the fence off with are pinned: auto-approving sandboxed commands (which would
  // stop "Ask" and "Change freely" asking), Apple Events, the sandbox's filesystem isolation, and hooks altogether.
  // A hook command that can't run (a missing gate, say) lets the edit go on, unless the hook says onFailure "block".
  // Each key only for a CLI that knows it (SINCE); onFailure only for a known version.
  // Off macOS there is no sandbox to fence commands with, so they're off (Bash, and Windows' PowerShell tool); file
  // edits still ask the app (on Windows through the Python gate: there is no sh there, servers.ts gateCommand).
  const has = (min: Version) => knows(c.agentVersion, min);
  const fenced = commandsFenced();
  const sandbox = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
    ...(has(SINCE.autoAllowBashIfSandboxed) ? { autoAllowBashIfSandboxed: false } : {}),
    ...(has(SINCE.allowAppleEvents) ? { allowAppleEvents: false } : {}),
    ...(has(SINCE.filesystemDisabled) ? { filesystem: { disabled: false } } : {}) };
  const v = parseVersion(c.agentVersion);
  const block = v && atLeast(v, SINCE.onFailure) ? { onFailure: "block" } : {};
  const gate = [{ matcher: "Edit|Write|MultiEdit|NotebookEdit",
    hooks: [{ type: "command", command: `${commandLine(c.gate)} claude pre-edit`, ...block }] }];
  const hooksOn = has(SINCE.disableAllHooks) ? { disableAllHooks: false } : {};
  const settings = { permissions: { allow, ask, ...(fenced ? {} : { deny: ["Bash", "PowerShell"] }) }, ...(fenced ? { sandbox } : {}), ...hooksOn,
    hooks: { UserPromptSubmit: hook("prompt"), ...(chat ? {} : { Stop: hook("stop") }), PreToolUse: gate } };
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

