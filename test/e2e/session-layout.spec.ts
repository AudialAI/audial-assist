// The session view's layout in both themes: a long Live name stays on one line, the narrowest window still works with
// the side panel open, and the terminal stays dark in the light theme.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, tempHome } from "./helpers";

let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive; let app: ElectronApplication | null = null; let w: Page;

async function start(chatStyle: "chat" | "terminal" = "chat"): Promise<void> {
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle }));
  app = await launch(home, appEnv(home, f));
  w = await app.firstWindow();
  await w.emulateMedia({ colorScheme: null }); // let the app's own theme through
  await expect.poll(() => agentStarts(f.agentLog).length, { timeout: 20_000 }).toBeGreaterThan(0);
}
const theme = async (t: "light" | "dark") => {
  await app!.evaluate(({ nativeTheme }, x) => { nativeTheme.themeSource = x; }, t);
  await expect.poll(() => w.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(t === "dark");
};

test.beforeEach(async () => {
  home = tempHome();
  f = fakeBin(home);
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
});
test.afterEach(async () => { await app?.close(); app = null; await live.stop(); });

for (const t of ["light", "dark"] as const) {
  test(`Live strip stays one line with a long set name (${t})`, async () => {
    const long = "A very long set name ".repeat(6).slice(0, 120);
    live.setState({ tempo: 124, name: long, selected_track: { index: 1, name: long, kind: "audio" } });
    await start();
    await theme(t);
    const strip = w.getByTestId("live-strip");
    await expect(strip.getByTestId("strip-set")).toHaveText(long);
    const m = await strip.evaluate((el) => {
      const row = el.querySelector(".strip-row") as HTMLElement;
      return { sh: el.scrollHeight, ch: el.clientHeight, rowH: row.getBoundingClientRect().height, sw: el.scrollWidth, cw: el.clientWidth };
    });
    expect(m.sh).toBeLessThanOrEqual(m.ch + 1);
    expect(m.ch).toBeLessThanOrEqual(m.rowH + 24); // padding and border around one row, nothing more
    expect(m.sw).toBeLessThanOrEqual(m.cw + 1);
    for (const id of ["strip-set", "strip-track"]) {
      const s = await strip.getByTestId(id).evaluate((el) => { const c = getComputedStyle(el); return { o: c.textOverflow, w: c.whiteSpace, ov: c.overflow }; });
      expect(s.o).toBe("ellipsis");
    }
    expect(await w.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("620 px window with the side panel open", async () => {
  live.setState({ tempo: 124, name: "Sunrise", selected_track: { index: 1, name: "Lead vocal", kind: "audio" } });
  await start();
  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(620, 480));
  await expect.poll(() => w.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(620);
  const toggle = w.getByRole("button", { name: /side panel/ });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(w.locator("#side-panel")).toBeVisible();
  await w.evaluate(() => new Promise((r) => setTimeout(r, 400))); // the panel finishes sliding in
  expect(await w.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // Every button is inside the window sideways; up and down too, unless it sits in a part that scrolls (the transcript, the panel).
  const outside = await w.evaluate(() => {
    const iw = window.innerWidth, ih = window.innerHeight;
    const scrolls = (b: Element) => { for (let e = b.parentElement; e; e = e.parentElement) if (/auto|scroll/.test(getComputedStyle(e).overflowY) && e !== document.documentElement) return true; return false; };
    return [...document.querySelectorAll("button")].filter((b) => {
      const r = b.getBoundingClientRect();
      if (!r.width || !r.height) return false; // hidden
      if (r.left < -0.5 || r.right > iw + 0.5) return true;
      return !scrolls(b) && (r.top < -0.5 || r.bottom > ih + 0.5);
    }).map((b) => b.getAttribute("aria-label") || b.textContent);
  });
  expect(outside).toEqual([]);
  const box = w.getByTestId("composer").getByRole("textbox");
  await box.fill("hello");
  await expect(box).toHaveValue("hello");
});

test("terminal stays dark in light mode", async () => {
  live.setState({ tempo: 124, name: "Sunrise" });
  await start("terminal");
  await theme("light");
  await expect(w.getByTestId("terminal")).toContainText("fake claude ready");
  const bg = await w.getByTestId("terminal").evaluate((el) => ({
    pane: getComputedStyle(el).backgroundColor,
    screen: getComputedStyle(el.querySelector(".xterm-scrollable-element") as HTMLElement).backgroundColor,
  }));
  expect(bg.screen).toBe("rgb(20, 20, 20)");
  expect(bg.pane).toBe("rgb(20, 20, 20)");
});

/** Where the terminal's drawing ends against its pane, and whether anything scrolls. */
const measure = () => document.querySelector('[data-testid="terminal"]') ? (() => {
  const pane = document.querySelector('[data-testid="terminal"]') as HTMLElement;
  const screen = pane.querySelector(".xterm-screen") as HTMLElement;
  const p = pane.getBoundingClientRect(), c = screen.getBoundingClientRect();
  return { paneBottom: p.bottom, canvasBottom: c.bottom, paneScroll: pane.scrollHeight - pane.clientHeight, pageScroll: document.documentElement.scrollHeight - window.innerHeight };
})() : null;

test("terminal pane fits its container at every window height (no overflow, no page scroll)", async () => {
  test.setTimeout(120_000);
  live.setState({ tempo: 124, name: "Sunrise" });
  await start("terminal");
  await expect(w.getByTestId("terminal")).toContainText("fake claude ready");
  // The fit rounds to whole rows, so whether the last row spills out depends on the height: try them all, not one lucky one.
  const bad: string[] = [];
  for (let h = 700; h <= 730; h++) {
    const inner = await app!.evaluate(({ BrowserWindow }, height) => {
      const win = BrowserWindow.getAllWindows()[0]; win.setSize(860, height); return win.getContentSize()[1];
    }, h);
    await expect.poll(() => w.evaluate(() => window.innerHeight)).toBe(inner); // the page has the new size
    // The terminal refits on its own schedule (slower on Windows runners): judge the layout once it settles, so only
    // an overflow that stays counts.
    let m: ReturnType<typeof measure> = null;
    const fits = () => !!m && m.canvasBottom <= m.paneBottom + 0.5 && m.paneScroll <= 0 && m.pageScroll <= 0;
    await expect.poll(async () => { m = await w.evaluate(measure); return fits(); }, { timeout: 5_000 }).toBe(true).catch(() => {});
    if (!fits()) bad.push(`${h}: ${JSON.stringify(m)}`);
  }
  expect(bad).toEqual([]);
});

test("onboarding sign-in step: the terminal fits its pane", async () => {
  await app?.close(); // no session in this one: a first run, with Claude Code not signed in yet
  const o = tempHome();
  const fb = fakeBin(o);
  app = await launch(o, appEnv(o, fb, { FAKE_CLAUDE_LOGGED_OUT: "1" }));
  w = await app.firstWindow();
  // The page area itself: on Windows a window's outer size also counts its resize borders.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(860, 760));
  await expect.poll(() => w.evaluate(() => window.innerWidth)).toBe(860);
  await w.getByRole("button", { name: "Get started" }).click();
  await w.getByRole("button", { name: /^Claude\b/ }).click();
  await expect(w.getByRole("heading", { name: "Sign in to Claude Code" })).toBeVisible();
  await w.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(w.getByTestId("terminal").locator(".xterm-screen")).toBeVisible();
  await w.evaluate(() => new Promise((r) => setTimeout(r, 600))); // the terminal refits
  const m = await w.evaluate(measure);
  expect(m).not.toBeNull();
  expect(m!.canvasBottom).toBeLessThanOrEqual(m!.paneBottom + 0.5);
  expect(m!.paneScroll).toBeLessThanOrEqual(0);
});
