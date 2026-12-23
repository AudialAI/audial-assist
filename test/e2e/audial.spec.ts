import { expect, test } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { FakeAudial } from "../fakes/fake-audial";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, hubPath, launch, tempHome } from "./helpers";

test("no Audial plan and no free runs: a See plans card after the turn; quick Audial actions locked when signed out", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const sdir = appDir(home);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "terminal" }));
  const api = new FakeAudial();
  await api.start();
  api.subscribed = false; api.remaining = 0;
  fs.mkdirSync(path.join(home, ".audial"), { recursive: true });
  fs.writeFileSync(path.join(home, ".audial", "credentials.json"), JSON.stringify({ api_key: api.key, user_id: api.userId,
    email: "maya@example.com", key_name: "k", api_base_url: api.base + "/api" }), { mode: 0o600 });
  const live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  const app = await launch(home, appEnv(home, f, { AUDIAL_API_BASE_URL: api.base + "/api" }));
  try {
    const w = await app.firstWindow();
    await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
    await expect(w.getByText("No Audial plan: 0 free runs left")).toBeVisible();
    await new Promise<void>((resolve) => {
      const req = http.request({ socketPath: hubPath(home), path: "/hook/claude/stop", method: "POST" }, (r) => { r.resume(); r.on("end", resolve); });
      req.end("{}");
    });
    await expect(w.getByText("No Audial plan and no free runs left.")).toBeVisible();
    await w.getByRole("button", { name: "See plans" }).click();
    await expect.poll(() => fs.readFileSync(path.join(home, "opened-urls.txt"), "utf8")).toContain("https://audialmusic.ai/pricing?utm_source=audial-assist&utm_medium=app&utm_campaign=plan-notice\n");

    fs.unlinkSync(path.join(home, ".audial", "credentials.json"));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].reload());
    await expect(w.getByRole("button", { name: "Split stems" })).toBeVisible();
    await expect(w.getByRole("button", { name: "Split stems" }).locator(".icon-lock")).toBeVisible();
    await expect(w.getByRole("button", { name: "Export" })).toBeVisible();
  } finally {
    await app.close();
    await live.stop();
    await api.stop();
  }
});

test("signing in to Audial from the session shows the code to check, and can open the page again", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const sdir = appDir(home);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "terminal" }));
  const api = new FakeAudial();
  await api.start();
  api.pendingPolls = 3; // ~3 s in the browser
  const live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  const app = await launch(home, appEnv(home, f, { AUDIAL_API_BASE_URL: api.base + "/api" }));
  try {
    const w = await app.firstWindow();
    await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
    await w.getByRole("button", { name: "Sign in to Audial" }).click();
    const code = w.getByTestId("audial-code");
    await expect(code).toContainText("ABCD-EFGH");
    await code.getByRole("button", { name: "Open the page again" }).click();
    await expect.poll(() => fs.readFileSync(path.join(home, "opened-urls.txt"), "utf8").split("\n").filter((l) => l.includes("/device?code=ABCD-EFGH")).length).toBe(2);
    await expect(w.getByText("Signed in as maya@example.com · Audial plan active")).toBeVisible({ timeout: 10_000 });
    await expect(code).toHaveCount(0);
    expect(api.requests.filter((r) => r.url === "/api/auth/device/code")).toHaveLength(1);
  } finally {
    await app.close();
    await live.stop();
    await api.stop();
  }
});

test("Make a synth preset asks which synth: Vital or Serum 2 (an empty chat, the side panel, a dropped file)", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const sdir = appDir(home);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
  const api = new FakeAudial();
  await api.start();
  fs.mkdirSync(path.join(home, ".audial"), { recursive: true });
  fs.writeFileSync(path.join(home, ".audial", "credentials.json"), JSON.stringify({ api_key: api.key, user_id: api.userId,
    email: "maya@example.com", key_name: "k", api_base_url: api.base + "/api" }), { mode: 0o600 });
  const live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  const app = await launch(home, appEnv(home, f, { AUDIAL_API_BASE_URL: api.base + "/api" }));
  try {
    const w = await app.firstWindow();
    const composer = w.getByTestId("composer");
    const box = composer.getByRole("textbox");
    await expect(box).toBeEnabled();
    const vital = "Make a Vital preset with Audial Resynth from the selected audio clip, and load it in Vital on a new MIDI track.";
    const serum = "Make a Serum 2 preset with Audial Resynth from the selected audio clip, and load it in Serum 2 on a new MIDI track.";

    // An empty chat's suggestion.
    const suggestions = w.locator(".suggestions");
    await suggestions.getByRole("button", { name: /Make a synth preset/ }).click();
    await expect(suggestions.getByRole("button", { name: /Make a synth preset/ })).toHaveCount(0);
    await suggestions.getByRole("button", { name: "Vital" }).click();
    await expect(box).toHaveValue(vital);

    // The side panel's quick action: Escape goes back without choosing.
    await box.fill("");
    const panel = w.locator(".panel");
    await panel.getByRole("button", { name: "Make a synth preset" }).click();
    await expect(panel.getByRole("button", { name: "Vital" })).toBeFocused();
    await w.keyboard.press("Escape");
    await expect(panel.getByRole("button", { name: "Vital" })).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Make a synth preset" })).toBeFocused();
    await expect(box).toHaveValue("");
    await panel.getByRole("button", { name: "Make a synth preset" }).click();
    await panel.getByRole("button", { name: "Serum 2" }).click();
    await expect(box).toHaveValue(serum);

    // A file dropped in the message box.
    await box.fill("");
    const file = path.join(home, "pad.wav");
    fs.writeFileSync(file, "RIFF");
    await app.evaluate(({ dialog }, list) => {
      (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: list });
    }, [file]);
    await composer.getByRole("button", { name: "Add files" }).click();
    await composer.getByRole("button", { name: "Make a synth preset (Resynth)" }).click();
    await composer.getByRole("button", { name: "Serum 2" }).click();
    await expect(box).toHaveValue(`Use Audial Resynth on "${file}" to make a Serum 2 preset, and load it in Serum 2 on a new MIDI track.`);
    await expect(composer.getByTestId("file-chip")).toHaveCount(0);
  } finally {
    await app.close();
    await live.stop();
    await api.stop();
  }
});

test("the Add vocals quick action sends its prompt", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const sdir = appDir(home);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
  const api = new FakeAudial();
  await api.start();
  fs.mkdirSync(path.join(home, ".audial"), { recursive: true });
  fs.writeFileSync(path.join(home, ".audial", "credentials.json"), JSON.stringify({ api_key: api.key, user_id: api.userId,
    email: "maya@example.com", key_name: "k", api_base_url: api.base + "/api" }), { mode: 0o600 });
  const live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  const app = await launch(home, appEnv(home, f, { AUDIAL_API_BASE_URL: api.base + "/api" }));
  try {
    const w = await app.firstWindow();
    const box = w.getByTestId("composer").getByRole("textbox");
    await expect(box).toBeEnabled();
    await w.locator(".panel").getByRole("button", { name: "Add vocals to this clip" }).click();
    await expect(box).toHaveValue("Add vocals over the selected clip with Audial Add Vocals. Ask me for the lyrics and the voice and style.");
  } finally {
    await app.close();
    await live.stop();
    await api.stop();
  }
});
