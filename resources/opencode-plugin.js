// Audial Assist's plugin for OpenCode, loaded from the app's own config folder in both views. One file for both
// OpenCode 1.19 and 2.7: 1.19 calls the default export's server(), OpenCode 2 its setup(ctx) (OpenCode 2's half is at
// the end; it does what this half does with OpenCode 2's hooks).
// - The fence: OpenCode's shell commands run in macOS's sandbox (OpenCode's shell is the app's script that runs each
//   one there), which lets them write only in the set's work folder and temp folders and reach no other program on
//   this computer, and its file tools (edit, write, apply_patch) ask the app first, which refuses any change outside
//   the work folder. Both fail closed: unless OpenCode's shell is still that script, no command runs, and with no app to
//   ask (or any answer but "allow") no file is changed.
// - The user's own OpenCode setup: OpenCode still reads it (~/.config/opencode and ~/.opencode: their settings, agents,
//   tool servers and plugins), and Assist keeps the parts that pick a model. The parts that could get round the fence
//   are put back to the app's (the config hook, which OpenCode runs before it starts anything else): only Assist's
//   tool servers, only the app's permissions (no agent's own), no formatters or language servers, and the app's shell.
//   A tool from anywhere else (a plugin's, a custom tool file's, even one with a built-in's name) is refused when it is
//   called.
// - The terminal view: tells the app when a turn has ended (session.idle), with the session id so the app can resume
//   this chat later. Sub-sessions (an agent's helpers) are ignored: their idle isn't the end of the user's turn, and
//   their id isn't the chat to resume. The chat view has no hook in its environment (the app reads turn ends from the
//   server's event stream), so there it only fences.
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

/** The fence's words (src/main/undo/fence.ts FENCE_MESSAGE): what OpenCode, and the model, are told on a refusal. */
const FENCE_MESSAGE = "Assist lets you change files only in this set's work folder, so every change can be undone. To save, move, rename or remove a file anywhere else, use the files tool.";
/** The fence's words for a command (src/main/undo/fence.ts COMMAND_FENCE_MESSAGE): told when the sandbox isn't in place. */
const COMMAND_FENCE_MESSAGE = "Assist runs commands only inside this set's work folder, so every change can be undone. Do the work there, then use the files tool to put results anywhere else.";
/** What the model is told when it calls a tool that isn't OpenCode's own or Assist's. */
const TOOL_OFF_MESSAGE = "That tool is off in Assist, so every change can be undone. Use Assist's tools and the built-in ones instead.";
/** ...and when a tool of the user's has taken the name of one of those. */
const SHADOWED_MESSAGE = "That tool is off in Assist: a tool in your own OpenCode setup has the same name, and Assist can't undo what it does. Use Assist's tools and the other built-in ones instead.";
/** ...when a command would run in the background, past the end of the turn. */
const BACKGROUND_MESSAGE = "Assist runs commands only in the foreground, so every change can be undone and Stop can end it. Run it again without background or persistent.";
/** ...when a read would reach Live's session folder, or leave the work folder through a link in it. */
const READ_OFF_MESSAGE = "Assist can't read that: it is in Live's own folder, or a link in the work folder leads out of it.";
/** ...for every tool, when the plugin couldn't put the fence in place. */
const NOT_LOADED_MESSAGE = "Assist's OpenCode plugin didn't start, so Assist can't make sure every change can be undone, and no tool runs. Install OpenCode 2.7.0, then restart the assistant.";
const SANDBOX = "/usr/bin/sandbox-exec";
/** The longest OpenCode 2 waits for a command before it moves it to the background (its shell tool's cap). */
const SHELL_WAIT_MS = 600_000;
const ASK_TIMEOUT_MS = 5000;

/** One word for sh: single quotes, each ' inside written as '\'' (the shell joins the pieces back). */
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The lines of an apply_patch text that name a file, as OpenCode 1.19.3 reads them (src/patch/index.ts): a line that
 * starts with one of these, its path after it, trimmed. */
