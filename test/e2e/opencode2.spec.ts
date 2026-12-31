// OpenCode 2, which Assist can't run yet: the window says so and offers OpenCode 1.19.6, in onboarding and in a set.
// (Nothing here runs the installer: it would reach the internet.)
import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, tempHome } from "./helpers";

test("onboarding: OpenCode 2 is shown as not supported, with the install for 1.19.6", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.6.7" }));
  try {
    const w = await app.firstWindow();
    await w.getByRole("button", { name: "Get started" }).click();
    const card = w.getByRole("button", { name: /^Other or free models\b/ });
    await expect(card).toContainText("Installed · 2.6.7 (not supported yet)");
    await card.click();
    await expect(w.getByRole("heading", { name: "OpenCode 2 isn't supported yet" })).toBeVisible();
    await expect(w.getByText("Assist doesn't work with OpenCode 2 yet")).toBeVisible();
    await expect(w.getByRole("button", { name: "Install OpenCode 1.19.6" })).toBeVisible();
  } finally { await app.close(); }
});

test("in a set: OpenCode 2 isn't started; a card explains and opens the install for 1.19.6", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const sdir = appDir(home);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "settings.json"), JSON.stringify({ agent: "opencode", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
  const live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  const app = await launch(home, appEnv(home, f, { FAKE_OPENCODE_VERSION: "2.6.7" }));
  try {
    const w = await app.firstWindow();
    const notice = w.locator(".notice.opencode-v2");
    await expect(notice).toContainText("Assist doesn't work with OpenCode 2 yet");
    await expect(w.locator(".notice", { hasText: "Couldn't start" })).toHaveCount(0); // one card, not two
    expect(agentStarts(f.agentLog).filter((s) => s.name === "opencode" && s.args[0] === "serve")).toHaveLength(0);
    await notice.getByRole("button", { name: "Install OpenCode 1.19.6" }).click();
    const dialog = w.getByRole("dialog", { name: "Install OpenCode 1.19.6" });
    await expect(dialog).toContainText("Installing it replaces OpenCode 2");
    await expect(dialog.getByRole("button", { name: "Install OpenCode 1.19.6" })).toBeVisible();
  } finally { await app.close(); await live.stop(); }
});
