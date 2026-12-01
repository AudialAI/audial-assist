// Usage data and error reports: the consent gate, the queue and the sending, in the main process only.
//
// - Nothing is queued, let alone sent, until the user chose "Share usage data". "Don't share" sends nothing,
//   ever, error reports included; switching to it drops what waits and stops a send in flight.
// - Every event passes the allowlist (events.ts) on the way in; plumbing the app adds itself is the install id (a
//   random id made at the first "Share"), `$lib` (which app sent it), `$geoip_disable` (no location from the IP) and
//   `$ip` set to a placeholder: PostHog keeps the connection's IP address with an event only when the event carries
//   none (`sanitizeEvent` in PostHog's ingestion, nodejs/src/common/utils/event.ts, read 2026-11-27).
// - Events go in batches (every 30 s, or at once when 20 wait) to PostHog's batch endpoint through audialmusic.ai's
//   proxy. A failed send is retried with backoff; a batch PostHog refuses is dropped. The queue lives in memory only.
// - Each event PostHog accepted is added to a local log (the last 200), which Settings shows as "Show what's shared".
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { SentEvent, TelemetryView, UsageChoice } from "../../shared/telemetry";
import { allowed, type AllowContext, type Props } from "./events";
import { errorStack, type ScrubContext } from "./scrub";

/** The consent text's version: a "Share" given to an earlier text (one that sent less) is asked again. */
export const CONSENT_VERSION = 1;
/** audialmusic.ai's PostHog proxy (vercel.json `/a7r`), on the host the site serves from (the bare domain answers
 * with a redirect). */
export const DEFAULT_HOST = "https://www.audialmusic.ai/a7r";
/** The PostHog project's public key, the same one the website's pages carry (a write-only ingestion key). */
export const POSTHOG_KEY = "phc_zrigfoKLz4CsPQFB63CPiKxEAk98MjJWrYq5ZLTLjUX5";
const LIB = "audial-assist";
/** What the app sends as the event's IP address, so PostHog doesn't keep the real one (see above). */
export const NO_IP = "0.0.0.0";
const PLUMBING = { $lib: LIB, $geoip_disable: true, $ip: NO_IP } as const;
const UID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ERRORS_PER_RUN = 20;
const MAX_BACKOFF_MS = 10 * 60_000;
const SEND_TIMEOUT_MS = 10_000;

const OFF_VALUES = ["0", "off", "false", "no"];

/** Where this copy of the app sends, or why it never does. AUDIAL_TELEMETRY_HOST points it elsewhere (the tests' fake
 * PostHog); without one, a test run or a development run (not the packaged app) sends nothing. */
export function telemetryConfig(env: Record<string, string | undefined>, packaged: boolean): { host: string | null; off: string | null } {
  const flag = (env.AUDIAL_TELEMETRY ?? "").trim().toLowerCase();
  if (OFF_VALUES.includes(flag)) return { host: null, off: "Sharing usage data is off in this copy of the app (AUDIAL_TELEMETRY=0)." };
  if ((env.DO_NOT_TRACK ?? "").trim() === "1") return { host: null, off: "Sharing usage data is off in this copy of the app (DO_NOT_TRACK=1)." };
  const given = (env.AUDIAL_TELEMETRY_HOST ?? "").trim();
  if (given) {
    return /^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(given)
      ? { host: given.replace(/\/+$/, ""), off: null }
      : { host: null, off: "Sharing usage data is off: AUDIAL_TELEMETRY_HOST isn't a web address." };
  }
  if (env.AUDIAL_TEST_HOME) return { host: null, off: "Sharing usage data is off in test runs." };
  if (!packaged) return { host: null, off: "Sharing usage data is off in a development run (set AUDIAL_TELEMETRY_HOST to try it)." };
  return { host: DEFAULT_HOST, off: null };
}

export interface TelemetryOptions {
  /** The app's own folder: telemetry.json (the choice, the install id) and telemetry-sent.json (the log). */
  dir: string;
  host: string | null;
  key: string;
  /** Why this copy never sends (null: it may, once the user chose Share). */
  off: string | null;
  appVersion: string;
  system: { os: string; os_version: string; cpu: string };
  allow: Omit<AllowContext, "scrub">;
  scrub: ScrubContext;
  fetch?: typeof fetch;
  now?: () => number;
  flushMs?: number;
  batchSize?: number;
  maxQueue?: number;
  sentMax?: number;
  /** A line for main.log (never an event's contents). */
  log?: (detail: string) => void;
  /** Every error the app reports, whatever the choice and before any check: Report a problem keeps the last one in
   * memory (report/lasterror.ts). Nothing given to it is sent. */
  seen?: (category: string, err?: unknown) => void;
}

