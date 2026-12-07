// Audial Assist: the main process.
import { app, BrowserWindow, ipcMain } from "electron";
import fs from "node:fs";
import path from "node:path";
import { CH } from "../shared/ipc";
import { aboutPanel, APP_NAME, BUNDLE_ID, LEGACY } from "../shared/brand";
import type { StartupGate } from "../shared/types";
import { APP_VERSION, startServices, type Services } from "./app";
import { carryOver, carryOverAllowed, legacyAppRunning, type CarryResult } from "./migrate";
import { legacyPaths, paths, recordSessionsRoot } from "./paths";
import { startTelemetry, telemetry } from "./telemetry";
import { setupTray, teardownTray } from "./tray";
import { setupUpdates } from "./update/electron";
import { createWindow } from "./window";
import { applyAppearance } from "./appearance";
import { loadSettings } from "./settings";

app.setName(APP_NAME);
// Windows: notifications belong to the app's id (the installer's shortcut carries the same one).
if (process.platform === "win32") app.setAppUserModelId(BUNDLE_ID);
let win: BrowserWindow | null = null;
let services: Services | null = null;
let startupError: { message: string; log: string } | null = null;
let quitting = false; // the user quit (menu, ⌘Q, the tray): windows may really close now
let shutDown = false;
// An install from before the rename. A development run uses the real home: it carries nothing over and leaves Live's
// open-app flag alone, unless AUDIAL_MIGRATE=1.
const migrate = carryOverAllowed(app.isPackaged, process.env);
let gate: StartupGate = null; // what holds the start; the window shows it
let carried: CarryResult | null = null;
const beforeStart: string[] = []; // for main.log, once the start goes on

/** Before anything runs: the earlier app must have quit (both would answer Live and run the assistant on the same set,
 * resuming one chat in one folder), then its data comes across. Either can hold the start. */
async function prepare(): Promise<StartupGate> {
  const legacy = legacyPaths();
  if (legacy && await legacyAppRunning(legacy.hubSocket)) return { kind: "legacy-running" };
  if (!migrate) return null;
  carried = carryOver();
  return carried?.error ? { kind: "carry-failed", error: carried.error } : null;
}

async function start(): Promise<void> {
  try {
    recordSessionsRoot(); // where the sets' folders go, decided once (after the carry-over)
    services = await startServices(() => win, { carried, openAppFlag: migrate, notes: beforeStart });
  } catch (e) {
    startupError = recordStartupError(e); // the window opens anyway and says what went wrong
    telemetry().error("start_failed", e); // only if the user chose to share (TELEMETRY.md)
  }
}

/** The window's Try again (and its check while the earlier app runs), or Continue for now after a failed carry-over. */
let pending: Promise<StartupGate> | null = null;
function goOn(withoutCarry: boolean): Promise<StartupGate> {
  return (pending ??= (async () => {
    if (!gate) return null;
    if (withoutCarry && gate.kind === "carry-failed") {
      beforeStart.push(`carry-over failed (${gate.error}); started without it for now, the next start tries again`);
      gate = null;
    } else {
      const was = gate.kind;
      gate = await prepare();
      if (!gate && was === "legacy-running") beforeStart.push(`waited for ${LEGACY.name} to quit`);
    }
    if (!gate) await start();
    return gate;
  })().finally(() => { pending = null; }));
}

/** Keep the reason a start failed where support can find it, and say where. */
function recordStartupError(e: unknown): { message: string; log: string } {
  const log = path.join(paths().logs, "main.log");
  const message = e instanceof Error ? e.message : String(e);
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.appendFileSync(log, `${new Date().toISOString()} couldn't start: ${e instanceof Error && e.stack ? e.stack : message}\n`);
  } catch { /* the window still says why */ }
  return { message, log };
}

// A test run keeps Electron's own data, and with it the one-instance lock, under its temp home: it never shares the
// real app's folder, and it runs while the real app is open.
if (process.env.AUDIAL_TEST_HOME) app.setPath("userData", paths().appData);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => { if (win) { win.show(); win.focus(); } });
  app.on("activate", () => { win?.show(); }); // the Dock icon brings back a closed window
  ipcMain.handle(CH.startupError, () => startupError);
  ipcMain.handle(CH.startupGate, () => gate);
  ipcMain.handle(CH.retryStart, () => goOn(false));
  ipcMain.handle(CH.continueStart, () => goOn(true));
  ipcMain.handle(CH.relaunch, () => { app.relaunch(); app.exit(0); });
  ipcMain.handle(CH.quit, () => app.quit());
  void app.whenReady().then(async () => {
    app.setAboutPanelOptions(aboutPanel(APP_VERSION));
    startTelemetry(); // usage data, only after the user chose to share (TELEMETRY.md)
    // The earlier app's settings, chats and log come across before anything reads them, or the window says what
    // holds the start.
    gate = await prepare();
    if (!gate) await start();
    applyAppearance(loadSettings().appearance); // before the window exists, so it opens in the right theme
    win = createWindow();
    // Closing the window keeps the app (and the assistant) running in the menu bar; Quit really quits.
    win.on("close", (e) => {
      if (quitting) return;
      if (!services) { app.quit(); return; } // the start failed or is held: nothing runs in the background to keep
      e.preventDefault();
      win?.hide();
    });
    win.on("closed", () => { win = null; });
    setupTray(() => win);
    // Updates are looked for even when the start is held or failed: an update may be what fixes it.
    setupUpdates({ getWindow: () => win, busy: () => services?.busy() ?? false, beforeInstall: async () => {
      // What before-quit does (the assistant stopped, usage data sent), ahead of the updater's own quit.
      quitting = true;
      if (shutDown) return;
      shutDown = true;
      await Promise.allSettled([services?.shutdown(), telemetry().shutdown(1500)]);
    } });
  });
  app.on("before-quit", (e) => {
    quitting = true;
    if (shutDown) return;
    e.preventDefault();
    shutDown = true;
    // Usage data still waiting goes too, for at most 1.5 s (nothing waits when the user doesn't share).
    void Promise.allSettled([services?.shutdown(), telemetry().shutdown(1500)]).finally(() => app.quit());
  });
  app.on("will-quit", () => teardownTray());
  app.on("window-all-closed", () => app.quit());
}
