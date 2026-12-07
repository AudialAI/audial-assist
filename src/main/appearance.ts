import { nativeTheme, type BrowserWindow } from "electron";
import type { Appearance } from "../shared/types";

/** The window's own colour, shown before the page paints (the page's --c-canvas in each theme). */
export function windowBackground(dark: boolean): "#1D1D1D" | "#FFFFFF" {
  return dark ? "#1D1D1D" : "#FFFFFF";
}

/** System follows the computer's light/dark setting; Light and Dark override it. The page's CSS follows through
 * prefers-color-scheme, which Electron derives from this. */
export function applyAppearance(a: Appearance): void {
  nativeTheme.themeSource = a;
}

/** Keeps the window's background in step with the theme while the app runs. Returns the stop function. */
export function watchAppearance(win: BrowserWindow): () => void {
  const update = () => { if (!win.isDestroyed()) win.setBackgroundColor(windowBackground(nativeTheme.shouldUseDarkColors)); };
  nativeTheme.on("updated", update);
  return () => nativeTheme.removeListener("updated", update);
}
