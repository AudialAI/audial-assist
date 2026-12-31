// OpenCode 2: 2.7 runs in both views; another OpenCode 2 (2.6, say) isn't started, and the window offers OpenCode 2.7.0
// instead, in onboarding and in a set. (Nothing here runs the installer: it would reach the internet.)
import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, tempHome } from "./helpers";

test("onboarding: OpenCode 2.6 is shown as not supported, with the install for 2.7.0", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.6.7" }));
  try {
    const w = await app.firstWindow();
    await w.getByRole("button", { name: "Get started" }).click();
    const card = w.getByRole("button", { name: /^Other or free models\b/ });
    await expect(card).toContainText("Installed · 2.6.7 (not supported)");
    await card.click();
    await expect(w.getByRole("heading", { name: "This OpenCode isn't supported" })).toBeVisible();
    await expect(w.getByText("Assist works with OpenCode 2.7. Install OpenCode 2.7.0 to use it.")).toBeVisible();
    await expect(w.getByRole("button", { name: "Install OpenCode 2.7.0" })).toBeVisible();
  } finally { await app.close(); }
});

test("onboarding: OpenCode 2.7 is installed and goes straight to sign-in", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.7.0" }));
  try {
    const w = await app.firstWindow();
    await w.getByRole("button", { name: "Get started" }).click();
    const card = w.getByRole("button", { name: /^Other or free models\b/ });
    await expect(card).toContainText("Installed · 2.7.0");
    await expect(card).not.toContainText("not supported");
    await card.click();
    await expect(w.getByRole("heading", { name: "Sign in to OpenCode" })).toBeVisible();
    await expect(w.getByText("Already signed in")).toBeVisible(); // from `opencode auth list --standalone --format json`
  } finally { await app.close(); }
});

function setUp(chatStyle: "chat" | "terminal") {
  const home = tempHome();
  const f = fakeBin(home);
  const sdir = appDir(home);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "settings.json"), JSON.stringify({ agent: "opencode", freedom: "free", openWithLive: false, onboarded: true, chatStyle }));
  const live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  return { home, f, live };
}

test("in a set: OpenCode 2.6 isn't started; a card explains and opens the install for 2.7.0", async () => {
  const { home, f, live } = setUp("chat");
  await live.start();
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.6.7" }));
  try {
    const w = await app.firstWindow();
    const notice = w.locator(".notice.opencode-v2");
    await expect(notice).toContainText("Assist works with OpenCode 2.7. Install OpenCode 2.7.0 to use it.");
    await expect(w.locator(".notice", { hasText: "Couldn't start" })).toHaveCount(0); // one card, not two
    expect(agentStarts(f.agentLog).filter((s) => s.name === "opencode" && s.args[0] === "serve")).toHaveLength(0);
    await notice.getByRole("button", { name: "Install OpenCode 2.7.0" }).click();
    const dialog = w.getByRole("dialog", { name: "Install OpenCode 2.7.0" });
    await expect(dialog).toContainText("It replaces the OpenCode you have. Your OpenCode chats and sign-ins stay.");
    await expect(dialog.getByRole("button", { name: "Install OpenCode 2.7.0" })).toBeVisible();
  } finally { await app.close(); await live.stop(); }
});

test("in a set: OpenCode 2.7 starts in the chat view, answers, and asks before a command", async () => {
  const { home, f, live } = setUp("chat");
  await live.start();
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.7.0" }));
  try {
    const w = await app.firstWindow();
    await expect.poll(() => agentStarts(f.agentLog).filter((s) => s.name === "opencode" && s.args[0] === "serve").length).toBe(1);
    const box = w.getByTestId("composer").getByRole("textbox");
    await expect(box).toBeEnabled();
    await box.fill("hello");
    await box.press("Enter");
    await expect(w.getByTestId("msg-assistant").filter({ hasText: "Hi from fake opencode 2" })).toHaveCount(1);
    await expect(w.getByTestId("composer").getByRole("button", { name: "Stop" })).toHaveCount(0);
    await box.fill("ask");
    await box.press("Enter");
    const card = w.getByTestId("permission");
    await expect(card).toContainText("Run a command");
    await card.getByRole("button", { name: "Allow once" }).click();
    await expect(card).toContainText("Allowed");
    await expect(w.getByTestId("msg-assistant").filter({ hasText: "Done" })).toHaveCount(1);
    await expect(w.locator(".notice.opencode-v2")).toHaveCount(0);
  } finally { await app.close(); await live.stop(); }
});

test("in a set: OpenCode 2.7's terminal view runs its own server (--standalone), not the user's shared one", async () => {
  const { home, f, live } = setUp("terminal");
  await live.start();
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.7.0" }));
  try {
    const w = await app.firstWindow();
    await expect(w.getByTestId("terminal")).toContainText("fake opencode ready");
    const start = agentStarts(f.agentLog).find((s) => s.name === "opencode");
    expect(start?.args[0]).toBe("--standalone");
  } finally { await app.close(); await live.stop(); }
});

test("in a set: an OpenCode 2.7 terminal whose Assist plugin never says it started is stopped, and the card says why", async () => {
  const { home, f, live } = setUp("terminal");
  await live.start();
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.7.0", FAKE_NO_PLUGIN: "1" }));
  try {
    const w = await app.firstWindow();
    await expect(w.getByTestId("terminal")).toContainText("fake opencode ready");
    await expect(w.locator(".notice", { hasText: "Assist's OpenCode plugin" })).toBeVisible({ timeout: 25_000 });
    await expect(w.locator(".notice", { hasText: "The assistant stopped." })).toBeVisible();
  } finally { await app.close(); await live.stop(); }
});

test("in a set: an OpenCode 2.7 terminal whose plugin says it started runs on", async () => {
  const { home, f, live } = setUp("terminal");
  await live.start();
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.7.0" }));
  try {
    const w = await app.firstWindow();
    await expect(w.getByTestId("terminal")).toContainText("fake opencode ready");
    await w.waitForTimeout(17_000);
    await expect(w.locator(".notice", { hasText: "Assist's OpenCode plugin" })).toHaveCount(0);
    await expect(w.locator(".notice", { hasText: "The assistant stopped." })).toHaveCount(0);
  } finally { await app.close(); await live.stop(); }
});
