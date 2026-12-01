// Usage data (TELEMETRY.md), in the real app against a fake PostHog (never the real one): the first-run choice,
// Settings, "Show what's shared", the switch that turns it off entirely, and what a chat sends: counts and fixed
// values, never the words.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeAudial } from "../fakes/fake-audial";
import { FakeLive } from "../fakes/fake-live";
import { FakePostHog } from "../fakes/fake-posthog";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, openDialog, ROOT, tempHome } from "./helpers";
import { USAGE_LINE } from "../../src/shared/telemetry";

const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const INSTALL = "0b7c9a52-3f0e-4d3a-9c1b-2a6f8e4d5c70";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PLUMBING = { $lib: "audial-assist", $geoip_disable: true, $ip: "0.0.0.0" };

let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive; let ph: FakePostHog;
let app: ElectronApplication | null = null; let w: Page;

const telemetryFile = () => path.join(appDir(home), "telemetry.json");
const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An install that went through the first run already (from before usage sharing existed, unless `usage` is given). */
function onboarded(chatStyle: "terminal" | "chat" = "terminal", usage?: "share" | "none"): void {
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle }));
  if (usage) {
    fs.writeFileSync(telemetryFile(), JSON.stringify({ usage: { choice: usage, at: "2026-11-27T00:00:00.000Z", consentVersion: 1 },
      ...(usage === "share" ? { installId: INSTALL, firstOpenSent: true } : {}), lastVersion: VERSION }));
  }
}

async function open(env: Record<string, string> = {}): Promise<void> {
  app = await launch(home, appEnv(home, f, { AUDIAL_TELEMETRY_HOST: ph.host, AUDIAL_TELEMETRY_FLUSH_MS: "200", ...env }));
  w = await app.firstWindow();
}
async function close(): Promise<void> { await app?.close(); app = null; }

test.beforeEach(async () => {
  home = tempHome();
  f = fakeBin(home);
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  ph = new FakePostHog();
  await ph.start();
});
test.afterEach(async () => {
  await close();
  await live.stop();
  await ph.stop();
});

test("first run: asked after the welcome, nothing sent before Share, then the first open goes", async () => {
  await open();
  await w.getByRole("button", { name: "Get started" }).click();
  const step = w.getByTestId("usage-choice");
  await expect(step.getByRole("heading", { name: "Share usage data?" })).toBeVisible();
  // Honest about what it is: not "anonymous", since a sign-in links it to the account.
  await expect(step.getByTestId("usage-line")).toHaveText("Which features you use and the errors the app runs into. Never what you type, file or set names, or audio. If you sign in to Audial, it's linked to your Audial account.");
  expect(USAGE_LINE).toBe(await step.getByTestId("usage-line").textContent());
  await expect(step).not.toContainText(/anonymous/i);
  // Two equal buttons, neither chosen for you.
  const share = step.getByRole("button", { name: "Share usage data" });
  const none = step.getByRole("button", { name: "Don't share" });
  expect(await share.getAttribute("class")).toBe(await none.getAttribute("class"));
  expect(await step.locator("input:checked").count()).toBe(0);
  await step.getByText("Exactly what's sent").click();
  await expect(step).toContainText("turn_done");
  await expect(step).toContainText("Never sent: what you type, and the assistant's replies; file paths; set, track and clip names; audio; plug-in settings; your Audial key or email.");
  await expect(step).toContainText("linked to your Audial account by its id, never your email");
  await quiet(800);
  expect(ph.requests).toEqual([]);
  expect(fs.existsSync(telemetryFile()) ? JSON.parse(fs.readFileSync(telemetryFile(), "utf8")).installId : undefined).toBeUndefined();

  await share.click();
  await expect(w.getByRole("heading", { name: "Choose your AI" })).toBeVisible();
  // This open (the first with sharing on) and Live, which is connected.
  await expect.poll(() => ph.names()).toEqual(["app_first_open", "app_open", "live_connected"]);
  const req = ph.requests[0];
  expect(req.url).toBe("/a7r/batch");
  expect(Object.keys(req.body).sort()).toEqual(["api_key", "batch"]);
  expect(req.body.api_key).toMatch(/^phc_\w+$/);
  const [first, opened] = ph.events;
  expect(first.properties).toEqual({ app_version: VERSION, os: process.platform === "win32" ? "windows" : "macos", os_version: expect.stringMatching(/^\d+(\.\d+)?$/), cpu: process.arch, ...PLUMBING });
  expect(opened.properties).toEqual(PLUMBING);
  expect(first.distinct_id).toMatch(UUID);
  const saved = JSON.parse(fs.readFileSync(telemetryFile(), "utf8"));
  expect(saved).toMatchObject({ installId: first.distinct_id, usage: { choice: "share", consentVersion: 1 } });

  // The next start asks nothing and sends one open, from the same id.
  await close();
  await open();
  await w.getByRole("button", { name: "Get started" }).click();
  await expect(w.getByRole("heading", { name: "Choose your AI" })).toBeVisible();
  await expect.poll(() => ph.names().sort()).toEqual(["app_first_open", "app_open", "app_open", "live_connected", "live_connected"]);
  expect(new Set(ph.events.map((e) => e.distinct_id))).toEqual(new Set([first.distinct_id]));
});

