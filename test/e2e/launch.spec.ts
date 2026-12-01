import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { appDir, hubUp, launch, logsDir, tempHome } from "./helpers";

test("launches with a hidden window titled Audial Assist", async () => {
  const home = tempHome();
  const app = await launch(home);
  try {
    const win = await app.firstWindow();
    await expect.poll(() => hubUp(home)).toBe(true);
    await expect(win.locator("#root")).toBeVisible();
    expect(await win.title()).toBe("Audial Assist");
    const visible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible());
    expect(visible).toBe(false);
    // A test run keeps Electron's own data (and its one-instance lock) in the temp home, so it runs beside the real app.
    const userData = await app.evaluate(({ app: a }) => a.getPath("userData"));
    expect(userData).toBe(appDir(home));
  } finally {
    await app.close();
  }
});

test("a start that fails says why, with Try again and Quit", async () => {
  const home = tempHome();
  const broken = path.join(home, "broken-install"); // the app's bundled files are missing (a damaged install)
  fs.mkdirSync(broken);
  const app = await launch(home, { AUDIAL_RESOURCES: broken });
  try {
    const win = await app.firstWindow();
    await expect(win.getByRole("alert")).toContainText("Audial Assist couldn't start");
    await expect(win.getByRole("alert")).toContainText("tools.json");
    await expect(win.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(win.getByRole("button", { name: "Quit" })).toBeVisible();
    const log = path.join(logsDir(home), "main.log");
    expect(fs.readFileSync(log, "utf8")).toContain("couldn't start");
  } finally {
    await app.close();
  }
});
