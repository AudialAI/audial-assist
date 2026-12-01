/** Quote one word for sh: 'it'\''s' style, safe for any path. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * A command for the agent's shell (Claude Code's hook command). macOS: each word sh-quoted. Windows: each word in double
 * quotes with forward slashes, which Git Bash and cmd.exe both read the same way (uv and Python take either slash).
 */
export function commandLine(argv: string[], platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return argv.map(shq).join(" ");
  return argv.map((a) => `"${a.replace(/\\/g, "/")}"`).join(" ");
}

/** A TOML value from a JS value: strings and arrays as JSON (valid TOML), objects as inline tables. */
export function toml(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(toml).join(", ")}]`;
  if (v && typeof v === "object") {
    const parts = Object.entries(v as Record<string, unknown>).map(([k, x]) => `${tomlKey(k)} = ${toml(x)}`);
    return `{ ${parts.join(", ")} }`;
  }
  return JSON.stringify(v);
}

export function tomlKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}