const PATCH_HEADS = ["*** Add File:", "*** Delete File:", "*** Update File:", "*** Move to:"];

/** Every file a patch names (added, updated, deleted, and moves' new names), or null when it names none or one that
 * can't be read: refused. Every line is read, not only those between the patch's markers, so none is missed. */
function patchPaths(text) {
  if (typeof text !== "string") return null;
  const paths = [];
  for (const line of text.trim().split("\n")) {
    const head = PATCH_HEADS.find((h) => line.startsWith(h));
    if (!head) continue;
    const p = line.slice(head.length).trim();
    if (!p) return null;
    paths.push(p);
  }
  return paths.length ? paths : null;
}

const filePath = (args) => (args && typeof args.filePath === "string" && args.filePath ? [args.filePath] : null);

/** OpenCode's tools that write files, and the files each call would write (null: they can't be read from it). Its
 * other tools write none; MCP tools (Assist's own record what they change) are named <server>_<tool>. */
const FILE_TOOLS = {
  edit: filePath,
  write: filePath,
  apply_patch: (args) => patchPaths(args && args.patchText),
};

/** OpenCode 1.19.3's built-in tools that are always in its tool registry (src/tool/registry.ts; `question` with
 * OPENCODE_ENABLE_QUESTION_TOOL, which the app sets). Each must be there exactly once: the registry lists built-ins,
 * then custom tools (tool files and plugins' tools), and a custom tool with a built-in's name is the one that runs
 * (src/session/tools.ts keys tools by name). Left out: those there only with experimental switches (lsp, plan_exit,
 * code mode's execute), which a custom tool could stand in for unseen. */
const REGISTRY_TOOLS = new Set(["invalid", "question", "bash", "read", "glob", "grep", "edit", "write", "task", "webfetch",
  "todowrite", "websearch", "skill", "apply_patch"]);
/** OpenCode's MCP resource tools (src/session/tools.ts), never in the registry: there, they'd be a custom tool's. */
const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/** OpenCode names an MCP server's tools <server>_<tool>, anything but letters, digits, _ and - turned to _
 * (src/mcp/catalog.ts toolName). */
const toolPrefix = (server) => `${server.replace(/[^a-zA-Z0-9_-]/g, "_")}_`;

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Where a path really is: links resolved; one that doesn't exist yet, its nearest folder that does, resolved, with the
 * rest after it (src/main/undo/fence.ts real). */
function realLocation(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? path.resolve(p) : path.join(realLocation(up), path.basename(p));
  }
}
/** macOS's and Windows' disks don't tell case apart (as fence.ts fold). */
const fold = (p) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);
const within = (here, root) => {
  const p = fold(here);
  const r = fold(root);
  return p === r || p.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
};

/** May one of OpenCode's read tools (read, grep, glob) read this path (absent: the session's folder, which may)? Not when it is,
 * where it really is, in a folder the app keeps from commands (AUDIAL_NO_READ: Live's session folder), nor when it is
 * in the work folder as written but a link there leads out of it. Anything else is OpenCode's own rules' call (they
 * judge the path as written). A path it can't read is no. */
function readAllowed(p, directory) {
  if (p === undefined) return true; // the session's folder
  if (typeof p !== "string" || !p) return false;
  if (!path.isAbsolute(p) && (typeof directory !== "string" || !path.isAbsolute(directory))) return false;
  // As the kernel reads it (a link before ".." followed first) and as a tool that tidies the path first would.
  const raw = path.isAbsolute(p) ? p : `${directory}${path.sep}${p}`;
  const written = [raw, path.resolve(raw)];
  if (p === "~" || /^~[\\/]/.test(p)) written.push(path.join(os.homedir(), p.slice(1)));
  const noRead = (process.env.AUDIAL_NO_READ || "").split(path.delimiter).filter(Boolean).map(realLocation);
  const dir = typeof directory === "string" && path.isAbsolute(directory) ? realLocation(directory) : null;
  return written.every((w) => {
    const real = realLocation(w);
    if (noRead.some((n) => within(real, n) || within(w, n))) return false;
    return !dir || !within(path.resolve(w), directory) || within(real, dir);
  });
}

