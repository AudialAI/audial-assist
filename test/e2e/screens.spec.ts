// Screenshot comparisons of the first run, the startup gate, the dialogs, the update banner and the session view, in both themes.
// Font rendering differs between systems, so the baselines are macOS-only.
// Update them with: npm run build && npx playwright test test/e2e/screens.spec.ts --update-snapshots
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeAudial } from "../fakes/fake-audial";
import { FakeLive } from "../fakes/fake-live";
import { FakePostHog } from "../fakes/fake-posthog";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, openDialog, tempHome } from "./helpers";

// A local design gate, not a CI check: the baselines were recorded on one Mac, and font and GPU rasterisation differ
// between machines, so a CI runner (macOS or Windows) would not match them. Run it locally before changing the look.
test.skip(process.platform === "win32" || !!process.env.CI, "baselines are recorded locally; CI rasterises differently");

const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];
let app: ElectronApplication | null = null; let live: FakeLive | null = null;
let api: FakeAudial | null = null; let ph: FakePostHog | null = null;
test.afterEach(async () => {
  await app?.close(); app = null;
  await live?.stop(); live = null;
  await api?.stop(); api = null;
  await ph?.stop(); ph = null;
});

/** Playwright pins pages to light; let the app's own theme through, then pick one. */
async function setTheme(a: ElectronApplication, w: Page, theme: Theme): Promise<void> {
  await w.emulateMedia({ colorScheme: null });
  await a.evaluate(({ nativeTheme }, t) => { nativeTheme.themeSource = t; }, theme);
  await expect.poll(() => w.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(theme === "dark");
}
async function resize(a: ElectronApplication, w: Page, height = 760): Promise<void> {
  await a.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0].setSize(860, h), height);
  await expect.poll(() => w.evaluate(() => window.innerWidth)).toBe(860);
}
/** An empty point of the window (its top-left corner, above every screen's content): no hover state in the picture. */
const PARK = { x: 2, y: 2 };
const shot = async (w: Page, name: string, theme: Theme, mask: ReturnType<Page["locator"]>[] = []) => {
  await w.evaluate(() => document.fonts.ready); // Audial Sans loaded, so the text does not move after the picture
  await w.mouse.move(PARK.x, PARK.y); // no hover state or focus ring in the picture
  await w.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await w.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); // let the hover state clear
  await expect(w).toHaveScreenshot(`${name}-${theme}.png`, { maxDiffPixelRatio: 0.002, animations: "disabled", caret: "hide", mask });
};

