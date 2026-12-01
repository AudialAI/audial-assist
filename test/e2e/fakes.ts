import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, WIN } from "./helpers";

/**
 * A command in `bin` that runs a node script with fixed leading arguments: on macOS a sh wrapper; on Windows an npm
 * style .cmd shim (what an agent installed with npm is), which the app runs with node directly.
 */
export function nodeCommand(bin: string, name: string, script: string, lead: string[]): string {
  const mod = path.join(bin, "node_modules", "fake", `${name}.mjs`);
  fs.mkdirSync(path.dirname(mod), { recursive: true });
  fs.writeFileSync(mod, `process.argv.splice(2, 0, ...${JSON.stringify(lead)});\nawait import(${JSON.stringify(pathToFileURL(script).href)});\n`);
  if (WIN) {
    const shim = path.join(bin, `${name}.cmd`);
    fs.writeFileSync(shim, [
      "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake\\${name}.mjs" %*`, "",
    ].join("\r\n"));
    return shim;
  }
  const sh = path.join(bin, name);
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${mod}" "$@"\n`, { mode: 0o755 });
  return sh;
}

/** Fake agents and a fake uv in <home>/bin, each running a node script (test/fakes). */
export function fakeBin(home: string): { bin: string; agentLog: string; uvLog: string; uv: string } {
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const agent = path.join(ROOT, "test", "fakes", "fake-agent.mjs");
  for (const name of ["claude", "codex", "opencode"]) nodeCommand(bin, name, agent, [name]);
  // macOS: a login shell that answers at once (a real `sh -il` without a terminal can stall). Windows has none.
  if (!WIN) fs.writeFileSync(path.join(bin, "fakeshell"), `#!/bin/sh\nprintf '__AFL_ENV__'; env -0\n`, { mode: 0o755 });
  const uvLog = path.join(home, "uv.log");
  const uv = nodeCommand(bin, "uv", path.join(ROOT, "test", "fakes", "fake-uv.mjs"), [uvLog, home]);
  return { bin, agentLog: path.join(home, "agent.log"), uvLog, uv };
}

export function agentStarts(log: string): { name: string; args: string[]; cwd: string; env: Record<string, string> }[] {
  try {
    return fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** The app's environment for a test: the fakes first on the PATH, and (Windows) every per-user folder under the home. */
export function appEnv(home: string, f: { bin: string; agentLog: string; uv: string }, extra: Record<string, string> = {}): Record<string, string> {
  const platform: Record<string, string> = WIN
    ? { PATH: [f.bin, path.dirname(process.execPath), path.join(process.env.SystemRoot || "C:\\Windows", "System32")].join(";"),
      USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") }
    : { SHELL: path.join(f.bin, "fakeshell"), PATH: `${f.bin}:/usr/bin:/bin` };
  return { HOME: home, ...platform, AUDIAL_UV: f.uv, FAKE_AGENT_LOG: f.agentLog, AUDIAL_TEST_OPEN_EXTERNAL: "log", ...extra };
}
