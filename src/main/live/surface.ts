// Installing Audial's control surface into Live and checking it, through audial-live's own CLI (run by uv).
import fs from "node:fs";
import path from "node:path";
import { run } from "../agents/run";
import { uvPath, uvRun, wheelPath } from "../mcp/servers";

export interface DoctorJson {
  prefs: string | null;
  user_library: string;
  script: string | null;
  package: string;
  live: { version: string; round_trip_ms: number } | null;
  error: string | null;
}

// The same environment as the Live tools server (servers.ts), offline once its packages are known to be cached.
const cli = (cmd: string[], offline = false) => uvRun(offline, "--from", wheelPath(), "audial-live", ...cmd);

export async function doctor(env: Record<string, string>, offline = false): Promise<DoctorJson | null> {
  const r = await run(uvPath(), cli(["doctor", "--json"], offline), env, 120_000);
  const line = r.stdout.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  try {
    return line ? JSON.parse(line) : null;
  } catch {
    return null;
  }
}

export async function installSurface(env: Record<string, string>, offline = false): Promise<{ ok: boolean; output: string }> {
  const r = await run(uvPath(), cli(["install"], offline), env, 300_000);
  return { ok: r.code === 0, output: (r.code === 0 ? r.stdout : r.stderr || r.stdout || r.error || "").trim() };
}

function plistVersion(plist: string): string | null {
  try {
    const xml = fs.readFileSync(plist, "utf8");
    const m = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

const cmpVersion = (a: string, b: string) => {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 4; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  return 0;
};

export interface FoundLive { app: string; name: string; version: string }

/** Windows: a file's version as Windows states it (its version resource), through PowerShell. */
async function fileVersion(file: string): Promise<string | null> {
  const ps = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const r = await run(ps, ["-NoProfile", "-NonInteractive", "-Command", `(Get-Item -LiteralPath '${file.replace(/'/g, "''")}').VersionInfo.ProductVersion`], process.env as Record<string, string>, 15_000);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Windows: Live is <root>\\Ableton\\Live 12 Suite\\Program\\Ableton Live 12 Suite.exe, its root ProgramData (the default) or
 * Program Files. The version is the .exe's own (12.4.16), else the folder's (12). */
export async function findLiveWindows(roots: string[], versionOf: (exe: string) => Promise<string | null> = fileVersion): Promise<FoundLive[]> {
  const out: FoundLive[] = [];
  for (const root of roots) {
    let folders: string[] = [];
    try { folders = fs.readdirSync(path.join(root, "Ableton")).filter((n) => /^Live \d+/.test(n)); } catch { continue; }
    for (const folder of folders) {
      const prog = path.join(root, "Ableton", folder, "Program");
      let exes: string[] = [];
      try { exes = fs.readdirSync(prog).filter((n) => /^Ableton Live.*\.exe$/i.test(n)); } catch { continue; }
      for (const e of exes) {
        const app = path.join(prog, e);
        const v = (await versionOf(app).catch(() => null))?.match(/^\d+(?:\.\d+){0,2}/)?.[0] ?? folder.match(/^Live (\d+)/)![1];
        out.push({ app, name: e.replace(/\.exe$/i, ""), version: v });
      }
    }
  }
  return out.sort((a, b) => cmpVersion(a.version, b.version));
}

export async function findLive(appsDir = "/Applications"): Promise<FoundLive[]> {
  if (process.platform === "win32") {
    const roots = [process.env.ProgramData || "C:\\ProgramData", process.env.ProgramFiles || "C:\\Program Files"];
    return findLiveWindows([...new Set(roots)]);
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(appsDir).filter((n) => /^Ableton Live.*\.app$/.test(n));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const app = path.join(appsDir, n);
    let v = plistVersion(path.join(app, "Contents", "Info.plist"));
    if (!v) {
      const r = await run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", path.join(app, "Contents", "Info.plist")], {});
      v = r.code === 0 ? r.stdout.trim() : null;
    }
    const num = v?.match(/^\d+(?:\.\d+)*/)?.[0]; // Live adds a build stamp: "12.4.16 (2026-10-30_e33287a1c7)"
    if (num) out.push({ app, name: n.replace(/\.app$/, ""), version: num });
  }
  return out.sort((a, b) => cmpVersion(a.version, b.version));
}