/** The app's own OpenCode config (OPENCODE_CONFIG, which the app writes), or null when it can't be read. */
function appConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG || "", "utf8"));
    return isObject(c) ? c : null;
  } catch {
    return null;
  }
}

/** The keys of OpenCode's config the fence depends on: after the user's own config is merged in, each is put back to
 * the app's (or removed, when the app sets none). `tools` is the older form of `permission`. */
const FENCE_KEYS = ["mcp", "permission", "tools", "formatter", "lsp", "shell"];

/** OpenCode's tool registry, by name and count (GET /experimental/tool/ids: src/tool/registry.ts ids, built-ins then
 * custom tools, a name twice when a custom tool took a built-in's), or null when it can't be had in 5 s. */
async function registryCounts(client) {
  let timer;
  try {
    const r = await Promise.race([
      Promise.resolve().then(() => client.tool.ids()),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), ASK_TIMEOUT_MS); }),
    ]);
    const ids = r && r.data;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return null;
    const counts = new Map();
    for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
    return counts;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Is OpenCode's shell still the fence's script, as the app wrote it, for this profile? OpenCode runs every command
 * with it; one that isn't a file it would swap for the user's own shell, outside the sandbox (1.19.3 core
 * src/shell.ts select). */
function fenceShellOk(cfg, app) {
  const fence = process.env.AUDIAL_FENCE;
  const shell = app && app.shell;
  if (!fence || typeof shell !== "string" || !path.isAbsolute(shell) || !cfg || cfg.shell !== shell) return false;
  try {
    if (!fs.statSync(shell).isFile()) return false;
    fs.accessSync(shell, fs.constants.X_OK);
    // src/main/agents/opencode.ts fenceShellScript
    return fs.readFileSync(shell, "utf8") === `#!/bin/sh\nexec ${SANDBOX} -f ${shellQuote(fence)} /bin/sh "$@"\n`;
  } catch {
    return false;
  }
}

/** Put the fence's keys of OpenCode's merged config back to the app's. Without the app's config: no tool servers, and
 * every tool denied. Each agent's own permissions (and older `tools`) go too: they are merged over the main ones. */
function fenceConfig(cfg, app) {
  for (const key of FENCE_KEYS) {
    if (app && key in app) cfg[key] = structuredClone(app[key]);
    else delete cfg[key];
  }
  if (!app) {
    cfg.mcp = {};
    cfg.permission = { "*": "deny" };
  }
  if (isObject(cfg.agent)) {
    for (const agent of Object.values(cfg.agent)) {
      if (!isObject(agent)) continue;
      delete agent.permission;
      delete agent.tools;
    }
  }
}

/** Does the app allow this edit? It answers "allow" only when every path is in the work folder of the launch asking;
 * anything else (no app, an error, no answer in 5 s, another reply) is no. */
function appAllows(body) {
  const socketPath = process.env.AUDIAL_APP_SOCKET;
  if (!socketPath) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
    const timer = setTimeout(() => { req.destroy(); done(false); }, ASK_TIMEOUT_MS);
    const launch = encodeURIComponent(process.env.AUDIAL_LAUNCH_ID || "");
    const req = http.request({ socketPath, path: `/hook/opencode/pre-edit?launch=${launch}`, method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => done(res.statusCode === 200 && Buffer.concat(chunks).toString("utf8") === "allow"));
      res.on("error", () => done(false));
    });
    req.on("error", () => done(false));
    req.end(body);
  });
}

