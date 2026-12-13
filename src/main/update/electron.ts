// Updates in the running app: electron-updater (GitHub Releases of the public releases repo, from the app-update.yml
// electron-builder writes into the installed app), the controller's decisions (controller.ts), the window's IPC and a
// notification when an update is ready while the window isn't in front.
import { app, ipcMain, Notification, type BrowserWindow } from "electron";
import fs from "node:fs";
import path from "node:path";
import { APP_NAME } from "../../shared/brand";
import { UPDATE_CH } from "../../shared/updates";
import { AppLog } from "../applog";
import { paths } from "../paths";
import { UpdateController, type UpdaterLike } from "./controller";
import { updateFeed } from "./feed";

export const STAGING_HEADER = "x-user-staging-id";
export const NO_ID = "00000000-0000-0000-0000-000000000000";

export interface UpdateHooks {
  getWindow(): BrowserWindow | null;
  busy(): boolean;
  /** Stop the assistant and the app's servers before the restart (main.ts's shutdown). */
  beforeInstall(): Promise<void>;
}

export function setupUpdates(h: UpdateHooks): UpdateController {
  const log = new AppLog(path.join(paths().logs, "main.log"), { joins: true });
  const feed = updateFeed(process.env, app.isPackaged, typeof __STAGED_BUILD__ === "boolean" && __STAGED_BUILD__);
  let updater: (UpdaterLike & { quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void }) | null = null;
  if (feed.kind !== "off") {
    // Loaded only when there is a feed (a development run never loads it).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { autoUpdater } = require("electron-updater") as typeof import("electron-updater");
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true; // "Later": the update goes in when the app quits
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    // electron-updater sends a random id kept for each install (x-user-staging-id, for staged rollouts, which Audial
    // doesn't use) with every request. It is replaced by the same placeholder for everyone: an update check carries
    // no identifier.
    autoUpdater.requestHeaders = { [STAGING_HEADER]: NO_ID };
    autoUpdater.logger = {
      info: () => {}, debug: () => {},
      warn: (m: unknown) => log.step("update", String(m)),
      error: (m: unknown) => log.step("update", `error: ${String(m)}`),
    };
    if (feed.kind === "url") {
      // A test: its own update config, in the test home, in place of the app's app-update.yml (an unpackaged run has
      // none). It names the feed and where downloads are kept.
      const file = path.join(paths().appData, "test-app-update.yml");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `provider: generic\nurl: ${JSON.stringify(feed.url)}\nupdaterCacheDirName: audial-assist-updater-test\n`);
      autoUpdater.updateConfigPath = file;
      autoUpdater.forceDevUpdateConfig = true;
    }
    updater = autoUpdater;
  }
  const ctl = new UpdateController({
    updater,
    busy: h.busy,
    offReason: feed.kind === "off" ? feed.reason : undefined,
    log: (d) => log.step("update", d),
    install: async () => {
      await h.beforeInstall();
      // Windows: the installer runs silently and starts the app again; macOS: Squirrel swaps the app and relaunches.
      updater!.quitAndInstall(true, true);
    },
  });
  const send = (ch: string, ...a: unknown[]) => {
    const w = h.getWindow()?.webContents;
    if (w && !w.isDestroyed()) w.send(ch, ...a);
  };
  ctl.on("status", (s) => send(UPDATE_CH.changed, s));
  ctl.on("ready", (version: string) => {
    const win = h.getWindow();
    if (win && win.isVisible() && win.isFocused()) return; // the window says so itself
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: `${APP_NAME} ${version} is ready`, body: "Restart the app when you're ready to update." });
    n.on("click", () => { const w = h.getWindow(); w?.show(); w?.focus(); });
    n.show();
  });
  ipcMain.handle(UPDATE_CH.status, () => ctl.status);
  ipcMain.handle(UPDATE_CH.check, () => ctl.check());
  ipcMain.handle(UPDATE_CH.restart, () => ctl.restart());
  ipcMain.handle(UPDATE_CH.later, () => ctl.later());
  log.step("updates", feed.kind === "off" ? `off (${feed.reason})` : feed.kind === "url" ? `test feed ${feed.url}` : "release feed");
  ctl.start();
  return ctl;
}
