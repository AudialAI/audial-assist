// The menubar icon and the show/hide shortcut (⌥Space, or ⌃⌥Space when another app already has ⌥Space). Windows: the
// notification-area icon (the app's colour icon: a template image would be black on the taskbar; a click shows the
// window), and Ctrl+Alt+Space (Alt+Space is Windows' own window menu).
import { app, BrowserWindow, globalShortcut, Menu, nativeImage, Tray } from "electron";
import path from "node:path";
import { APP_NAME } from "../shared/brand";
import { resourcesDir } from "./paths";

let tray: Tray | null = null;
const WIN = process.platform === "win32";
export const SHORTCUTS = WIN ? ["Control+Alt+Space"] : ["Alt+Space", "Control+Alt+Space"];

export function toggle(win: BrowserWindow | null): void {
  if (!win) return;
  if (win.isVisible() && win.isFocused()) win.hide();
  else { win.show(); win.focus(); }
}

export function setupTray(getWindow: () => BrowserWindow | null): string | null {
  let icon = nativeImage.createFromPath(path.join(resourcesDir(), WIN ? "icon-1024.png" : "trayTemplate.png"));
  if (WIN) icon = icon.resize({ width: 32, height: 32, quality: "best" });
  else icon.setTemplateImage(true);
  tray = new Tray(icon);
  if (WIN) tray.on("click", () => toggle(getWindow()));
  tray.setToolTip(APP_NAME);
  let shortcut: string | null = null;
  for (const s of SHORTCUTS) {
    if (globalShortcut.register(s, () => toggle(getWindow()))) { shortcut = s; break; }
  }
  const label = !shortcut ? "" : WIN ? ` (${shortcut.replace("Control+", "Ctrl+")})`
    : ` (${shortcut.replace("Control+", "⌃").replace("Alt+", "⌥")})`;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Show or hide${label}`, click: () => toggle(getWindow()) },
    { type: "separator" },
    { label: `Quit ${APP_NAME}`, click: () => app.quit() },
  ]));
  (globalThis as { __audialTray?: boolean }).__audialTray = true;
  return shortcut;
}

export function teardownTray(): void {
  globalShortcut.unregisterAll();
  tray?.destroy();
  tray = null;
}