interface State {
  usage?: { choice: UsageChoice; at: string; consentVersion: number };
  installId?: string;
  firstOpenSent?: boolean;
  /** The version the app last started as (kept without sharing too, so an update is known as one). */
  lastVersion?: string;
  /** The Audial uid this install was last identified as. */
  identified?: string;
}

interface Queued { uuid: string; event: string; distinct_id: string; timestamp: string; properties: Props }

/** Events: "sharing" (on: boolean) when the choice changes. */
export class Telemetry extends EventEmitter {
  private readonly o: Required<Omit<TelemetryOptions, "log" | "seen">> & Pick<TelemetryOptions, "log" | "seen">;
  private state: State;
  private queue: Queued[] = [];
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private failures = 0;
  private started = false;
  private openSent = false;
  private updatedFrom: string | null = null;
  private identifyQueued: string | null = null;
  private errorsSent = new Set<string>();
  private sentLog: SentEvent[] | null = null;

  constructor(opts: TelemetryOptions) {
    super();
    this.o = {
      fetch: (...a) => fetch(...a), now: Date.now, flushMs: 30_000, batchSize: 20, maxQueue: 500, sentMax: 200, log: undefined, seen: undefined,
      ...opts,
    } as typeof this.o;
    this.state = this.load();
  }

  private get stateFile(): string { return path.join(this.o.dir, "telemetry.json"); }
  private get sentFile(): string { return path.join(this.o.dir, "telemetry-sent.json"); }

  private choice(): UsageChoice | null {
    const u = this.state.usage;
    if (!u) return null;
    if (u.choice === "share" && u.consentVersion < CONSENT_VERSION) return null; // asked again: the list grew
    return u.choice;
  }

  /** Whether events may be queued and sent right now. */
  get sharing(): boolean {
    return !this.o.off && !!this.o.host && this.choice() === "share" && !!this.state.installId;
  }

  view(): TelemetryView {
    const v: TelemetryView = { available: !this.o.off && !!this.o.host, choice: this.choice(), installId: this.state.installId ?? null };
    if (this.o.off) v.off = this.o.off;
    return v;
  }

  /** The user's choice (first run or Settings), recorded with its time and the consent text's version. */
  choose(choice: UsageChoice): TelemetryView {
    if (this.o.off || !this.o.host || (choice !== "share" && choice !== "none")) return this.view();
    const was = this.sharing;
    this.state.usage = { choice, at: this.iso(), consentVersion: CONSENT_VERSION };
    if (choice === "share") this.state.installId ??= crypto.randomUUID();
    this.save();
    if (choice === "none") this.stopAll();
    this.o.log?.(choice === "share" ? "usage sharing on" : "usage sharing off");
    if (this.sharing && this.started) this.opened();
    if (this.sharing !== was) this.emit("sharing", this.sharing);
    return this.view();
  }

  /** Once per run, at the start: remembers the version, and with sharing on reports this open. */
  appStarted(): void {
    if (this.started) return;
    this.started = true;
    if (this.o.off) return; // turned off for this copy: not even a local record
    const prev = this.state.lastVersion;
    this.updatedFrom = prev && prev !== this.o.appVersion ? prev : null;
    if (prev !== this.o.appVersion) {
      this.state.lastVersion = this.o.appVersion;
      this.save();
    }
    if (this.sharing) this.opened();
  }

  /** This run's open (with the first open, once per install, and an update since the last start). */
  private opened(): void {
    if (this.openSent) return;
    this.openSent = true;
    if (!this.state.firstOpenSent) {
      this.track("app_first_open", { app_version: this.o.appVersion, ...this.o.system });
      this.state.firstOpenSent = true;
      this.save();
    }
    this.track("app_open");
    if (this.updatedFrom) this.track("update_installed", { version: this.o.appVersion });
  }

  /** Queue an event from the allowlist (true), or drop it (false: not sharing, or not an event that may go). */
  track(event: string, props: Props = {}): boolean {
    if (!this.sharing) return false;
    const clean = allowed(event, props, { ...this.o.allow, scrub: this.o.scrub });
    if (!clean) return false;
    this.enqueue(event, this.state.installId!, clean);
    return true;
  }

  /** An error report: its category, and the scrubbed stack when there is one. The same error goes once per run. */
  error(category: string, err?: unknown): void {
    try { this.o.seen?.(category, err); } catch { /* the report's record is never worth breaking the app for */ }
    if (!this.sharing) return;
    const stack = err === undefined ? undefined : errorStack(err, this.o.scrub);
    const key = `${category}\n${stack ?? ""}`;
    if (this.errorsSent.has(key) || this.errorsSent.size >= MAX_ERRORS_PER_RUN) return;
    if (this.track("error", stack ? { category, stack } : { category })) this.errorsSent.add(key);
  }

