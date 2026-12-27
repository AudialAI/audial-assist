/** The fence around the agents' own command and file tools: they may write only in the set's work folder and temp
 * folders, so every change they make can be recorded and undone. Checks a path, answers Claude Code's gate before a file
 * edit, and builds the macOS sandbox profile. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FENCE_MESSAGE = "Assist lets you change files only in this set's work folder, so every change can be undone. To save, move, rename or remove a file anywhere else, use the files tool.";
/** What an agent is told when it asks to run a command outside the fence (Codex: chat/codex.ts). */
export const COMMAND_FENCE_MESSAGE = "Assist runs commands only inside this set's work folder, so every change can be undone. Do the work there, then use the files tool to put results anywhere else.";

const fold = (s: string) => (process.platform === "darwin" ? s.toLowerCase() : s);

const MAX_LINKS = 40; // the kernel's own limit (ELOOP)

/** A path's parts after its root ("/", or "C:\\" on Windows, where either slash separates), "." left out. */
const partsOf = (s: string) => s.split(process.platform === "win32" ? /[\\/]/ : "/").filter((x) => x !== "" && x !== ".");

/**
 * Where a write to `p` would really land, found the way the kernel finds it: part by part from the root. A link is
 * followed where it is met (its target's parts go in front of the rest; an absolute target starts again at its root),
 * and ".." goes to the parent of the real location so far, never of the text. A part that isn't there is taken as
 * the new folder or file a write would make, and the walk goes on (a later ".." can climb back to links). More than
 * MAX_LINKS links: nowhere (null).
 */
