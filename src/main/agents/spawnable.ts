// Starting a command on Windows. An agent installed with npm is a .cmd shim, and Windows can only run a .cmd through
// cmd.exe, which reads its command line again (a set named "Drums & Bass" would split it). So an npm shim runs its
// target directly (its script with node, or the program it names); any other .cmd goes through cmd.exe with every
// argument escaped (as cross-spawn does). Programs (.exe), and everything on macOS, run as they are.
import fs from "node:fs";
import path from "node:path";
import { which } from "./which";

export interface Spawnable {
  file: string;
  args: string[];
  /** The arguments are one command line already (cmd.exe /d /s /c "…"): pass them as they are (windowsVerbatimArguments). */
  verbatim?: boolean;
}

// cmd-shim's last line: `"%_prog%"  "%dp0%\node_modules\pkg\bin\x.js" %*` (node), or `"%dp0%\…\x.exe" %*` (a program).
const NODE_SHIM = /"%_prog%"\s+"%dp0%\\([^"]+)"\s+%\*/i;
const PROGRAM_SHIM = /^\s*(?:@)?"%(?:dp0%|~dp0)\\?([^"]+\.exe)"\s+%\*/im;
const META = /([()\][%!^"`<>&|;, *?])/g;

function escapeArg(arg: string): string {
  // Backslashes before a quote (and at the end) are doubled, quotes escaped, then the whole quoted; then cmd.exe's
  // metacharacters escaped twice: once for this command line, once for the batch file's own %*.
  let a = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  a = `"${a}"`;
  return a.replace(META, "^$1").replace(META, "^$1");
}

/** The command line cmd.exe /d /s /c runs (inside its own quotes) for `file` with `args`. */
export function cmdLine(file: string, args: string[]): string {
  return `"${[file.replace(META, "^$1"), ...args.map(escapeArg)].join(" ")}"`;
}

export function spawnable(file: string, args: string[], env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): Spawnable {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { /* run it through cmd.exe below */ }
  const dir = path.dirname(file);
  const under = (rel: string) => path.join(dir, ...rel.split(/[\\/]/));
  const node = NODE_SHIM.exec(text);
  if (node) {
    const local = path.join(dir, "node.exe");
    const prog = fs.existsSync(local) ? local : which("node", env, platform) ?? "node";
    return { file: prog, args: [under(node[1]), ...args] };
  }
  const program = PROGRAM_SHIM.exec(text);
  if (program) return { file: under(program[1]), args };
  const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
  return { file: comspec, args: ["/d", "/s", "/c", cmdLine(file, args)], verbatim: true };
}