for (const theme of THEMES) {
  test(`first run in ${theme}: welcome, consent, choose AI, connect Live, Audial device code`, async () => {
    const home = tempHome();
    const f = fakeBin(home);
    live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
    await live.start();
    live.setState({ tempo: 124, name: "" });
    api = new FakeAudial(); await api.start();
    api.pendingPolls = 600; // the browser sign-in stays pending, so the code stays on screen
    ph = new FakePostHog(); await ph.start();
    app = await launch(home, appEnv(home, f, { AUDIAL_API_BASE_URL: api.base + "/api", AUDIAL_TELEMETRY_HOST: ph.host }));
    const w = await app.firstWindow();
    await resize(app, w); await setTheme(app, w, theme);

    await expect(w.getByRole("button", { name: "Get started" })).toBeVisible();
    await shot(w, "onboarding-welcome", theme);
    await w.getByRole("button", { name: "Get started" }).click();
    await expect(w.getByTestId("usage-choice")).toBeVisible();
    await shot(w, "onboarding-consent", theme);
    await w.getByRole("button", { name: "Don't share" }).click();
    await expect(w.getByRole("heading", { name: "Choose your AI" })).toBeVisible();
    await expect(w.getByText("Installed · 2.1.330")).toBeVisible();
    await shot(w, "onboarding-choose-ai", theme);
    await w.getByRole("button", { name: /^Claude\b/ }).click();
    await expect(w.getByText("Already signed in")).toBeVisible();
    await w.getByRole("button", { name: "Continue" }).click();
    await expect(w.getByRole("heading", { name: "Connect Ableton Live" })).toBeVisible();
    await expect(w.getByText("Connected to Live 12.4.16")).toBeVisible();
    await shot(w, "onboarding-connect-live", theme);
    await w.getByRole("button", { name: "Continue" }).click();
    await expect(w.getByRole("heading", { name: /Add Audial/ })).toBeVisible();
    await w.getByRole("button", { name: "Sign in to Audial" }).click();
    await expect(w.getByTestId("audial-code")).toContainText("ABCD-EFGH");
    await expect(w.getByText("Audial tools ready.")).toBeVisible(); // the warm-up line settles to one text
    await shot(w, "onboarding-audial-code", theme);
  });

  test(`startup gate in ${theme}: couldn't start`, async () => {
    const home = tempHome();
    const broken = path.join(home, "broken-install");
    fs.mkdirSync(broken);
    app = await launch(home, { AUDIAL_RESOURCES: broken });
    const w = await app.firstWindow();
    await resize(app, w); await setTheme(app, w, theme);
    await expect(w.getByRole("alert")).toContainText("Audial Assist couldn't start");
    // The message and the log path name the temporary folder, which changes on every run.
    await shot(w, "gate-couldnt-start", theme, [w.getByRole("alert").locator("p")]);
  });

  test(`dialogs and the update banner in ${theme}`, async () => {
    const home = tempHome();
    const f = fakeBin(home);
    fs.mkdirSync(appDir(home), { recursive: true });
    fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
    live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
    await live.start();
    live.setState({ tempo: 124, name: "Sunrise", selected_track: { index: 3, name: "Lead vocal", kind: "audio" } });
    app = await launch(home, appEnv(home, f));
    const w = await app.firstWindow();
    await resize(app, w); await setTheme(app, w, theme);
    await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
    await expect(w.getByText("What are we making?")).toBeVisible();
    await expect(w.getByRole("button", { name: /^Model:/ })).toBeVisible(); // the model line under the message box changes its height

    const strip = w.getByTestId("live-strip");
    for (const [button, name, dialog] of [["Settings", "settings", "Settings"], ["New chat", "new-chat", "New chat"], ["Switch AI", "switch-ai", "Switch AI"], ["Help", "help", "Help"]] as const) {
      const d = await openDialog(w, button, dialog);
      if (name === "switch-ai") await expect(d.getByRole("button", { name: "OpenCode", exact: true })).toBeEnabled(); // the agents are detected
      await shot(w, name, theme, [d.getByTestId("app-version")]);
      await d.getByRole("button", { name: name === "new-chat" ? "Cancel" : "Close" }).click();
      await expect(d).toHaveCount(0);
    }
    await expect(strip).toBeVisible();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("update:changed", { state: "ready", version: "99.0.0", waiting: false }));
    await expect(w.getByRole("status", { name: "Update" })).toContainText("99.0.0 is ready");
    await shot(w, "update-banner-ready", theme);
  });

  /** An onboarded user on the chat (or terminal) with Live connected to a set. */
  const session = async (chatStyle: "chat" | "terminal", connected = true) => {
    const home = tempHome();
    const f = fakeBin(home);
    fs.mkdirSync(appDir(home), { recursive: true });
    fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle }));
    if (connected) {
      live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
      await live.start();
      live.setState({ tempo: 124, name: "Sunrise", selected_track: { index: 3, name: "Lead vocal", kind: "audio" } });
    }
    app = await launch(home, appEnv(home, f));
    const w = await app.firstWindow();
    await resize(app, w); await setTheme(app, w, theme);
    if (connected) await expect.poll(() => agentStarts(f.agentLog).length).toBe(1); // without Live the assistant waits
    return w;
  };
  const stripShot = async (w: Page, name: string) => {
    await w.evaluate(() => document.fonts.ready);
    await w.mouse.move(PARK.x, PARK.y);
    await w.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(w.getByTestId("live-strip")).toHaveScreenshot(`${name}-${theme}.png`, { maxDiffPixelRatio: 0.002, animations: "disabled", caret: "hide" });
  };

  test(`session in ${theme}: panel, strip, drop overlay, empty chat, model menu, conversation`, async () => {
    const w = await session("chat");
    await expect(w.getByText("What are we making?")).toBeVisible();
    await expect(w.getByTestId("strip-track")).toContainText("Lead vocal");
    await expect(w.getByRole("button", { name: /^Model:/ })).toBeVisible(); // the model line under the message box changes its height
    await expect(w.getByText("Not signed in to Audial")).toBeVisible(); // the panel has settled
    await shot(w, "session-panel-open", theme);
    await stripShot(w, "strip-connected");

    const dt = await w.evaluateHandle(() => { const d = new DataTransfer(); d.items.add(new File(["x"], "take.wav")); return d; });
    await w.getByTestId("composer").dispatchEvent("dragenter", { dataTransfer: dt });
    await expect(w.getByText("Drop files for the assistant")).toBeVisible();
    await shot(w, "session-drop-overlay", theme);
    await w.getByTestId("composer").dispatchEvent("drop", { dataTransfer: dt });
    await expect(w.getByText("Drop files for the assistant")).toHaveCount(0);

    await w.getByRole("button", { name: "Hide side panel" }).click();
    await expect(w.locator("#side-panel")).toBeHidden();
    await shot(w, "session-empty", theme);

    await w.getByRole("button", { name: /^Model:/ }).click();
    await expect(w.getByRole("option").first()).toBeVisible();
    await shot(w, "session-model-menu", theme);
    await w.keyboard.press("Escape");

    const box = w.getByTestId("composer").getByRole("textbox");
    const say = async (text: string) => { await expect(box).toBeEnabled(); await box.fill(text); await box.press("Enter"); };
    await say("steps");
    await expect(w.getByTestId("msg-assistant").filter({ hasText: "All done." })).toHaveCount(1);
    await expect(w.getByTestId("composer").getByRole("button", { name: "Stop" })).toHaveCount(0);
    await say("ask");
    await expect(w.getByTestId("permission")).toContainText("Run a command");
    await shot(w, "session-chat", theme);
  });

  test(`session in ${theme}: terminal`, async () => {
    const w = await session("terminal");
    await expect(w.getByTestId("terminal")).toContainText("fake claude ready");
    await w.getByRole("button", { name: "Show side panel" }).waitFor({ state: "hidden" }).catch(() => undefined);
    await shot(w, "session-terminal", theme, [w.locator(".xterm-cursor, .xterm-helper-textarea")]);
  });

  test(`session in ${theme}: Live not connected`, async () => {
    const w = await session("chat", false);
    await expect(w.getByText("Live isn't connected")).toBeVisible();
    await stripShot(w, "strip-disconnected");
    await w.getByTestId("live-strip").getByRole("button", { name: "Fix", exact: true }).click();
    await expect(w.getByText("Open Ableton Live.")).toBeVisible();
    await shot(w, "session-live-disconnected", theme);
  });
}
