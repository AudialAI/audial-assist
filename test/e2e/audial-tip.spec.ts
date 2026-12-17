// Audial's jobs for a user without an Audial plan, in the chat view (main/audial/gate.ts): the free-run offer, the
// assistant going its own way, and the quieter note after the reply. AUDIAL_SHOTS=<dir> saves screenshots of both.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeAudial } from "../fakes/fake-audial";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, tempHome } from "./helpers";

let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive; let api: FakeAudial;
let app: ElectronApplication | null = null; let w: Page;
const SHOTS = process.env.AUDIAL_SHOTS;

async function start(plan: { subscribed: boolean; remaining?: number; signedOut?: boolean }, extra: object = {}): Promise<void> {
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"),
    JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat", ...extra }));
  api.subscribed = plan.subscribed; api.remaining = plan.remaining ?? null;
  if (!plan.signedOut) {
    fs.mkdirSync(path.join(home, ".audial"), { recursive: true });
    fs.writeFileSync(path.join(home, ".audial", "credentials.json"), JSON.stringify({ api_key: api.key, user_id: api.userId,
      email: "maya@example.com", key_name: "k", api_base_url: api.base + "/api" }), { mode: 0o600 });
  }
  app = await launch(home, appEnv(home, f, { AUDIAL_API_BASE_URL: api.base + "/api" }));
  w = await app.firstWindow();
  await w.setViewportSize({ width: 1000, height: 660 });
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
  // The app knows the plan before the first message (the side panel says so).
  if (!plan.signedOut) await expect(w.getByText(plan.subscribed ? /Audial plan active/ : /No Audial plan/).first()).toBeVisible();
}

const composer = () => w.getByTestId("composer");
const box = () => composer().getByRole("textbox");
const reply = (text: string | RegExp) => w.getByTestId("msg-assistant").filter({ hasText: text });
async function say(text: string): Promise<void> {
  await expect(box()).toBeEnabled();
  await expect(composer().getByRole("button", { name: "Stop" })).toHaveCount(0);
  await box().fill(text);
  await box().press("Enter");
}
/** What the assistant was told when the Audial job didn't run: the refused tool's output. */
async function toldAssistant(): Promise<string> {
  const row = w.getByTestId("tool").filter({ hasText: "Stem split" }).last();
  if ((await row.locator(".tool-head").getAttribute("aria-expanded")) !== "true") await row.locator(".tool-head").click();
  return (await row.locator(".tool-output").textContent()) ?? "";
}
const LIVE_REPLY = "Live can't split stems on its own, so I left the song as it is.";
const opened = () => { try { return fs.readFileSync(path.join(home, "opened-urls.txt"), "utf8"); } catch { return ""; } };
/** Light and dark. */
async function shot(name: string, el = w.locator("body")): Promise<void> {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await w.emulateMedia({ colorScheme });
    await el.screenshot({ path: path.join(SHOTS, name.replace(".png", `-${colorScheme}.png`)), animations: "disabled" });
  }
  await w.emulateMedia({ colorScheme: null });
}

test.beforeEach(async () => {
  home = tempHome();
  f = fakeBin(home);
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  api = new FakeAudial();
  await api.start();
});
test.afterEach(async () => {
  await app?.close();
  app = null;
  await live.stop();
  await api.stop();
});

