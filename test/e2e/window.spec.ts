import { expect, test } from "@playwright/test";
import { launch, tempHome } from "./helpers";

test("the window docks to the right edge, with a tray icon and a toggle shortcut", async () => {
  const app = await launch(tempHome());
  try {
    await app.firstWindow();
    const r = await app.evaluate(({ BrowserWindow, screen, globalShortcut }) => {
      const w = BrowserWindow.getAllWindows()[0];
      const b = w.getBounds();
      const wa = screen.getDisplayMatching(b).workArea;
      return { right: b.x + b.width, waRight: wa.x + wa.width, height: b.height, waHeight: wa.height,
        shortcut: globalShortcut.isRegistered("Alt+Space") || globalShortcut.isRegistered("Control+Alt+Space"),
        tray: (globalThis as any).__audialTray === true };
    });
    expect(r.right).toBe(r.waRight);
    expect(r.height).toBe(r.waHeight);
    expect(r.shortcut).toBe(true);
    expect(r.tray).toBe(true);
  } finally {
    await app.close();
  }
});

test("closing the window keeps the app running; the Dock icon brings it back", async () => {
  const app = await launch(tempHome());
  try {
    await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      (globalThis as any).__shown = 0;
      w.show = () => { (globalThis as any).__shown++; }; // the test never puts a window on the screen
      w.close();
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    await app.evaluate(({ app }) => { app.emit("activate"); });
    expect(await app.evaluate(() => (globalThis as any).__shown)).toBe(1);
  } finally {
    await app.close();
  }
});
