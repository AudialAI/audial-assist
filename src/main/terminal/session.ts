// One agent running in a pseudo-terminal. Its output goes only to the renderer's xterm.js; the main process never
// reads or parses it (the app's signals are hooks, exit codes and Live).
import { EventEmitter } from "node:events";
import type { LaunchSpec } from "../../shared/types";
import { writeLaunchFiles } from "../agents/files";
import { spawnable } from "../agents/spawnable";
import { agentEnv } from "../shellenv";

export interface PtyLike {
  pid: number;
  onData(cb: (d: string) => void): unknown;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(d: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

/** `args` as one string: a Windows command line, passed as it is (cmd.exe /d /s /c "…"). */
export type PtyFactory = (file: string, args: string[] | string, opts: {
  name: string; cols: number; rows: number; cwd: string; env: Record<string, string>;
}) => PtyLike;

export class TerminalSession extends EventEmitter {
  private pty: PtyLike | null = null;
  constructor(private factory: PtyFactory) { super(); }

  get running(): boolean { return this.pty !== null; }

  start(spec: LaunchSpec, baseEnv: Record<string, string>, cols = 100, rows = 30): void {
    writeLaunchFiles(spec);
    const env = { ...agentEnv(baseEnv), ...spec.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
    const s = spawnable(spec.file, spec.args, env);
    const pty = this.factory(s.file, s.verbatim ? s.args.join(" ") : s.args, { name: "xterm-256color", cols, rows, cwd: spec.cwd, env });
    this.pty = pty;
    pty.onData((d) => this.emit("data", d));
    pty.onExit((e) => {
      if (this.pty === pty) this.pty = null;
      this.emit("exit", { code: typeof e.exitCode === "number" ? e.exitCode : null });
    });
  }

  write(data: string): void { this.pty?.write(data); }

  resize(cols: number, rows: number): void {
    if (cols > 0 && rows > 0) this.pty?.resize(Math.floor(cols), Math.floor(rows));
  }

  kill(): void {
    const p = this.pty;
    this.pty = null;
    try { p?.kill(); } catch { /* already gone */ }
  }
}
