// Error reports without anything personal in them. What is kept: the error's type (TypeError, LiveCallError), a plain
// error code when it has one (ENOENT), and the stack's frames: function names that look like code, and locations
// inside the app's own files (relative to the app). What is dropped: the message (it can hold a set, track or clip
// name, a path or what the producer typed), every other path, anything that doesn't look like code, and the user's
// name wherever it shows. Scrubbing is idempotent, so the allowlist scrubs every stack again on its way out.

export interface ScrubContext {
  /** Where the app's own files are: the packaged app (app.asar) and, in development, the repo. */
  appRoots: string[];
  home: string;
  /** The account's short name (it can be part of a path or, rarely, of a name in code). */
  user: string;
}

const MAX_FRAMES = 30;
const NAME = /^[A-Za-z_$][\w$]{0,60}$/;
const CODE = /^[A-Z][A-Z0-9_]{1,40}$/;
/** A function's name as V8 writes it: `f`, `Foo.bar`, `Object.<anonymous>`, `new Foo`, `async f`, `Foo.bar [as baz]`. */
const FN = /^(?:async )?(?:new )?[A-Za-z_$<][\w$.<>]{0,120}(?: \[as [A-Za-z_$][\w$]{0,60}\])?$/;
const KEEP_LOC = /^(?:<anonymous>|native|index \d{1,4}|<path>|node:[\w/.-]{1,100}(?::\d{1,7}:\d{1,7})?|app\/[\w.@/-]{1,200}:\d{1,7}:\d{1,7})$/;
const SAFE_REL = /^[\w.@/-]{1,200}$/;

const slashes = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
const isWin = (p: string) => /^[A-Za-z]:\//.test(p);

function mentionsUser(s: string, ctx: ScrubContext): boolean {
  const u = ctx.user.trim().toLowerCase();
  return u.length >= 2 && s.toLowerCase().split(/[^a-z0-9_$-]+/).includes(u);
}

/** A frame's location: kept when it is the app's own file (made relative), Node's or V8's; otherwise <path>. */
function location(raw: string, ctx: ScrubContext): string {
  if (KEEP_LOC.test(raw) && !mentionsUser(raw, ctx)) return raw;
  let loc = raw;
  if (loc.startsWith("file://")) {
    loc = loc.slice("file://".length);
    try { loc = decodeURI(loc); } catch { return "<path>"; }
    if (/^\/[A-Za-z]:\//.test(loc)) loc = loc.slice(1); // file:///C:/…
  }
  const m = loc.match(/^(.*?)(:\d{1,7}:\d{1,7})$/);
  if (!m) return "<path>";
  const [, file, lineCol] = m;
  const f = slashes(file);
  for (const root of ctx.appRoots.map(slashes).filter(Boolean)) {
    const win = isWin(root);
    const inside = win ? f.toLowerCase().startsWith(root.toLowerCase() + "/") : f.startsWith(root + "/");
    if (!inside) continue;
    const rel = f.slice(root.length + 1);
    if (!SAFE_REL.test(rel) || rel.split("/").includes("..") || mentionsUser(rel, ctx)) return "<path>";
    return `app/${rel}${lineCol}`;
  }
  return "<path>";
}

function frame(line: string, ctx: ScrubContext): string | null {
  const m = line.match(/^\s*at\s+(.*?)\s*$/);
  if (!m) return null;
  const rest = m[1];
  const call = rest.match(/^(.*?) \((.*)\)$/);
  if (!call) return `    at ${location(rest, ctx)}`;
  const [, fn, loc] = call;
  const name = fn === "<fn>" || (FN.test(fn) && !mentionsUser(fn, ctx)) ? fn : "<fn>";
  return `    at ${name} (${location(loc, ctx)})`;
}

function render(name: string, code: string | null, stack: string, ctx: ScrubContext): string {
  const frames = String(stack ?? "").split(/\r?\n/).map((l) => frame(l, ctx)).filter((f): f is string => f !== null);
  const safeName = NAME.test(name) && !mentionsUser(name, ctx) ? name : "Error";
  return [code ? `${safeName} (${code})` : safeName, ...frames.slice(0, MAX_FRAMES)].join("\n");
}

/** A stack as text (from the window, or one scrubbed before): its first line gives the type and code, if plain. */
export function scrubStack(stack: string, ctx: ScrubContext): string {
  const first = String(stack ?? "").split(/\r?\n/, 1)[0] ?? "";
  const head = first.match(/^([A-Za-z_$][\w$]{0,60})(?: \(([A-Z][A-Z0-9_]{1,40})\))?(?=:|$)/);
  return render(head?.[1] ?? "Error", head?.[2] ?? null, stack, ctx);
}

/** The scrubbed stack of something thrown, or undefined when it has none (only the category goes then). */
export function errorStack(err: unknown, ctx: ScrubContext): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { name?: unknown; code?: unknown; stack?: unknown };
  if (typeof e.stack !== "string") return undefined;
  const name = typeof e.name === "string" ? e.name : "Error";
  const code = typeof e.code === "string" && CODE.test(e.code) ? e.code : null;
  return render(name, code, e.stack, ctx);
}
