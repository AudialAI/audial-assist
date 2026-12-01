// Tool details, output and error lines as a producer reads them: JSON (a tool's arguments or result, an API error)
// becomes plain words, and terminal colour codes are dropped. Anything that isn't JSON is shown exactly as written.

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

const key = (k: string) => k.replace(/_/g, " ");

function value(v: unknown): string {
  if (v === null || v === undefined) return "none";
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === "object" && !Array.isArray(x) ? `(${value(x)})` : value(x))).join(", ");
  if (typeof v === "object") return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${key(k)}: ${value(x)}`).join(", ");
  return String(v);
}

/** One line (a tool's detail) or, with `lines`, one top-level entry per line (a tool's output). */
export function plain(s: string, lines = false): string {
  const t = s.replace(ANSI, "").trim();
  if (!/^[[{]/.test(t)) return t;
  try {
    const v = JSON.parse(t);
    if (lines && v && typeof v === "object" && !Array.isArray(v)) {
      return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${key(k)}: ${value(x)}`).join("\n");
    }
    return value(v);
  } catch {
    // Not JSON: a command such as `[ -f "a b.wav" ] && rm "a b.wav"` is shown exactly as it will run.
    if (!t.endsWith("…")) return t;
    // JSON cut short (a clipped detail ends in "…"): drop its punctuation instead.
    return t.replace(/"\s*:\s*/g, ": ").replace(/,\s*(?=["{[])/g, ", ").replace(/[{}[\]"]/g, "").trim();
  }
}

/** The deepest "message" string in a JSON value (an API error's own words), or null. */
function innermostMessage(v: unknown, depth = 0): { text: string; depth: number } | null {
  if (!v || typeof v !== "object") return null;
  let best: { text: string; depth: number } | null = null;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const found = k === "message" && typeof x === "string" && x.trim() ? { text: x.trim(), depth } : innermostMessage(x, depth + 1);
    if (found && (!best || found.depth > best.depth)) best = found;
  }
  return best;
}

/**
 * An error line in plain words: JSON in it (`API Error: 529 {"type":"error","error":{…"message":"Overloaded"}}`)
 * becomes its innermost message ("API Error: 529 — Overloaded"), or is dropped when it has none.
 */
export function plainError(text: string): string {
  const t = text.replace(ANSI, "").trim();
  const start = t.search(/\{\s*"/);
  if (start < 0) return t;
  const before = t.slice(0, start).replace(/[\s:\u2013\u2014-]+$/, "");
  const end = t.lastIndexOf("}");
  let message: string | null = null;
  let after = "";
  if (end > start) {
    try {
      message = innermostMessage(JSON.parse(t.slice(start, end + 1)))?.text ?? null;
      after = t.slice(end + 1).trim();
    } catch { /* cut short, or not quite JSON: the JSON part goes */ }
  }
  const words = [before, message].filter(Boolean).join(" — ");
  return [words, after].filter(Boolean).join(" ") || "The assistant reported an error.";
}