async function isSubSession(client, id) {
  try {
    const r = await client.session.get({ path: { id } });
    return Boolean(r && r.data && r.data.parentID);
  } catch {
    return false; // can't tell: report it
  }
}

const AudialAssist = async ({ client, directory }) => {
  const app = appConfig();
  const servers = app && isObject(app.mcp) ? Object.keys(app.mcp).map(toolPrefix) : [];
  let live = null; // OpenCode's config, as handed to the config hook
  let counts = null; // the registry's names, once had
  /** Is this tool one Assist lets run: a built-in that no tool of the user's has taken the name of, or one of Assist's
   * servers' (an MCP tool: never in the registry)? A message when it isn't. */
  const refusal = async (tool) => {
    if (typeof tool !== "string") return TOOL_OFF_MESSAGE;
    const builtin = REGISTRY_TOOLS.has(tool);
    const mcp = MCP_RESOURCE_TOOLS.has(tool) || servers.some((p) => tool.startsWith(p));
    if (!builtin && !mcp) return TOOL_OFF_MESSAGE;
    counts = counts || (client && client.tool ? await registryCounts(client) : null);
    if (!counts) return TOOL_OFF_MESSAGE;
    const n = counts.get(tool) || 0;
    if (builtin ? n === 1 : n === 0) return null;
    return builtin ? SHADOWED_MESSAGE : TOOL_OFF_MESSAGE;
  };
  return {
    // OpenCode calls each plugin's config hook with the merged config before it starts its tool servers, agents and
    // tools (src/project/bootstrap.ts: "Plugin can mutate config so it has to be initialized before anything else"), in
    // plugin order, and this plugin comes last (the app's config folder is the last one OpenCode reads plugins from).
    config: async (cfg) => {
      if (!isObject(cfg)) return;
      fenceConfig(cfg, app);
      live = cfg;
    },
    // The chat view's OpenCode server runs outside the sandbox, and its password is in OpenCode's environment, which
    // each command gets (src/tool/shell.ts: process.env, then this hook's env). The sandbox cuts commands off from it
    // too; this takes the key away as well.
    "shell.env": async (_input, output) => {
      if (!output || !isObject(output.env)) return;
      output.env.OPENCODE_SERVER_PASSWORD = "";
      output.env.OPENCODE_SERVER_USERNAME = "";
    },
    "tool.execute.before": async (input, output) => {
      const tool = input && input.tool;
      const args = output && output.args;
      const no = await refusal(tool);
      if (no) throw new Error(no);
      if (tool === "bash") {
        // The command runs as the model wrote it, by OpenCode's shell: the fence's script, which runs it in the sandbox.
        // Unless that's still so (or the command can't be read), nothing runs.
        if (!fenceShellOk(live, app) || !args || typeof args.command !== "string") throw new Error(COMMAND_FENCE_MESSAGE);
        return;
      }
      if (tool === "read" && !readAllowed(args ? args.filePath : null, directory)) throw new Error(READ_OFF_MESSAGE);
      if ((tool === "grep" || tool === "glob") && !readAllowed(args ? args.path : undefined, directory)) throw new Error(READ_OFF_MESSAGE);
      const read = Object.prototype.hasOwnProperty.call(FILE_TOOLS, tool) ? FILE_TOOLS[tool] : null;
      if (!read) return;
      const paths = read(args);
      if (!paths) throw new Error(FENCE_MESSAGE);
      // A relative path is OpenCode's from the session's folder (this plugin's directory); the app reads it from there.
      const body = JSON.stringify({ tool, cwd: typeof directory === "string" ? directory : null, paths });
      if (!(await appAllows(body))) throw new Error(FENCE_MESSAGE);
    },
    event: async ({ event }) => {
      if (!event || event.type !== "session.idle") return;
      const hook = process.env.AUDIAL_HOOK;
      if (!hook || !process.env.AUDIAL_APP_SOCKET) return;
      const id = (event.properties && event.properties.sessionID) || null;
      if (id && client && (await isSubSession(client, id))) return;
      await runHook(id);
    },
  };
};

