// The pre-launch design pass: the Audial logo in the top strip, a one-line header, the site's colours and type, and
// "you bring the AI" in Help.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, ROOT, tempHome } from "./helpers";

let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive; let app: ElectronApplication; let w: Page;
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version as string;
const opened = () => { try { return fs.readFileSync(path.join(home, "opened-urls.txt"), "utf8"); } catch { return ""; } };
const strip = () => w.getByTestId("live-strip");
/** The logo is the first thing in the strip's (first) line. */
const logoFirst = (s: Element) => { const b = s.querySelector("[data-testid=brand]"); return !!b && b.parentElement === s.firstElementChild && b.parentElement?.firstElementChild === b; };

test.beforeEach(async () => {
  home = tempHome();
  f = fakeBin(home);
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  app = await launch(home, appEnv(home, f));
  w = await app.firstWindow();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
});
test.afterEach(async () => { await app.close(); await live.stop(); });

test("the Audial logo starts the top strip, before the set name, and opens audialmusic.ai with the app's tags", async () => {
  live.setState({ name: "Sunrise" });
  const logo = strip().getByRole("link", { name: `Audial Assist ${VERSION}: open audialmusic.ai` });
  await expect(logo).toBeVisible();
  await expect(logo).toHaveAttribute("title", `Audial Assist ${VERSION} · audialmusic.ai`);
  await expect(strip().getByTestId("strip-set")).toHaveText("Sunrise");
  const lb = (await logo.boundingBox())!;
  const sb = (await strip().getByTestId("strip-set").boundingBox())!;
  expect(lb.x + lb.width).toBeLessThanOrEqual(sb.x);
  expect(await strip().evaluate(logoFirst)).toBe(true);
  await logo.click();
  await expect.poll(opened).toContain("https://audialmusic.ai/?utm_source=audial-assist&utm_medium=app&utm_campaign=header-logo");
  expect(await w.url()).toMatch(/index\.html$/); // the window itself never navigates
  // Still there when Live goes away (the strip turns red).
  await live.stop();
  await expect(strip()).toContainText("Live isn't connected", { timeout: 3000 });
  await expect(logo).toBeVisible();
  expect(await strip().evaluate(logoFirst)).toBe(true);
});

const long = (s: string) => `${s} with a name long enough to fill the whole header strip by itself`;