test("an earlier install is asked before its session; \"Don't share\" sends nothing, errors included", async () => {
  onboarded("terminal");
  await open();
  await expect(w.getByRole("heading", { name: "Share usage data?" })).toBeVisible();
  await expect(w.getByTestId("live-strip")).toHaveCount(0);
  await w.getByRole("button", { name: "Don't share" }).click();
  await expect(w.getByTestId("live-strip")).toBeVisible();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
  await w.getByRole("button", { name: "Export" }).click();
  await w.evaluate(() => { setTimeout(() => { throw new Error("broke"); }, 0); });
  const dialog = await openDialog(w, "Settings");
  await expect(dialog.getByLabel("Don't share")).toBeChecked();
  await expect(dialog.getByLabel("Share usage data")).not.toBeChecked();
  await quiet(1000);
  await close();
  expect(JSON.parse(fs.readFileSync(telemetryFile(), "utf8"))).toEqual({
    usage: { choice: "none", at: expect.any(String), consentVersion: 1 }, lastVersion: VERSION });

  await open();
  await expect(w.getByTestId("live-strip")).toBeVisible(); // asked once
  await quiet(800);
  expect(ph.requests).toEqual([]);
});

test("Settings turns sharing on and off; Show what's shared lists exactly what was sent", async () => {
  onboarded("terminal", "none");
  live.setState({ tempo: 124, name: "Sunrise" });
  await open();
  await expect(w.getByTestId("live-strip")).toContainText("124 BPM");
  await expect.poll(() => agentStarts(f.agentLog).length, { timeout: 20_000 }).toBe(1); // started before sharing: no ai_detected, chat_started
  let dialog = await openDialog(w, "Settings");
  await dialog.getByLabel("Share usage data").check();
  // What's true now goes at once: this open (the first with sharing on) and Live.
  await expect.poll(() => ph.names()).toEqual(["app_first_open", "app_open", "live_connected"]);
  expect(ph.events[2].properties).toEqual({ live_version: "12.4.16", ...PLUMBING });
  const id = JSON.parse(fs.readFileSync(telemetryFile(), "utf8")).installId;
  expect(id).toMatch(UUID);
  await dialog.getByRole("button", { name: "Close" }).click();

  await w.getByRole("button", { name: "Mix check" }).click();
  await expect.poll(() => ph.names()).toEqual(["app_first_open", "app_open", "live_connected", "quick_action"]);
  expect(ph.events[3].properties).toEqual({ action: "mix_check", ...PLUMBING });

  dialog = await openDialog(w, "Settings");
  await dialog.getByRole("button", { name: "Show what's shared" }).click();
  const shared = w.getByRole("dialog", { name: "What's shared" });
  await expect(shared).toContainText(id);
  const entries = shared.getByTestId("shared-event");
  await expect(entries).toHaveCount(4);
  await expect(entries.nth(0)).toContainText("quick_action");
  await expect(entries.nth(0)).toContainText("action: mix_check");
  await expect(entries.nth(1)).toContainText("live_connected");
  await expect(entries.nth(1)).toContainText("live_version: 12.4.16");
  await expect(entries.nth(2)).toContainText("app_open");
  await expect(entries.nth(2)).toContainText("sent by: audial-assist");
  await expect(entries.nth(3)).toContainText("app_first_open");
  await expect(entries.nth(3)).toContainText(`app_version: ${VERSION}`);
  const log = JSON.parse(fs.readFileSync(path.join(appDir(home), "telemetry-sent.json"), "utf8"));
  expect(log.map((e: any) => [e.event, e.properties])).toEqual(ph.events.map((e) => [e.event, e.properties]));
  await shared.getByRole("button", { name: "Close" }).click();

  await dialog.getByLabel("Don't share").check();
  await dialog.getByRole("button", { name: "Close" }).click();
  await w.getByRole("button", { name: "Export" }).click();
  await quiet(800);
  expect(ph.names()).toEqual(["app_first_open", "app_open", "live_connected", "quick_action"]);
});