// ---- OpenCode 2 ----
// OpenCode 2 runs no config hook: Assist's config folder replaces its global one (OPENCODE_CONFIG_DIR), so the user's
// own plugins, custom tools and tool servers don't load. What still could (OpenCode's system-wide config) is handled
// here: only Assist's tool servers are kept, and a tool is refused unless it is one of OpenCode's own that Assist
// allows, or one of Assist's servers' tools, each listed once in OpenCode's tool list. Its shell commands run in the
// sandbox (OpenCode's shell is forced to the fence's script, once it is checked), and its file tools ask the app.

/** OpenCode 2.7's own tools that Assist lets run (as its tool list names them). Left out: its tools that schedule
 * prompts (automation_*), open or prompt sessions and worktrees in other folders (opencode_session_*,
 * opencode_worktree_*), code mode's execute, those it doesn't offer the model (classify, handoff), and subagent: its
 * sub-agents always run in the background, on past the end of the turn, where Stop doesn't reach them and what they
 * change isn't in History. */
const V2_TOOLS = new Set(["read", "glob", "grep", "edit", "write", "patch", "shell", "skill", "websearch", "question",
  "opencode_models", "opencode_list_mcp_events", "opencode_list_mcp_resources", "opencode_read_mcp_resource"]);

const pathArg = (args) => (args && typeof args.path === "string" && args.path ? [args.path] : null);

/** A patch's header lines, as OpenCode 2.7 reads them (after trimming each line). */
const isPatchHead = (t) => t === "*** End Patch" || t.startsWith("*** Add File: ") || t.startsWith("*** Delete File: ")
  || t.startsWith("*** Update File: ");

/** Where an Update File's hunks end (the index of the next header, or of End Patch), or null when OpenCode 2.7 would
 * refuse them. Its own reader, line for line (only the counts it checks are kept). */
function updateHunksEnd(lines, s, end) {
  const chunks = [];
  let afterEof = false;
  while (s < end) {
    const r = lines[s];
    const h = r.trimEnd();
    if (afterEof) {
      if (h === "") { s++; continue; }
      if (h === "@@" || h.startsWith("@@ ")) afterEof = false;
      else if (isPatchHead(h)) break;
      else return null;
    }
    if (h === "*** End of File") {
      const g = chunks.at(-1);
      if (g && !g.old && !g.add) return null;
      if (g) afterEof = true;
      s++;
      continue;
    }
    if (isPatchHead(h)) break;
    if (h === "@@" || h.startsWith("@@ ")) {
      const g = chunks.at(-1);
      if (g && !g.old && !g.add) return null;
      chunks.push({ old: 0, add: 0 });
      s++;
      continue;
    }
    if (!chunks.length) chunks.push({ old: 0, add: 0 });
    const f = chunks.at(-1);
    if (r === "" || r.startsWith(" ")) { f.old++; f.add++; s++; continue; }
    if (r.startsWith("-")) { f.old++; s++; continue; }
    if (r.startsWith("+")) { f.add++; s++; continue; }
    return null;
  }
  const last = chunks.at(-1);
  return last && (last.old || last.add) ? s : null;
}

/** Every file an OpenCode 2.7 patch names (added, deleted, updated, and moves' new names), read as OpenCode 2.7 reads
 * it (its patch tool's parser, 2.7.0): a `cat <<EOF` around it taken off, CR line ends dropped, each header line
 * trimmed, *** Begin Patch first and *** End Patch last. Null when OpenCode would refuse it, or it names none: refused. */
