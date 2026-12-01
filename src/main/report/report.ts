// Report a problem (Help): the plain-text report the producer saves and emails to Audial themselves. The app sends
// nothing. It holds the app's versions, the AI and Live it works with, the usage-data choice, the last error and the
// end of main.log, and nothing personal.
//
// main.log names steps, versions and outcomes, never what the producer says (applog.ts). But some of its lines carry an
// error's message (a failed step, "couldn't start", a notice, a tool server's error, the updater's), and a message can
// hold a path, a set or track name, the account's name or a key. So every value that isn't a fixed word goes through
// scrubText:
// - paths: every absolute path (macOS or Windows, quoted or not, spaces and all) becomes <path>, except inside the app's
//   own install location, which stays (with the home as ~);
// - the account's short name becomes <user> wherever it shows;
// - the Audial key, uid and email, and anything that looks like a key, token or password, become <redacted> or
//   <token>; email addresses <email>;
// - the set, track and clip names Live shows now become <name>;
// - terminal colours and control characters go.
// When it can't tell where a path ends, it takes out more rather than less: to the closing quote or bracket that ends
// the line, else to the end of the line.
import fs from "node:fs";
import path from "node:path";
import { APP_NAME, CONTACT } from "../../shared/brand";
import type { TelemetryView } from "../../shared/telemetry";
import { AGENT_NAMES, type AgentId } from "../../shared/types";
import type { ErrorRecord } from "./lasterror";

export interface ReportScrub {
  /** The app's own install location (and, in development, the repo): paths inside it are kept. */
  appRoots: string[];
  /** The home folder (and its other spellings, such as a test home): shown as ~ inside the app's own paths. */
  homes: string[];
  /** The account's short name, and the home folder's own name when it differs: shown as <user>. */
  users: string[];
  /** Exact strings to take out wherever they show: the Audial key, uid and email, the computer's name. */
  secrets: string[];
  /** The set, track and clip names Live shows now. */
  names: string[];
}

export interface ReportFacts {
  savedAt: Date;
  appVersion: string;
  /** Where the app is installed (the .app on macOS, its folder on Windows), or null. */
  installedAt: string | null;
  system: { os: string; version: string; arch: string };
  versions: { electron?: string; chrome?: string; node?: string };
  /** The AI chosen in the app (null before the first run chose one). */
  agent: AgentId | null;
  /** Its CLI's version, when the app already asked it (never asked again for the report). */
  cliVersion: string | null;
  /** Live and the control surface as the last connection said (kept after Live goes away); the bundled audial-live. */
  live: { connected: boolean; version: string | null; surface: string | null; bundled: string | null };
  usage: TelemetryView;
  lastError: ErrorRecord | null;
  /** main.log's last lines as they are on disk (readLogTail): buildReport scrubs them. */
  log: string[];
}

const MAX_LINES = 300;
const MAX_LOG_BYTES = 64 * 1024;
const MAX_LINE = 2000;
/** How much of each log file is read: enough for 300 lines, never the whole file. */
const READ_BYTES = 512 * 1024;

const INTRO = [
  `Nothing in this file has been sent anywhere: ${APP_NAME} saved it on this computer, for you to send yourself.`,
  "It holds the app's versions, the AI and Live it works with, the last error and the end of the app's log, with paths,",
  "names and keys taken out: nothing you typed, and no set, track, clip or file names.",
  `To send it, attach it to an email to ${CONTACT}, and say what you were doing when it went wrong.`,
];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const segments = (p: string) => p.split(/[\\/]+/).filter(Boolean);
/** A folder as a pattern: either slash, repeated or JSON-escaped, any case (Windows and macOS compare names that way). */
const folderPattern = (p: string) => (/^[\\/]/.test(p) ? "[\\\\/]+" : "") + segments(p).map(esc).join("[\\\\/]+");

