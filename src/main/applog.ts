// The app's own log (~/Library/Logs/Audial Assist/main.log): each step of a start and how long it took, so a slow or
// failed start can be explained afterwards. It names steps, versions and outcomes; never what the producer says,
// file contents or credentials. Writing it never throws.
import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 1_000_000;

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export class AppLog {
  private readonly file: string;
  private readonly uptimeMs: () => number;
  private readonly now: () => Date;
  private readonly maxBytes: number;
  private first = true;
  private started = false;

  /** `joins`: another log of this run already started the file (the updater's, beside the start's own). */
  constructor(file: string, opts: { uptimeMs?: () => number; now?: () => Date; maxBytes?: number; joins?: boolean } = {}) {
    this.file = file;
    this.first = !opts.joins;
    this.uptimeMs = opts.uptimeMs ?? (() => Math.round(process.uptime() * 1000));
    this.now = opts.now ?? (() => new Date());
    this.maxBytes = opts.maxBytes ?? MAX_BYTES;
  }

  /** One line: the time, how long since the app started, the step, and what it found. */
  step(name: string, detail?: string): void {
    const line = `${this.now().toISOString()} +${secs(this.uptimeMs())} ${name}${detail ? `: ${detail}` : ""}\n`;
    try {
      if (!this.started) {
        this.started = true;
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const size = this.first && fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
        if (size > this.maxBytes) fs.renameSync(this.file, this.file.replace(/\.log$/, "") + ".1.log");
        else if (size > 0) fs.appendFileSync(this.file, "\n"); // a blank line between runs
      }
      fs.appendFileSync(this.file, line);
    } catch { /* the log is for explaining afterwards; never break the app for it */ }
  }

  /** Runs `fn` and logs the step with what it ended with (`describe`) and how long it took; a failure is logged and rethrown. */
  async timed<T>(name: string, fn: () => Promise<T>, describe: (v: T) => string = () => "done"): Promise<T> {
    const t0 = this.uptimeMs();
    try {
      const v = await fn();
      this.step(name, `${describe(v)} (${secs(this.uptimeMs() - t0)})`);
      return v;
    } catch (e) {
      this.step(name, `failed: ${e instanceof Error ? e.message : String(e)} (${secs(this.uptimeMs() - t0)})`);
      throw e;
    }
  }
}