test("with free runs left, an Audial job waits on the offer: See tools, then Do it without Audial", async () => {
  await start({ subscribed: false, remaining: 4 });
  await say("stems");
  const offer = w.getByTestId("audial-offer");
  await expect(offer).toContainText("Audial's AI Stem Splitter can do this better.");
  await expect(offer.getByRole("button", { name: "Use a free run · 4 left" })).toBeVisible();
  await expect(offer.getByRole("button", { name: "Always allow" })).toHaveCount(0);
  await shot("offer-chat.png");
  await shot("offer-card.png", offer);
  await offer.getByRole("button", { name: "See tools" }).click();
  await expect.poll(opened).toContain("https://audialmusic.ai/tools?utm_source=audial-assist&utm_medium=app&utm_campaign=audial-offer\n");
  await expect(offer).toBeVisible(); // the offer still waits for an answer
  await offer.getByRole("button", { name: "Do it without Audial" }).click();
  await expect(reply(LIVE_REPLY)).toHaveCount(1);
  expect(await toldAssistant()).toMatch(/^Not run: the user chose to do this without Audial\. Do it with Live's own tools/);
  await expect(w.getByTestId("permission")).toContainText("Without Audial");
  await expect(w.getByTestId("notice")).toHaveCount(0); // they said no: no second note about it
});

test("Use a free run lets the job through; after the last one, the next job goes Live's way", async () => {
  await start({ subscribed: false, remaining: 1 });
  await say("stems");
  const use = w.getByTestId("audial-offer").getByRole("button", { name: "Use a free run · 1 left" });
  await expect(use).toBeVisible();
  // The run is spent once Audial runs: before the click, since the reply (and the app's next look at the account) can
  // come before the click returns.
  api.remaining = 0;
  await use.click();
  await expect(reply("Split it with Audial.")).toHaveCount(1);
  await expect(w.getByTestId("permission")).toContainText("Used a free run");
  await expect(w.getByText(/0 free runs left/)).toBeVisible(); // the app asked Audial again after the reply
  await say("stems");
  await expect(reply(LIVE_REPLY)).toHaveCount(1);
  await expect(w.getByTestId("audial-offer")).toHaveCount(0);
});

test("out of free runs: the assistant goes its own way at once, then one quiet note, once a run of the app", async () => {
  await start({ subscribed: false, remaining: 0 });
  await expect(w.locator(".notice.audial-plan")).toContainText("No Audial plan and no free runs left."); // as before
  await say("stems");
  await expect(reply(LIVE_REPLY)).toHaveCount(1);
  await expect(w.getByTestId("audial-offer")).toHaveCount(0);
  const note = w.locator(".notice.audial-tip");
  await expect(note).toContainText("Audial's AI Stem Splitter can do this better.");
  await expect(w.locator(".notice")).toHaveCount(1); // one note about Audial at a time: it took the plan note's place
  await expect(note.getByRole("button", { name: "Sign in" })).toHaveCount(0); // signed in already
  await shot("tip-chat.png");
  await shot("tip-note.png", note);
  await note.getByRole("button", { name: "See tools" }).click();
  await expect.poll(opened).toContain("https://audialmusic.ai/tools?utm_source=audial-assist&utm_medium=app&utm_campaign=audial-tip\n");
  expect(await toldAssistant()).toMatch(/^Not run: the user has no Audial plan and no free runs left\. Do it with Live's own tools/);
  await note.getByRole("button", { name: "Dismiss" }).click();
  await expect(note).toHaveCount(0);
  await say("stems");
  await expect(reply(LIVE_REPLY)).toHaveCount(2);
  await expect(w.locator(".notice.audial-tip")).toHaveCount(0); // once a run of the app
  const saved = JSON.parse(fs.readFileSync(path.join(appDir(home), "settings.json"), "utf8"));
  expect(Object.keys(saved.audialTipsShown)).toEqual(["stem_split"]);
});

test("signed out: the note offers Sign in; Don't show these turns it off for good", async () => {
  await start({ subscribed: false, signedOut: true });
  await expect(w.getByRole("button", { name: "Sign in to Audial" }).first()).toBeVisible();
  await say("stems");
  await expect(reply(LIVE_REPLY)).toHaveCount(1);
  expect(await toldAssistant()).toMatch(/^Not run: the user isn't signed in to Audial\./);
  const note = w.locator(".notice.audial-tip");
  await expect(note.getByRole("button", { name: "Sign in" })).toBeVisible();
  await note.getByRole("button", { name: "Don't show these" }).click();
  await expect(note).toHaveCount(0);
  await expect.poll(() => JSON.parse(fs.readFileSync(path.join(appDir(home), "settings.json"), "utf8")).audialTips).toBe(false);
});

test("a week since the note named this tool isn't up yet: no note", async () => {
  await start({ subscribed: false, remaining: 0 }, { audialTipsShown: { stem_split: Date.now() - 60_000 } });
  await say("stems");
  await expect(reply(LIVE_REPLY)).toHaveCount(1);
  await expect(w.locator(".notice.audial-tip")).toHaveCount(0);
});

test("a subscriber's Audial jobs run as before, with no card and no note", async () => {
  await start({ subscribed: true });
  await say("stems");
  await expect(reply("Split it with Audial.")).toHaveCount(1);
  await expect(w.getByTestId("audial-offer")).toHaveCount(0);
  await expect(w.getByTestId("permission")).toHaveCount(0);
  await expect(w.locator(".notice.audial-tip")).toHaveCount(0);
});
