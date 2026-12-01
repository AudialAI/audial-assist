// Screenshots of the states the launch shows (the header, the first run's AI choice, Help), with fakes. Skipped unless
// AUDIAL_SHOTS names a folder to write them to:
//   npm run build && AUDIAL_SHOTS=/tmp/shots npx playwright test test/e2e/screenshots.spec.ts
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, tempHome } from "./helpers";

const OUT = process.env.AUDIAL_SHOTS ?? "";
test.skip(!OUT, "set AUDIAL_SHOTS to a folder to take the screenshots");

let app: ElectronApplication | null = null; let live: FakeLive | null = null;
test.afterEach(async () => { await app?.close(); app = null; await live?.stop(); live = null; });

async function open(onboarded: boolean): Promise<Page> {
  const home = tempHome();
  const f = fakeBin(home);
  if (onboarded) {
    fs.mkdirSync(appDir(home), { recursive: true });
    fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: true, onboarded: true, chatStyle: "chat" }));
  }
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  live.setState({ tempo: 124, name: "Sunrise (final mix, v12, with the new vocal take)",
    selected_track: { index: 3, name: "Lead vocal, comped from takes 4–9", kind: "audio" },
    detail_clip: { track: 3, track_name: "Lead vocal, comped from takes 4–9", slot: null, start: 64, name: "Chorus 2 lead vocal comp, tuned and de-essed", length: 32, is_midi: false } });
  app = await launch(home, appEnv(home, f));
  const w = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(860, 760));
  await expect.poll(() => w.evaluate(() => window.innerWidth)).toBe(860);
  if (onboarded) await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
  return w;
}

test("screenshots: header, first run's AI choice, Help", async () => {
  fs.mkdirSync(OUT, { recursive: true });
  let w = await open(true);
  await expect(w.getByTestId("live-strip")).toContainText("clip: Chorus 2");
  await expect(w.getByText("What are we making?")).toBeVisible();
  await w.getByTestId("live-strip").screenshot({ path: path.join(OUT, "header.png") });
  await w.screenshot({ path: path.join(OUT, "session.png") });
  await w.getByTestId("live-strip").getByRole("button", { name: "Help" }).click();
  await expect(w.getByRole("dialog", { name: "Help" })).toBeVisible();
  await w.screenshot({ path: path.join(OUT, "help.png") });
  await w.getByRole("dialog", { name: "Help" }).screenshot({ path: path.join(OUT, "help-dialog.png") });
  await app!.close(); app = null; await live!.stop(); live = null;

  w = await open(false);
  await w.screenshot({ path: path.join(OUT, "first-run-welcome.png") });
  await w.getByRole("button", { name: "Get started" }).click();
  await expect(w.getByRole("heading", { name: "Choose your AI" })).toBeVisible();
  await expect(w.getByText("Installed · 2.1.330")).toBeVisible();
  await w.screenshot({ path: path.join(OUT, "first-run-choose-ai.png"), fullPage: true });
});