function patchPathsV2(text) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  const heredoc = t.match(/^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/);
  const lines = (heredoc ? heredoc[3] : t).split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const end = lines.length - 1;
  if (lines[0].trim() !== "*** Begin Patch" || end < 1 || lines[end].trim() !== "*** End Patch") return null;
  const paths = [];
  let i = 1;
  while (i < end) {
    const u = lines[i].trim();
    if (i === 1 && u.startsWith("*** Environment ID:") && u.slice(19).trim()) { i++; continue; }
    if (u.startsWith("*** Add File: ")) {
      paths.push(u.slice(14).trim());
      i++;
      while (i < end && !isPatchHead(lines[i].trim())) {
        if (!lines[i].startsWith("+")) return null;
        i++;
      }
      continue;
    }
    if (u.startsWith("*** Delete File: ")) {
      const next = lines[i + 1] === undefined ? undefined : lines[i + 1].trim();
      if (i + 1 < end && next !== undefined && !isPatchHead(next)) return null;
      paths.push(u.slice(17).trim());
      i++;
      continue;
    }
    if (u.startsWith("*** Update File: ")) {
      let r = i + 1;
      while (lines[r] !== undefined && lines[r].trimEnd() === "*** End of File") r++;
      const f = lines[r] === undefined ? undefined : lines[r].trimEnd();
      if (f === "*** Move to:" || (f && f.startsWith("*** Move to: "))) {
        const to = f.slice(13).trim();
        if (!to) return null;
        paths.push(to);
        r++;
      }
      const next = updateHunksEnd(lines, r, end);
      if (next === null) return null;
      paths.push(u.slice(17).trim());
      i = next;
      continue;
    }
    return null; // a line OpenCode 2.7 doesn't take
  }
  return paths.length && paths.every(Boolean) ? paths : null;
}

/** OpenCode 2's tools that write files, and the files each call would write (its input names a file `path`). */
const V2_FILE_TOOLS = {
  edit: pathArg,
  write: pathArg,
  patch: (args) => patchPathsV2(args && args.patchText),
};

/** OpenCode 2's tools that read files, and the path each reads (absent: the session's folder). */
const V2_READ_TOOLS = new Set(["read", "grep", "glob"]);

/** The app's tool servers by name: OpenCode 2's form (mcp.servers), or 1.19's. */
const appServers = (app) => {
  const mcp = app && isObject(app.mcp) ? app.mcp : null;
  if (!mcp) return {};
  return isObject(mcp.servers) ? mcp.servers : mcp;
};

/** OpenCode 2's tool list (built-ins and its tool servers' tools, each with its server as `options.namespace`), counted
 * by name, or null when it can't be had in 5 s. Read at each call: tool servers' tools arrive after it starts. */
async function toolCounts(ctx) {
  let timer;
  try {
    const list = await Promise.race([
      Promise.resolve().then(() => ctx.tool.list()),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), ASK_TIMEOUT_MS); }),
    ]);
    if (!Array.isArray(list)) return null;
    const counts = new Map();
    for (const t of list) {
      if (!t || typeof t.id !== "string") return null;
      counts.set(t.id, (counts.get(t.id) || 0) + 1);
    }
    return counts;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Is OpenCode 2's shell the fence's script, as the app wrote it? (The script itself, wherever OpenCode would take it
 * from: the plugin then hands OpenCode that one.) */
function fenceScriptOk(app) {
  const shell = app && app.shell;
  return typeof shell === "string" && fenceShellOk({ shell }, app);
}

/** Tells the app a turn ended. AUDIAL_HOOK is the hook's path, or (Windows: uv and the Python hook) a JSON list to run. */
async function runHook(id) {
  const hook = process.env.AUDIAL_HOOK;
  const body = JSON.stringify({ sessionID: id });
  let argv = [hook];
  if (hook.startsWith("[")) { try { argv = JSON.parse(hook); } catch { return; } }
  await new Promise((resolve) => execFile(argv[0], [...argv.slice(1), "opencode", "turn-end", body], { timeout: 5000, windowsHide: true }, () => resolve()));
}

/** The end of a turn in OpenCode 2: its session's execution ended (superseded: a new message took over, so the turn goes
 * on). */
