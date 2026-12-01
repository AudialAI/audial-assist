import fs from "node:fs";
import path from "node:path";

/** The name of the PATH variable in `env`: Windows keeps it as "Path" (any case), everything else as "PATH". */
export function pathKey(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
}

/** The first executable called `name` on the PATH. On Windows, `name` plus one of PATHEXT's extensions (.exe, .cmd…):
 * never the bare name, which npm writes as a sh script for Git Bash. */
export function which(name: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string | null {
  const win = platform === "win32";
  const exts = win ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of (env[pathKey(env, platform)] || "").split(win ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir.replace(/^"(.*)"$/, "$1"), name + ext.toLowerCase());
      try {
        fs.accessSync(p, win ? fs.constants.F_OK : fs.constants.X_OK); // Windows has no execute bit
        if (fs.statSync(p).isFile()) return p;
      } catch {
        // not here
      }
    }
  }
  return null;
}