test("the header stays one line: long set, track and clip names are cut short and show in full on hover", async () => {
  live.setState({ name: "Sunrise", selected_track: { index: 1, name: "Bass", kind: "midi" },
    detail_clip: { track: 1, track_name: "Bass", slot: 0, start: null, name: "Verse", length: 16, is_midi: true } });
  await expect(strip()).toContainText("clip: Verse");
  const oneLine = (await strip().boundingBox())!.height;
  live.setState({ name: long("Sunrise"), selected_track: { index: 1, name: long("Bass"), kind: "midi" },
    detail_clip: { track: 1, track_name: long("Bass"), slot: 0, start: null, name: long("Verse"), length: 16, is_midi: true } });
  await expect(strip()).toContainText("clip: Verse with");
  for (const width of [860, 620]) { // the window's width, and its narrowest
    // The content's size: on Windows the window's own size includes its frame.
    await app.evaluate(({ BrowserWindow }, wd) => BrowserWindow.getAllWindows()[0].setContentSize(wd, 800), width);
    await expect.poll(() => w.evaluate(() => window.innerWidth)).toBe(width);
    expect((await strip().boundingBox())!.height).toBe(oneLine);
    for (const [id, full] of [["strip-set", long("Sunrise")], ["strip-track", `track: ${long("Bass")}`], ["strip-clip", `clip: ${long("Verse")}`]]) {
      const el = strip().getByTestId(id);
      await expect(el).toHaveAttribute("title", full);
      expect(await el.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true); // cut short, with an ellipsis
      expect(await el.evaluate((e) => getComputedStyle(e).textOverflow)).toBe("ellipsis");
    }
    // The buttons keep their full labels.
    for (const name of ["New chat", "Switch AI", "Settings", "Help"]) {
      const b = strip().getByRole("button", { name, exact: true });
      expect(await b.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    }
  }
});

test("the window uses audialmusic.ai's colour tokens and type", async () => {
  // Playwright pins the page to light, so these are the light tokens; the dark ones are pinned in appearance.spec.ts.
  const look = await w.evaluate(() => {
    const css = (sel: string, prop: string) => getComputedStyle(document.querySelector(sel)!).getPropertyValue(prop).trim();
    return { bg: css("body", "background-color"), text: css("body", "color"), font: css("body", "font-family"),
      canvas: css(":root", "--c-canvas"), brand: css(":root", "--c-brand-green-deep"), solid: css(":root", "--c-solid") };
  });
  expect(look.bg).toBe("rgb(255, 255, 255)");
  expect(look.text).toBe("rgb(17, 17, 17)");
  expect(look.canvas).toBe("#FFFFFF");
  expect(look.brand).toBe("#1B7A43"); // green text on a light ground is always the deep green
  expect(look.solid).toBe("#1E1E1E");
  expect(look.font.split(",")[0].replace(/"/g, "")).toBe("Audial Sans");
  expect(look.font).toContain("system-ui");
  const win = await app.evaluate(({ BrowserWindow, nativeTheme }) => ({ bg: BrowserWindow.getAllWindows()[0].getBackgroundColor(), dark: nativeTheme.shouldUseDarkColors }));
  expect(win.bg).toBe(win.dark ? "#1D1D1D" : "#FFFFFF");
});

test("Help says plainly that the user brings the AI, who bills it, and links each vendor's plans", async () => {
  await strip().getByRole("button", { name: "Help" }).click();
  const help = w.getByRole("dialog", { name: "Help" });
  await expect(help.getByRole("heading", { name: "You bring the AI" })).toBeVisible();
  await expect(help).toContainText("Audial Assist includes no AI model.");
  await expect(help).toContainText("its provider bills you for what you use, not Audial");
  await expect(help).toContainText("Claude Code: a Claude subscription or Anthropic API credits");
  await expect(help).toContainText("Codex: a ChatGPT subscription or OpenAI API credits");
  await expect(help).toContainText("OpenCode: a provider such as OpenRouter, or a free open-source model");
  await expect(help).toContainText("Audial's own tools (stems, synth presets, transcription and more) are separate: they run on your Audial plan.");
  const links: [string, string][] = [
    ["Claude plans", "https://claude.com/pricing"], ["Anthropic API pricing", "https://platform.claude.com/docs/en/about-claude/pricing"],
    ["ChatGPT plans", "https://chatgpt.com/pricing"], ["OpenAI API pricing", "https://openai.com/api/pricing/"],
    ["OpenRouter pricing", "https://openrouter.ai/pricing"], ["Free and local models", "https://opencode.ai/docs/providers/"],
  ];
  for (const [name, url] of links) {
    await help.getByRole("link", { name }).click();
    await expect.poll(opened).toContain(url + "\n");
  }
  expect(await w.url()).toMatch(/index\.html$/);
});

test("Audial Sans loads from the app itself, and the chrome and logo draw no emoji or gradients", async () => {
  expect(await w.evaluate(async () => (await document.fonts.load('16px "Audial Sans"')).length)).toBeGreaterThan(0);
  expect(await w.evaluate(async () => (await document.fonts.load('700 16px "Audial Sans"')).length)).toBeGreaterThan(0);
  expect(await w.evaluate(() => document.fonts.check('16px "Audial Sans"'))).toBe(true);
  const pictographs = () => w.evaluate(() => {
    const out: string[] = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (/\p{Extended_Pictographic}/u.test(n.textContent ?? "")) out.push(n.textContent!);
    return out;
  });
  expect(await pictographs()).toEqual([]); // the session screen
  const logo = await w.evaluate(() => ({ n: document.querySelectorAll(".logo").length, grad: document.querySelectorAll(".logo linearGradient, .logo radialGradient").length, fill: getComputedStyle(document.querySelector(".logo rect")!).fill }));
  expect(logo.n).toBeGreaterThan(0);
  expect(logo.grad).toBe(0);
  expect(logo.fill).not.toContain("url(");
  await strip().getByRole("button", { name: "Help" }).click();
  await expect(w.getByRole("dialog", { name: "Help" })).toBeVisible();
  expect(await pictographs()).toEqual([]); // a dialog
  await w.keyboard.press("Escape");
});