const TURN_ENDS = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

/** The app's own word for each permission OpenCode 2 decides (the last rule that matches wins, as in OpenCode): its
 * `permission` map (bash is OpenCode 2's shell) and its `permissions` rules. Null where the app says nothing. */
function appRule(app, action) {
  let effect = null;
  const map = app && isObject(app.permission) ? app.permission : {};
  for (const [key, v] of Object.entries(map)) {
    if (typeof v === "string" && (key === action || (key === "bash" && action === "shell") || globMatch(key, action))) effect = v;
  }
  for (const r of Array.isArray(app && app.permissions) ? app.permissions : []) {
    if (isObject(r) && typeof r.action === "string" && typeof r.effect === "string" && globMatch(r.action, action)) effect = r.effect;
  }
  return effect;
}
const globMatch = (pattern, s) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s").test(s);

/** Tells the app the plugin has started, with its fence in place (the terminal view: the app stops an OpenCode whose
 * plugin never does). */
function reportReady() {
  const socketPath = process.env.AUDIAL_APP_SOCKET;
  if (!socketPath) return;
  const launch = encodeURIComponent(process.env.AUDIAL_LAUNCH_ID || "");
  const req = http.request({ socketPath, path: `/hook/opencode/plugin-ready?launch=${launch}`, method: "POST",
    headers: { "content-type": "application/json", "content-length": 2 } }, (res) => res.resume());
  req.setTimeout(ASK_TIMEOUT_MS, () => req.destroy());
  req.on("error", () => {});
  req.end("{}");
}

/** OpenCode 2 runs this as it loads the plugin. If any part of the fence can't be put in place (a newer OpenCode that
 * changed what plugins get, say), every tool is refused where that still can be, and the error goes back to OpenCode,
 * which then lists the plugin as failed (the chat view checks it before the first message; the terminal view's app
 * waits for reportReady). */
async function setup(ctx) {
  try {
    return await fence(ctx);
  } catch (e) {
    try {
      await ctx.tool.hook("execute.before", async () => { throw new Error(NOT_LOADED_MESSAGE); });
    } catch { /* not even that: OpenCode lists the plugin as failed */ }
    throw e;
  }
}

