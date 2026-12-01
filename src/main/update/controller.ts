// When the app looks for an update, and when it may restart into one. electron-updater does the fetching and the
// installing (main.ts wires it, update/electron.ts); this decides:
// - a check soon after the start (never during it) and every few hours, none while an update is on its way or ready;
// - the update downloads in the background;
// - the app asks before restarting, and a yes while a reply runs (or a turn is open in Live) waits until it ends;
// - "Later" keeps the update: electron-updater installs it when the app quits.
import { EventEmitter } from "node:events";
import type { RestartAnswer, UpdateStatus } from "../../shared/updates";

export type { UpdateStatus };

export const FIRST_CHECK_MS = 20_000;
export const CHECK_EVERY_MS = 4 * 3600_000;
export const IDLE_POLL_MS = 1000;

/** The part of electron-updater's autoUpdater this uses. */
export interface UpdaterLike {
  on(event: string, fn: (...args: any[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface UpdateOptions {
  /** null: no feed (status "off", with offReason). */
  updater: UpdaterLike | null;
  /** A reply is running in the chat, or the assistant has a turn open in Live. */
  busy(): boolean;
  /** Stop everything and restart into the downloaded update (main.ts: shut down, then quitAndInstall). */
  install(): Promise<void>;
  offReason?: string;
  log?: (detail: string) => void;
  now?: () => number;
}

const NETWORK = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_CONNECTION|socket hang up/i;

/** What Settings says when a check or a download fails: plain words, the detail cut short. */
export function updateErrorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (NETWORK.test(raw)) return "Couldn't reach the update server. Check your internet connection and try again.";
  const first = raw.split("\n")[0].trim();
  return `Couldn't update (${first.length > 140 ? first.slice(0, 140) + "…" : first}).`;
}

export class UpdateController extends EventEmitter {
  status: UpdateStatus;
  private readonly o: UpdateOptions;
  private readonly now: () => number;
  private timers: NodeJS.Timeout[] = [];
  private waitTimer: NodeJS.Timeout | null = null;
  private checking: Promise<UpdateStatus> | null = null;
  /** A check is between its start and its answer (set before electron-updater is asked, so its events see it). */
  private inCheck = false;
  private checkedAt: number | null = null;

  constructor(o: UpdateOptions) {
    super();
    this.o = o;
    this.now = o.now ?? Date.now;
    this.status = o.updater ? { state: "idle", upToDate: false, checkedAt: null } : { state: "off", reason: o.offReason ?? "no update feed" };
    const u = o.updater;
    if (!u) return;
    u.on("update-not-available", () => {
      this.checkedAt = this.now();
      if (this.status.state === "checking") this.set({ state: "idle", upToDate: true, checkedAt: this.checkedAt });
    });
    u.on("update-available", (info: { version?: string }) => {
      this.checkedAt = this.now();
      if (this.status.state !== "ready") this.set({ state: "downloading", version: String(info?.version ?? "?"), percent: null });
    });
    u.on("download-progress", (p: { percent?: number }) => {
      if (this.status.state === "downloading" && typeof p?.percent === "number") {
        this.set({ ...this.status, percent: Math.round(p.percent) });
      }
    });
    u.on("update-downloaded", (info: { version?: string }) => {
      const version = String(info?.version ?? (this.status.state === "downloading" ? this.status.version : "?"));
      this.o.log?.(`update ${version} downloaded`);
      this.set({ state: "ready", version, waiting: false });
      this.emit("ready", version);
    });
    u.on("error", (e: unknown) => {
      // A check's own failure is settled by check(); this is a download that failed after the check.
      if (this.inCheck) return;
      this.o.log?.(`update failed: ${e instanceof Error ? e.message : String(e)}`);
      if (this.status.state === "downloading") this.set({ state: "error", message: updateErrorText(e), checkedAt: this.checkedAt });
    });
  }

  private set(s: UpdateStatus): void {
    this.status = s;
    this.emit("status", s);
  }

  /** The first check a little after the start, then one every few hours. */
  start(): void {
    if (!this.o.updater) return;
    this.timers.push(setTimeout(() => { void this.run(false); }, FIRST_CHECK_MS));
    this.timers.push(setInterval(() => { void this.run(false); }, CHECK_EVERY_MS));
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.stopWaiting();
  }

  /** "Check for updates" in Settings. */
  check(): Promise<UpdateStatus> {
    return this.run(true);
  }

  private run(manual: boolean): Promise<UpdateStatus> {
    const u = this.o.updater;
    if (!u) return Promise.resolve(this.status);
    // An update on its way or ready: nothing to look for.
    if (["downloading", "ready", "restarting"].includes(this.status.state)) return Promise.resolve(this.status);
    if (this.checking) return this.checking;
    this.inCheck = true;
    this.set({ state: "checking" });
    return (this.checking = (async () => {
      try {
        const r = await u.checkForUpdates();
        // The download goes on after the check; its failure arrives as an "error" event.
        (r as { downloadPromise?: Promise<unknown> } | null)?.downloadPromise?.catch(() => {});
        if (this.status.state === "checking") {
          // Nothing said either way (a feed with no newer release answers "not available"; this is a fallback).
          this.checkedAt = this.now();
          this.set({ state: "idle", upToDate: true, checkedAt: this.checkedAt });
        }
      } catch (e) {
        this.o.log?.(`update check failed: ${e instanceof Error ? e.message : String(e)}`);
        if (this.status.state === "checking" || this.status.state === "idle" || this.status.state === "error") {
          this.set(manual ? { state: "error", message: updateErrorText(e), checkedAt: this.checkedAt }
            : { state: "idle", upToDate: false, checkedAt: this.checkedAt });
        }
      } finally {
        this.inCheck = false;
        this.checking = null;
      }
      return this.status;
    })());
  }

  /**
   * The user said restart. "restarting": nothing runs, so it installs now. "waiting": a reply (or a turn in Live) is
   * running; it installs once that ends. "nothing": no update is ready. "failed": the install didn't start.
   */
  async restart(): Promise<RestartAnswer> {
    const s = this.status;
    if (s.state !== "ready") return "nothing";
    if (this.o.busy()) {
      this.set({ ...s, waiting: true });
      this.stopWaiting();
      this.waitTimer = setInterval(() => {
        if (this.o.busy()) return;
        this.stopWaiting();
        void this.install();
      }, IDLE_POLL_MS);
      return "waiting";
    }
    return this.install();
  }

  /** "Later": stop waiting; the update stays ready and installs when the app quits. */
  later(): void {
    this.stopWaiting();
    if (this.status.state === "ready" && this.status.waiting) this.set({ ...this.status, waiting: false });
  }

  private stopWaiting(): void {
    if (this.waitTimer) clearInterval(this.waitTimer);
    this.waitTimer = null;
  }

  private async install(): Promise<"restarting" | "failed"> {
    const s = this.status;
    if (s.state !== "ready") return "failed";
    this.set({ state: "restarting", version: s.version });
    this.o.log?.(`restarting into ${s.version}`);
    try {
      await this.o.install();
      return "restarting";
    } catch (e) {
      this.o.log?.(`restart into ${s.version} failed: ${e instanceof Error ? e.message : String(e)}`);
      this.set({ state: "ready", version: s.version, waiting: false });
      return "failed";
    }
  }
}