/** Where a path can start: after the line's start, a space, a quote, a bracket, =, a comma, a semicolon or a colon. */
const PATH_START = /(^|[\s'"`([{<=,;:])(file:\/\/|(?:\\\\\?\\)?[A-Za-z]:[\\/]|\\{2,}(?=[^\s\\/])|~[\\/]|\/(?=[^\s/]))/g;
const CLOSERS: Record<string, string> = { "'": "'", '"': '"', "`": "`", "(": ")", "[": "]", "{": "}", "<": ">" };
/** What can follow the app's own folder in a path that is kept: no spaces, quotes or brackets. */
const APP_REST = /^[^\s'"`()<>[\]{}|*?]*/;

/** Where a path that starts at `start` ends: at the last matching quote or bracket on the line, else the line's end. */
function pathEnd(line: string, start: number, before: string): number {
  const close = CLOSERS[before];
  if (close) {
    const j = line.lastIndexOf(close);
    if (j > start) return j;
  }
  return line.length;
}

/** The start of `candidate` that is a path inside the app's own install location, or null. */
function appPath(candidate: string, s: ReportScrub): string | null {
  for (const root of s.appRoots) {
    if (!segments(root).length) continue;
    const m = candidate.match(new RegExp(`^${folderPattern(root)}(?=[\\\\/:]|$)`, "i"));
    if (!m) continue;
    const kept = m[0] + (candidate.slice(m[0].length).match(APP_REST)?.[0] ?? "");
    return segments(kept).includes("..") ? null : kept;
  }
  return null;
}

function scrubPaths(line: string, s: ReportScrub): string {
  let out = "";
  let i = 0;
  for (;;) {
    PATH_START.lastIndex = i;
    const m = PATH_START.exec(line);
    if (!m) break;
    const start = m.index + m[1].length;
    const end = pathEnd(line, start, m[1]);
    const kept = appPath(line.slice(start, end), s);
    out += line.slice(i, start) + (kept ?? "<path>");
    i = kept ? start + kept.length : end;
  }
  return out + line.slice(i);
}

/** Bearer and Basic credentials, and fields named like a secret (api_key=…, "password": "…", OPENCODE_SERVER_PASSWORD=…). */
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SECRET_FIELD = /\b([\w.-]*(?:api[_-]?key|apikey|private[_-]?key|secret|token|passw(?:or)?d|pwd|authorization|cookie|credential)[\w.-]*)(["']?\s*[:=]\s*["']?)([^\s"',;&)]+)/gi;
/** Keys with a known shape: JWTs, and the prefixes of common services' keys. */
const KEY_SHAPES = [
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bphc_[A-Za-z0-9]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
];
/** A long run of letters and digits: a key, a hash or an id (32 or more, or 20 or more in mixed case). */
const LONG_RUN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g;
const looksRandom = (t: string) => /\d/.test(t) && /[A-Za-z]/.test(t) && (t.length >= 32 || (/[a-z]/.test(t) && /[A-Z]/.test(t)));
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const URL_USER = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const QUERY_VALUE = /([?&][\w.-]+=)[^&\s#"'<>]+/g;
const CONTROL = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** A word as a whole: not part of a longer word, nor of one of the report's own <placeholders>. */
const wholeWord = (w: string) => new RegExp(`(?<![\\p{L}\\p{N}_<])${esc(w)}(?![\\p{L}\\p{N}_>])`, "giu");

function scrubLine(line: string, s: ReportScrub): string {
  let t = line.replace(CONTROL, "");
  for (const secret of s.secrets) if (secret && secret.length >= 6) t = t.replace(new RegExp(esc(secret), "gi"), "<redacted>");
  t = scrubPaths(t, s);
  t = t.replace(URL_USER, "$1<redacted>@").replace(QUERY_VALUE, "$1<redacted>");
  t = t.replace(BEARER, "$1 <redacted>").replace(SECRET_FIELD, "$1$2<redacted>");
  for (const re of KEY_SHAPES) t = t.replace(re, "<token>");
  t = t.replace(LONG_RUN, (run) => (looksRandom(run) ? "<token>" : run)).replace(EMAIL, "<email>");
  for (const n of s.names) if (n.trim().length >= 3) t = t.replace(wholeWord(n.trim()), "<name>");
  for (const h of s.homes) {
    if (segments(h).length) t = t.replace(new RegExp(`${folderPattern(h)}(?=$|[\\\\/\\s'"\`():,;\\]>])`, "gi"), "~");
  }
  for (const u of s.users) if (u.trim().length >= 2) t = t.replace(wholeWord(u.trim()), "<user>");
  return t;
}

/** Text with everything personal taken out (above), line by line. */
export function scrubText(text: string, s: ReportScrub): string {
  return String(text ?? "").split("\n").map((l) => scrubLine(l, s)).join("\n");
}

/** The last `n` lines of a log file, read from its end. */
function tailLines(file: string, n: number): string[] {
  let fd: number;
  try { fd = fs.openSync(file, "r"); } catch { return []; }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, READ_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split(/\r?\n/);
    if (len < size) lines.shift(); // cut in the middle
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-n);
  } catch {
    return [];
  } finally {
    fs.closeSync(fd);
  }
}

/** main.log's last 300 lines; when it has fewer (it was just moved to main.1.log), main.1.log's last ones before them. */
export function readLogTail(dir: string, maxLines = MAX_LINES): string[] {
  const current = tailLines(path.join(dir, "main.log"), maxLines);
  const room = maxLines - current.length - 2;
  const earlier = room > 0 ? tailLines(path.join(dir, "main.1.log"), room) : [];
  return earlier.length ? ["----- main.1.log -----", ...earlier, "----- main.log -----", ...current] : current;
}

function usageLine(u: TelemetryView): string {
  if (!u.available) return `off in this copy of the app${u.off ? ` (${u.off})` : ""}`;
  return u.choice === "share" ? "shared" : u.choice === "none" ? "not shared" : "not chosen yet";
}

/** The log's lines, scrubbed, each cut short, the newest that fit in 64 KB. */
function logLines(raw: string[], s: ReportScrub): string[] {
  if (!raw.length) return ["(main.log is empty)"];
  const lines = raw.map((l) => {
    const t = scrubLine(l, s);
    return t.length > MAX_LINE ? `${t.slice(0, MAX_LINE)}…` : t;
  });
  let from = lines.length;
  for (let bytes = 0; from > 0; from--) {
    bytes += Buffer.byteLength(lines[from - 1]) + 1;
    if (bytes > MAX_LOG_BYTES) break;
  }
  return lines.slice(from);
}

export function buildReport(f: ReportFacts, s: ReportScrub): string {
  const v = (x: string | null | undefined) => (x ? scrubText(x, s) : "unknown");
  const then = (x: string | null) => (x ? `${v(x)}${f.live.connected ? "" : " (when it was last connected)"}` : "unknown");
  const e = f.lastError;
  return [
    `${APP_NAME} problem report`,
    `Saved: ${f.savedAt.toISOString()}`,
    "",
    ...INTRO,
    "",
    "== App ==",
    `Version: ${v(f.appVersion)}`,
    `Installed at: ${v(f.installedAt)}`,
    `System: ${f.system.os} ${v(f.system.version)} (${f.system.arch})`,
    `Electron: ${v(f.versions.electron)}`,
    `Chrome: ${v(f.versions.chrome)}`,
    `Node: ${v(f.versions.node)}`,
    "",
    "== Assistant ==",
    ...(f.agent ? [`Chosen: ${AGENT_NAMES[f.agent]}`, `Version: ${v(f.cliVersion)}`] : ["Chosen: not chosen yet"]),
    "",
    "== Live ==",
    `Connected: ${f.live.connected ? "yes" : "no"}`,
    `Live: ${then(f.live.version)}`,
    `Audial control surface: ${then(f.live.surface)}`,
    `Bundled audial-live: ${v(f.live.bundled)}`,
    "",
    "== Usage data ==",
    `Choice: ${usageLine(f.usage)}`,
    "",
    "== Last error ==",
    ...(e ? [
      `What: ${e.category}`, `When: ${e.at}`, `Type: ${v(e.type)}`, `Code: ${e.code ? v(e.code) : "none"}`,
      ...(e.stack.length ? ["Stack:", ...e.stack.map((l) => scrubLine(l, s))] : ["Stack: none"]),
    ] : ["None this run."]),
    "",
    "== main.log (the last lines) ==",
    ...logLines(f.log, s),
  ].join("\n") + "\n";
}