async function fence(ctx) {
  const app = appConfig();
  const servers = Object.keys(appServers(app));
  const directory = ctx && ctx.location && ctx.location.directory;

  const refusal = async (e) => {
    const tool = e && e.tool;
    if (typeof tool !== "string") return TOOL_OFF_MESSAGE;
    const ns = e.info && e.info.options ? e.info.options.namespace : undefined;
    const server = servers.find((s) => tool.startsWith(toolPrefix(s)));
    // A tool server's tool names its server; OpenCode's own have none, or one of OpenCode's.
    if (server ? ns !== server : !V2_TOOLS.has(tool) || (ns !== undefined && !String(ns).startsWith("opencode"))) return TOOL_OFF_MESSAGE;
    const counts = await toolCounts(ctx);
    if (!counts) return TOOL_OFF_MESSAGE;
    if (counts.get(tool) === 1) return null;
    return server ? TOOL_OFF_MESSAGE : SHADOWED_MESSAGE;
  };

  await ctx.tool.hook("execute.before", async (e) => {
    const no = await refusal(e);
    if (no) throw new Error(no);
    const tool = e.tool;
    const args = e.input;
    if (tool === "shell") {
      // The shell is checked again (and forced) as the command starts (create.before).
      if (!fenceScriptOk(app) || !args || typeof args.command !== "string") throw new Error(COMMAND_FENCE_MESSAGE);
      // In the background (or kept running), a command goes on past the end of the turn.
      const off = (v) => v === undefined || v === false;
      if (!off(args.background) || !off(args.persistent)) throw new Error(BACKGROUND_MESSAGE);
      // One still running when OpenCode stops waiting for it moves to the background too: it waits the longest it can.
      args.timeout = SHELL_WAIT_MS;
      return;
    }
    if (V2_READ_TOOLS.has(tool)) {
      if (!readAllowed(args ? args.path : null, directory)) throw new Error(READ_OFF_MESSAGE);
      return;
    }
    const read = Object.prototype.hasOwnProperty.call(V2_FILE_TOOLS, tool) ? V2_FILE_TOOLS[tool] : null;
    if (!read) return;
    const paths = read(args);
    if (!paths) throw new Error(FENCE_MESSAGE);
    const body = JSON.stringify({ tool, cwd: typeof directory === "string" ? directory : null, paths });
    if (!(await appAllows(body))) throw new Error(FENCE_MESSAGE);
  });

  // Every command OpenCode 2 starts: the fence's script runs it, and it doesn't get the server's password (the chat
  // view's server runs outside the sandbox, and its environment is each command's).
  await ctx.shell.hook("create.before", (e) => {
    if (!e) return;
    if (!fenceScriptOk(app)) throw new Error(COMMAND_FENCE_MESSAGE);
    e.shell = app.shell;
    if (isObject(e.env)) {
      e.env.OPENCODE_SERVER_PASSWORD = "";
      e.env.OPENCODE_PASSWORD = "";
    }
  });

  // "Always allow" in OpenCode 2's own terminal app saves a rule for good (in its database, for the folder), which would
  // then skip cards in later runs and in the chat view (where Audial's jobs are decided on their card). Whatever a
  // saved rule says, the app's own word stands: what it asks about is asked, what it refuses is refused.
  await ctx.permission.hook("evaluate", (e) => {
    if (!e || typeof e.action !== "string") return;
    const want = appRule(app, e.action);
    if (want === "deny") e.effect = "deny";
    else if (want === "ask" && e.effect === "allow") e.effect = "ask";
  });

  // Only Assist's tool servers, as the app wrote them (none without the app's config).
  await ctx.mcp.transform((ed) => {
    const mine = appServers(app);
    for (const entry of ed.list()) {
      const name = Array.isArray(entry) ? entry[0] : entry;
      if (!Object.prototype.hasOwnProperty.call(mine, name)) ed.remove(name);
    }
    for (const [name, spec] of Object.entries(mine)) ed.set(name, structuredClone(spec));
  });

  // The model is offered only the tools that would run (the app's rules hide most of the others; a worktree tool's
  // permission is "edit", which they don't).
  await ctx.tool.transform((ed) => {
    for (const t of ed.list()) {
      const id = t && t.id;
      if (typeof id === "string" && !V2_TOOLS.has(id) && !servers.some((s) => id.startsWith(toolPrefix(s)))) ed.remove(id);
    }
  });

  // The terminal view: the app hears the plugin has started, then the end of each turn of the user's own session (not
  // a sub-agent's).
  if (!process.env.AUDIAL_HOOK || !process.env.AUDIAL_APP_SOCKET || !ctx.event) return undefined;
  const ac = new AbortController();
  const children = new Set();
  const isChild = async (id) => {
    if (children.has(id)) return true;
    try {
      const s = await ctx.session.get({ sessionID: id });
      return Boolean(s && s.parentID);
    } catch {
      return false; // can't tell: report it
    }
  };
  const events = ctx.event.subscribe({ signal: ac.signal });
  void (async () => {
    try {
      for await (const ev of events) {
        const data = ev && ev.data;
        if (!data || typeof data.sessionID !== "string") continue;
        if (ev.type === "session.created" && data.parentID) { children.add(data.sessionID); continue; }
        if (!TURN_ENDS.has(ev.type) || data.reason === "superseded") continue;
        if (await isChild(data.sessionID)) continue;
        await runHook(data.sessionID);
      }
    } catch { /* the stream ended: OpenCode is closing */ }
  })();
  reportReady();
  return () => ac.abort();
}

export default { id: "audial.assist", setup, server: AudialAssist };
