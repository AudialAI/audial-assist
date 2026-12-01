// Small helpers the chat adapters share: starting the CLI, reading its lines, and image file types.
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import type { LaunchSpec } from "../../shared/types";
import { writeLaunchFiles } from "../agents/files";
import { spawnable } from "../agents/spawnable";
import { agentEnv } from "../shellenv";

export function spawnAgent(spec: LaunchSpec, baseEnv: Record<string, string>): ChildProcessWithoutNullStreams {
  writeLaunchFiles(spec);
  const env = { ...agentEnv(baseEnv), ...spec.env };
  const s = spawnable(spec.file, spec.args, env);
  return spawn(s.file, s.args, { cwd: spec.cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: s.verbatim });
}

/** Calls fn for each complete line (split on \n, UTF-8); a partial last line waits for its newline. */
export function onLines(stream: NodeJS.ReadableStream, fn: (line: string) => void): void {
  let tail = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    tail += chunk;
    let i: number;
    while ((i = tail.indexOf("\n")) >= 0) {
      const line = tail.slice(0, i);
      tail = tail.slice(i + 1);
      fn(line);
    }
  });
}

const MIMES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

export function imageMime(file: string): string | null {
  return MIMES[path.extname(file).toLowerCase()] ?? null;
}

export function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

export const KILL_GRACE_MS = 2000;

/** Windows: ends a process and every process it started (an npm shim's node starts the CLI's own program, which a
 * plain kill would leave running). */
export function killTree(pid: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== "win32") return Promise.resolve();
  const taskkill = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  return new Promise((resolve) => {
    try { execFile(taskkill, ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => resolve()); } catch { resolve(); }
  });
}

/**
 * Stops a child process: SIGTERM after `graceMs` (time to leave by itself, e.g. after its stdin closed), SIGKILL
 * `killMs` after that. Resolves once it has exited, or at most 500 ms after the SIGKILL. Windows has no signals to
 * leave on: after `graceMs` the process and its children end at once (taskkill /T /F).
 */
export function stopChild(proc: ChildProcess, opts: { graceMs?: number; killMs?: number } = {}): Promise<void> {
  const grace = opts.graceMs ?? 0;
  const killAt = grace + (opts.killMs ?? KILL_GRACE_MS);
  const gone = () => proc.exitCode !== null || proc.signalCode !== null;
  if (gone()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timers: NodeJS.Timeout[] = [];
    const done = () => { for (const t of timers) clearTimeout(t); proc.off("exit", done); resolve(); };
    proc.once("exit", done);
    const signal = (sig: NodeJS.Signals) => () => {
      if (gone()) return;
      if (process.platform === "win32" && proc.pid) { void killTree(proc.pid); return; }
      try { proc.kill(sig); } catch { /* already gone */ }
    };
    if (grace > 0) timers.push(setTimeout(signal("SIGTERM"), grace)); else signal("SIGTERM")();
    timers.push(setTimeout(signal("SIGKILL"), killAt));
    timers.push(setTimeout(done, killAt + 500));
  });
}
