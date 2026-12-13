// Light and dark themes: the window follows the computer unless the Appearance setting says otherwise.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, openDialog, tempHome } from "./helpers";

const DARK = "rgb(29, 29, 29)";
const LIGHT = "rgb(255, 255, 255)";
let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive;
const seed = (extra: object = {}) => {
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat", ...extra }));
};
const start = async (): Promise<[ElectronApplication, Page]> => {
  const app = await launch(home, appEnv(home, f));
  const w = await app.firstWindow();
  await w.emulateMedia({ colorScheme: null }); // Playwright pins pages to light by default; let the app's own theme through
  await expect.poll(() => agentStarts(f.agentLog).length, { timeout: 20_000 }).toBeGreaterThan(0);
  return [app, w];
};
const bodyBackground = (w: Page) => w.evaluate(() => getComputedStyle(document.body).backgroundColor);

test.beforeEach(async () => {
  home = tempHome();
  f = fakeBin(home);
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
});
test.afterEach(async () => { await live.stop(); });

test("follows the OS on System", async () => {
  seed();
  const [app, w] = await start();
  try {
    await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = "dark"; });
    await expect.poll(() => bodyBackground(w), { timeout: 1000 }).toBe(DARK);
    const windowBackground = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor().toUpperCase());
    await expect.poll(windowBackground, { timeout: 1000 }).toBe("#1D1D1D"); // the window itself follows, so a resize shows no wrong flash
    await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = "light"; });
    await expect.poll(() => bodyBackground(w), { timeout: 1000 }).toBe(LIGHT);
    await expect.poll(windowBackground, { timeout: 1000 }).toBe("#FFFFFF");
  } finally { await app.close(); }
});

test("Appearance persists", async () => {
  seed();
  let [app, w] = await start();
  try {
    const d = await openDialog(w, "Settings");
    await expect(d.getByRole("radio", { name: "System" })).toBeChecked();
    await d.getByRole("radio", { name: "Dark" }).check();
    await expect.poll(() => bodyBackground(w), { timeout: 1000 }).toBe(DARK);
  } finally { await app.close(); }
  [app, w] = await start();
  try {
    await expect.poll(() => bodyBackground(w), { timeout: 1000 }).toBe(DARK);
    const d = await openDialog(w, "Settings");
    await expect(d.getByRole("radio", { name: "Dark" })).toBeChecked();
  } finally { await app.close(); }
});

test("window starts in the chosen theme with no flash", async () => {
  seed({ appearance: "dark" });
  const app = await launch(home, appEnv(home, f));
  try {
    await app.firstWindow();
    const colour = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor());
    expect(colour.toLowerCase()).toBe("#1d1d1d");
  } finally { await app.close(); }
});