  /** After an Audial sign-in: ties this install's id to the Audial uid (never the email or the key), once. */
  identify(uid: string | null | undefined): void {
    if (!this.sharing || typeof uid !== "string" || !UID.test(uid)) return;
    if (this.state.identified === uid || this.identifyQueued === uid) return;
    this.identifyQueued = uid;
    this.enqueue("$identify", uid, { $anon_distinct_id: this.state.installId! });
  }

  private enqueue(event: string, distinctId: string, props: Props): void {
    this.queue.push({ uuid: crypto.randomUUID(), event, distinct_id: distinctId, timestamp: this.iso(),
      properties: { ...props, ...PLUMBING } });
    if (this.queue.length > this.o.maxQueue) this.queue.splice(0, this.queue.length - this.o.maxQueue);
    if (this.queue.length >= this.o.batchSize && !this.inflight) void this.flush();
    else this.schedule(this.o.flushMs);
  }

  private schedule(ms: number): void {
    if (this.timer || !this.queue.length) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, ms);
    this.timer.unref?.();
  }

  /** Send what waits (one batch after another); resolves when done or failed. */
  flush(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (!this.sharing || !this.queue.length) return Promise.resolve();
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.inflight = this.sendAll().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async sendAll(): Promise<void> {
    while (this.sharing && this.queue.length) {
      const batch = this.queue.splice(0, Math.max(this.o.batchSize, 1));
      const ok = await this.send(batch);
      if (ok === "retry") {
        if (!this.sharing) return;
        this.queue.unshift(...batch);
        if (this.queue.length > this.o.maxQueue) this.queue.splice(0, this.queue.length - this.o.maxQueue);
        this.failures++;
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        this.schedule(Math.min(this.o.flushMs * 2 ** this.failures, MAX_BACKOFF_MS));
        return;
      }
      this.failures = 0;
    }
  }

  private async send(batch: Queued[]): Promise<"ok" | "dropped" | "retry"> {
    const ctrl = new AbortController();
    this.abort = ctrl;
    const timeout = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const r = await this.o.fetch(`${this.o.host}/batch`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: this.o.key, batch }), signal: ctrl.signal,
      });
      if (r.ok) {
        this.accepted(batch);
        return "ok";
      }
      if (r.status === 408 || r.status === 429 || r.status >= 500) return "retry";
      this.o.log?.(`usage: PostHog refused a batch of ${batch.length} (HTTP ${r.status}); dropped`);
      this.forgetIdentify(batch);
      return "dropped";
    } catch {
      return "retry";
    } finally {
      clearTimeout(timeout);
      if (this.abort === ctrl) this.abort = null;
    }
  }

  private forgetIdentify(batch: Queued[]): void {
    if (batch.some((e) => e.event === "$identify" && e.distinct_id === this.identifyQueued)) this.identifyQueued = null;
  }

  private accepted(batch: Queued[]): void {
    for (const e of batch) if (e.event === "$identify") { this.state.identified = e.distinct_id; this.identifyQueued = null; }
    if (batch.some((e) => e.event === "$identify")) this.save();
    const log = this.sent();
    log.push(...batch.map((e) => ({ at: e.timestamp, event: e.event, distinct_id: e.distinct_id, properties: e.properties })));
    this.sentLog = log.slice(-this.o.sentMax);
    this.writeFile(this.sentFile, this.sentLog);
  }

  /** Every event PostHog accepted from this install, oldest first (the last `sentMax`). */
  sent(): SentEvent[] {
    if (!this.sentLog) {
      try {
        const j = JSON.parse(fs.readFileSync(this.sentFile, "utf8"));
        this.sentLog = Array.isArray(j) ? j : [];
      } catch { this.sentLog = []; }
    }
    return [...this.sentLog];
  }

  /** On quit: what waits goes, within `ms`. */
  async shutdown(ms = 2000): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.sharing || (!this.queue.length && !this.inflight)) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      (async () => { await this.inflight; await this.flush(); })(),
      new Promise<void>((r) => { timer = setTimeout(r, ms); }),
    ]);
    clearTimeout(timer);
    this.abort?.abort();
  }

  /** "Don't share": nothing waits, nothing is on its way. */
  private stopAll(): void {
    this.queue = [];
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.abort?.abort();
    this.identifyQueued = null;
  }

  private iso(): string { return new Date(this.o.now()).toISOString(); }

  private load(): State {
    try {
      const j = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      return j && typeof j === "object" && !Array.isArray(j) ? j : {};
    } catch { return {}; }
  }

  private save(): void { this.writeFile(this.stateFile, this.state); }

  private writeFile(file: string, data: unknown): void {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* usage is never worth breaking the app for */ }
  }
}