function realLocation(p: string): string | null {
  const abs = path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`;
  let cur = path.parse(abs).root;
  const rest = partsOf(abs.slice(cur.length));
  let links = 0;
  while (rest.length) {
    const part = rest.shift()!;
    if (part === "..") { cur = path.dirname(cur); continue; }
    const next = path.join(cur, part);
    let target: string | null = null;
    try { if (fs.lstatSync(next).isSymbolicLink()) target = fs.readlinkSync(next); } catch { /* not there: a write makes it */ }
    if (target === null) { cur = next; continue; }
    if (++links > MAX_LINKS) return null;
    if (path.isAbsolute(target)) cur = path.parse(target).root; // a relative target is read from the link's real folder (cur)
    rest.unshift(...partsOf(target.slice(path.isAbsolute(target) ? cur.length : 0)));
  }
  return cur;
}

const within = (here: string, root: string) => {
  const h = fold(here);
  const r = fold(root);
  return h === r || h.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
};

/**
 * Is `p` (judged by where it really is) in, or the same as, one of `roots`? A path with ".." is judged twice: as the
 * kernel reads it, and as a tool that tidies the path first (Node's path.resolve) would write it. It is inside only if
 * both are.
 */
export function insideRoots(p: string, roots: string[]): boolean {
  const real = roots.map(realLocation).filter((r): r is string => r !== null);
  const readings = partsOf(p).includes("..") ? [p, path.resolve(p)] : [p];
  return readings.every((r) => {
    const here = realLocation(r);
    return here !== null && real.some((root) => within(here, root));
  });
}

/** Can an agent's own commands be fenced here? Only on macOS, by its sandbox (seatbeltProfile). Anywhere else every
 * agent's commands are off (the spec's non-goal: no fence, no commands); their file edits are still judged here. */
export const commandsFenced = (platform: NodeJS.Platform = process.platform) => platform === "darwin";

/**
 * Where a file edit an agent asks the app about may go: the work folder of the assistant the app is running, and only
 * when the request comes from that launch. An assistant the app has already replaced gets nowhere, so every edit it
 * asks about is refused.
 */
export function editRoots(launch: string | null, running: { launchId: string | null; dir: string } | null): string[] {
  return running && launch && launch === running.launchId ? [running.dir] : [];
}

/** Is a file a tool names inside `roots`? Only a non-empty string can be. A relative one is read from `cwd` (none:
 * no); one starting with ~ also from the home folder, in case the tool expands it. */
function fileInside(f: unknown, cwd: string | null, roots: string[]): boolean {
  if (typeof f !== "string" || !f) return false;
  if (path.isAbsolute(f)) return insideRoots(f, roots);
  if (!cwd) return false;
  const home = f === "~" || /^~[\\/]/.test(f) ? [`${os.homedir()}${f.slice(1)}`] : [];
  return [`${cwd}${path.sep}${f}`, ...home].every((g) => insideRoots(g, roots)); // as written: ".." kept for the walk
}

const absolute = (cwd: unknown) => (typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : null);

/** A PreToolUse hook's refusal, as Claude Code reads it: the fence's words go to the agent. */
const EDIT_DENIED = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
  permissionDecisionReason: FENCE_MESSAGE } });

/**
 * The app's reply to Claude Code's hook before a file edit (Edit, Write, MultiEdit, NotebookEdit; hooks/audial-gate):
 * "" when the file is inside `roots` (no objection: Claude Code's own permissions still apply), otherwise the hook's
 * deny with FENCE_MESSAGE. It fails closed: no path, one that isn't a string, or a body it can't read is refused. A
 * relative path is read from the hook's `cwd` (none: refused); one starting with ~ also from the home folder, in case
 * the tool expands it.
 */
export function preEditReply(payload: unknown, roots: string[]): string {
  try {
    const p = payload as { cwd?: unknown; tool_input?: Record<string, unknown> } | null;
    const input = p?.tool_input;
    if (!input || typeof input !== "object") return EDIT_DENIED;
    const named = ["file_path", "notebook_path"].filter((k) => k in input).map((k) => input[k]);
    const cwd = absolute(p?.cwd);
    return named.length && named.every((f) => fileInside(f, cwd, roots)) ? "" : EDIT_DENIED;
  } catch {
    return EDIT_DENIED;
  }
}

/**
 * The app's reply to OpenCode's plugin before a file edit (resources/opencode-plugin.js): "allow" when every path the
 * edit names is inside `roots`, otherwise "deny" (the plugin refuses anything but "allow"). The body is
 * `{ tool, cwd, paths }`: the session's folder, which a relative path is read from, and every file the tool would
 * write (a patch's moves' new names too). It fails closed like preEditReply: no paths, one that isn't a string, or a
 * body it can't read is refused.
 */
export function pluginEditReply(payload: unknown, roots: string[]): "allow" | "deny" {
  try {
    const p = payload as { cwd?: unknown; paths?: unknown } | null;
    const paths = p?.paths;
    if (!Array.isArray(paths) || !paths.length) return "deny";
    const cwd = absolute(p?.cwd);
    return paths.every((f) => fileInside(f, cwd, roots)) ? "allow" : "deny";
  } catch {
    return "deny";
  }
}

/** A path as the sandbox sees it: links resolved. One that doesn't exist yet: its nearest folder that does, resolved,
 * with the rest after it. */
function real(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const up = path.dirname(abs);
    return up === abs ? abs : path.join(real(up), path.basename(abs));
  }
}
const quote = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** A macOS sandbox profile: everything allowed except writing files outside `writable`, temp folders and a few
 * devices, reading anything in `unreadable`, sending Apple Events (which would let a command have Finder delete
 * things), changing settings, connecting to other programs on this computer, and IPv6. */
export function seatbeltProfile(writable: string[], unreadable: string[] = []): string {
  const dirs = new Set<string>();
  for (const w of writable) dirs.add(real(w));
  dirs.add(real(process.env.TMPDIR || os.tmpdir()));
  dirs.add(real("/private/tmp"));
  const subpaths = [...dirs].map((d) => `(subpath ${quote(d)})`).join(" ");
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${subpaths} (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))`,
    "(deny appleevent-send)",
    // Apple Events and launching apps would let a command act outside the fence (Finder deleting a file, another app
    // saving one), so the services behind them are cut off too. Running osascript and open is refused outright, so they fail
    // at once with a clear error instead of hanging.
    '(deny mach-lookup (global-name "com.apple.coreservices.appleevents"))',
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name-prefix "com.apple.lsd."))',
    '(deny process-exec (literal "/usr/bin/osascript") (literal "/usr/bin/open"))',
    // Settings: `defaults write` (and any program's own) has cfprefsd, outside the sandbox, write the plist for it.
    // cfprefsd checks this operation against the caller's sandbox; reading settings stays.
    "(deny user-preference-write)",
    // Programs on this computer that would change things outside the fence for a command: the OpenCode server running
    // it (outside the sandbox), Live's remote script, Assist's hub, local daemons. TCP and UDP to this computer's own
    // addresses ("localhost" here covers 127.0.0.1, ::1 and its network addresses) and unix sockets are cut off, and IPv6
    // as a whole: an IPv4-mapped address (::ffff:127.0.0.1) reaches a listener on 127.0.0.1 and isn't "localhost" to the
    // sandbox. The internet stays, over IPv4, and so do name lookups (the system's DNS service, the one socket left).
    '(deny network-outbound (remote ip "localhost:*"))',
    '(deny network-outbound (remote tcp6 "*:*"))',
    '(deny network-outbound (remote udp6 "*:*"))',
    "(deny network-outbound (remote unix-socket))",
    '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
    // What a command mustn't read: Live's session folder (its token lets a client drive Live, unrecorded).
    ...unreadable.map((u) => `(deny file-read* (subpath ${quote(real(u))}))`),
  ].join("\n");
}
