// Usage data in the running app: the one Telemetry for this run, the window's calls (the choice, the log, quick
// actions, the window's own errors) and the crash watchers. TELEMETRY.md says what is sent and how to turn it off.
// Every error that reaches it is also kept as this run's last error, in memory, whatever the choice: Report a problem
// puts it in the report the producer sends themselves (src/main/report/).
//
// The research programme (tier 2 of the plan) is not here: it would be a separate opt-in with its own consent record,
// texts and destination, built beside this module rather than inside it. Nothing here collects what it would.
import { app, ipcMain } from "electron";
import os from "node:os";
import { CH } from "../../shared/ipc";
import type { UsageChoice } from "../../shared/telemetry";
import { loadManifest } from "../mcp/servers";
import { paths } from "../paths";
import { LastError } from "../report/lasterror";
import { POSTHOG_KEY, Telemetry, telemetryConfig } from "./client";
import type { ScrubContext } from "./scrub";

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";

let instance: Telemetry | null = null;
let last: LastError | null = null;
let logTo: ((detail: string) => void) | null = null;

function system(): { os: string; os_version: string; cpu: string } {
  const os_ = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform;
  const getVersion = (process as { getSystemVersion?: () => string }).getSystemVersion;
  const v = (typeof getVersion === "function" ? getVersion() : os.release()).split(".").slice(0, 2).join(".");
  return { os: os_, os_version: v, cpu: process.arch };
}

/** Where the app's own files are, the home and the account's name: what an error's stack is scrubbed against. */
export function scrubContext(): ScrubContext {
  const root = app.getAppPath();
  let user = "";
  try { user = os.userInfo().username; } catch { /* no name to scrub */ }
  return { appRoots: [root, `${root}.unpacked`], home: os.homedir(), user };
}

function toolNames(): { liveTools: Set<string>; audialTools: Set<string> } {
  try {
    const m = loadManifest();
    return { liveTools: new Set(Object.keys(m.live)), audialTools: new Set(Object.keys(m.audial)) };
  } catch {
    return { liveTools: new Set(), audialTools: new Set() };
  }
}

/** This run's last error (never sent by itself; see above). */
export function lastError(): LastError { return (last ??= new LastError(scrubContext())); }

/** This run's Telemetry (made on first use). */
export function telemetry(): Telemetry {
  if (instance) return instance;
  const { host, off } = telemetryConfig(process.env, app.isPackaged);
  const flushMs = Number(process.env.AUDIAL_TELEMETRY_FLUSH_MS); // the tests' fake PostHog doesn't wait 30 s
  instance = new Telemetry({
    dir: paths().appData, host, key: POSTHOG_KEY, off, appVersion: APP_VERSION, system: system(), allow: toolNames(),
    scrub: scrubContext(), ...(Number.isFinite(flushMs) && flushMs >= 50 ? { flushMs } : {}),
    log: (d) => logTo?.(d), seen: (category, err) => lastError().note(category, err),
  });
  return instance;
}

/** Where the usage lines go in main.log (app.ts sets it once its log exists). */
export function logUsageTo(fn: (detail: string) => void): void { logTo = fn; }

/** At the start (main.ts): the window's calls, the crash watchers, and this run's open. */
export function startTelemetry(): Telemetry {
  const t = telemetry();
  ipcMain.handle(CH.usageView, () => t.view());
  ipcMain.handle(CH.usageChoose, (_e, choice: UsageChoice) => t.choose(choice));
  ipcMain.handle(CH.usageSent, () => t.sent());
  ipcMain.on(CH.usageQuickAction, (_e, action: unknown) => { t.track("quick_action", { action }); });
  ipcMain.on(CH.usageWindowError, (_e, err: unknown) => {
    const e = err && typeof err === "object" ? (err as { name?: unknown; stack?: unknown }) : {};
    if (typeof e.stack === "string") t.error("renderer_error", { name: String(e.name ?? "Error"), stack: e.stack.slice(0, 20_000) });
  });
  // A monitor sees an uncaught exception without changing what happens next (Electron's error dialog).
  process.on("uncaughtExceptionMonitor", (err, origin) => {
    t.error(origin === "unhandledRejection" ? "main_rejection" : "main_crash", err);
    void t.flush();
  });
  // Electron's main process only warns about a rejection nothing handled; a listener hides that warning, so it is
  // printed here as before.
  process.on("unhandledRejection", (reason) => {
    console.warn("Unhandled promise rejection:", reason);
    t.error("main_rejection", reason);
  });
  app.on("render-process-gone", (_e, _wc, d) => { if (d.reason !== "clean-exit") t.error("renderer_crash"); });
  t.appStarted();
  return t;
}