test("AUDIAL_TELEMETRY=0 turns it off for this copy: no question, nothing sent, Settings says so", async () => {
  await open({ AUDIAL_TELEMETRY: "0" });
  await w.getByRole("button", { name: "Get started" }).click();
  await expect(w.getByRole("heading", { name: "Choose your AI" })).toBeVisible();
  await close();

  onboarded("terminal");
  await open({ AUDIAL_TELEMETRY: "0" });
  await expect(w.getByTestId("live-strip")).toBeVisible();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
  const dialog = await openDialog(w, "Settings");
  await expect(dialog).toContainText("Sharing usage data is off in this copy of the app (AUDIAL_TELEMETRY=0).");
  await expect(dialog.getByLabel("Share usage data")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Show what's shared" }).click();
  await expect(w.getByRole("dialog", { name: "What's shared" })).toContainText("Nothing has been sent.");
  await quiet(800);
  expect(ph.requests).toEqual([]);
  expect(fs.existsSync(telemetryFile())).toBe(false);
});

test("a chat sends counts and fixed values (Audial tool, alignment, a window error), never the words", async () => {
  onboarded("chat", "share");
  await open();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
  const box = w.getByTestId("composer").getByRole("textbox");
  await expect(box).toBeEnabled();
  await box.fill("split Vocals take 3 for maya@example.com");
  await box.press("Enter");
  await expect(w.getByTestId("msg-assistant").filter({ hasText: "Split Vocals take 3." })).toBeVisible();
  await expect(box).toBeEnabled();
  await expect(w.getByTestId("composer").getByRole("button", { name: "Stop" })).toHaveCount(0);
  await box.fill("align Vocals take 3 to /Users/maya/Music/take.wav");
  await box.press("Enter");
  await expect(w.getByTestId("msg-assistant").filter({ hasText: "Aligned." })).toBeVisible();
  await w.evaluate(() => { setTimeout(() => { throw new Error("Track Vocals take 3 in /Users/maya/Music/Song.als"); }, 0); });

  const has = (n: string) => ph.names().filter((x) => x === n).length;
  await expect.poll(() => [has("turn_done"), has("audial_tool"), has("align_result"), has("error")]).toEqual([2, 1, 1, 1]);
  const names = ph.names();
  expect(names).toEqual(expect.arrayContaining(["app_open", "live_connected", "ai_detected", "chat_started"]));
  expect(names).not.toContain("app_first_open"); // this install shared before
  const one = (n: string) => ph.events.find((e) => e.event === n)!.properties;
  expect(one("ai_detected")).toEqual({ cli: "claude", cli_version: "2.1.330", ...PLUMBING });
  expect(one("chat_started")).toEqual({ resumed: false, ...PLUMBING });
  expect(one("audial_tool")).toEqual({ tool: "stem_split", result: "ok", ...PLUMBING });
  expect(one("align_result")).toEqual({ method: "onset", basis: "identity", ...PLUMBING });
  expect(one("turn_done")).toEqual({ duration_ms: expect.any(Number), live_tool_calls: 0, live_tools: {}, error: false, changed: false, ...PLUMBING });
  const err = one("error");
  expect(err.category).toBe("renderer_error");
  expect(err.stack).toMatch(/^Error(\n {4}at [^\n]+)+$/);
  for (const e of ph.events) expect(e.distinct_id).toBe(INSTALL);
  // Nothing the producer wrote, no name from the set, no path, no output.
  const raw = ph.raw();
  for (const s of ["Vocals", "maya", "/Users", "Song.als", "Saved", "Split", "Aligned", "take.wav"]) expect(raw, s).not.toContain(s);
});

test("an Audial sign-in ties the install to the Audial account's id, never the email or the key", async () => {
  const api = new FakeAudial();
  await api.start();
  try {
    onboarded("terminal", "share");
    await open({ AUDIAL_API_BASE_URL: api.base + "/api" });
    await expect(w.getByTestId("live-strip")).toBeVisible();
    await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
    const dialog = await openDialog(w, "Settings");
    await dialog.getByRole("button", { name: "Sign in to Audial" }).click();
    await expect(dialog.getByText("Signed in as maya@example.com")).toBeVisible();
    await expect.poll(() => ph.names()).toEqual(expect.arrayContaining(["audial_signed_in", "$identify"]));
    const ids = ph.events.filter((e) => e.event === "$identify");
    expect(ids).toEqual([{ uuid: expect.stringMatching(UUID), event: "$identify", distinct_id: api.userId, timestamp: expect.any(String),
      properties: { $anon_distinct_id: INSTALL, ...PLUMBING } }]);
    expect(ph.events.find((e) => e.event === "audial_signed_in")!.properties).toEqual(PLUMBING);
    await quiet(500);
    expect(ph.raw()).not.toContain("maya@example.com");
    expect(ph.raw()).not.toContain(api.key);
    expect(JSON.parse(fs.readFileSync(telemetryFile(), "utf8")).identified).toBe(api.userId);
  } finally {
    await close();
    await api.stop();
  }
});
