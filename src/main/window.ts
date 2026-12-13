import { BrowserWindow, nativeTheme, screen } from "electron";
import path from "node:path";
import { APP_NAME } from "../shared/brand";
import { watchAppearance, windowBackground } from "./appearance";

export const WINDOW_WIDTH = 860;

/** The app's window, docked to the right edge of the display under the cursor. */
export function createWindow(): BrowserWindow {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const wa = display.workArea;
  const width = Math.min(WINDOW_WIDTH, wa.width);
  const win = new BrowserWindow({
    title: APP_NAME,
    x: wa.x + wa.width - width,
    y: wa.y,
    width,
    height: wa.height,
    minWidth: 620,
    minHeight: 480,
    show: process.env.AUDIAL_HIDE_WINDOW !== "1",
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors), // no flash of another colour while the page loads
    autoHideMenuBar: true, // Windows: the menu bar shows only with Alt (macOS has its own)
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // macOS clamps a new window's size to the main display; place it again on the display it belongs to.
  const stopWatching = watchAppearance(win);
  win.on("closed", stopWatching);
  win.setBounds({ x: wa.x + wa.width - width, y: wa.y, width, height: wa.height });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  void win.loadFile(path.join(__dirname, "renderer", "index.html"));
  return win;
}
