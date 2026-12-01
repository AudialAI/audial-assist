import { execFile } from "node:child_process";
import { spawnable } from "./spawnable";

export interface RunResult { code: number | null; stdout: string; stderr: string; error?: string }

/** Run a short command; never throws. */
export function run(file: string, args: string[], env: Record<string, string>, timeoutMs = 10_000, cwd?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const s = spawnable(file, args, env);
    execFile(s.file, s.args, { env, timeout: timeoutMs, maxBuffer: 4 << 20, cwd, windowsHide: true, windowsVerbatimArguments: s.verbatim }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr), error: err && code === null ? String(err.message) : undefined });
    });
  });
}
