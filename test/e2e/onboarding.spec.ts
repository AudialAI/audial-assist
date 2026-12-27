import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { FakeAudial } from "../fakes/fake-audial";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, hubPath, launch, tempHome, WIN } from "./helpers";

test("first run: choose Claude, connect Live, sign in to Audial, start", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  const live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  live.setState({ tempo: 124, name: "" });
  const api = new FakeAudial();
  await api.start();
  const app = await launch(home, appEnv(home, f, { AUDIAL_API_BASE_URL: api.base + "/api" }));
  try {
    const w = await app.firstWindow();
    await expect(w.getByRole("heading", { name: "Audial Assist" })).toBeVisible();
    await expect(w.getByText("The AI assistant for your DAW (Ableton Live today)")).toBeVisible();
    expect(await w.evaluate(() => /\p{Extended_Pictographic}/u.test(document.body.innerText))).toBe(false); // icons are drawn, not emoji
    await w.getByRole("button", { name: "Get started" }).click();
    await expect(w.getByRole("heading", { name: "Choose your AI" })).toBeVisible();
    // Before the AI is chosen: the user brings it, and its provider (not Audial) bills it.
    const byo = w.getByTestId("byo-ai");
    await expect(byo).toContainText("You bring the AI.");
    await expect(byo).toContainText("Audial Assist includes no AI model. The AI is your own: you sign in with your own account, and its provider bills you for what you use, not Audial.");
    const cards: [RegExp, string, [string, string][]][] = [
      [/^Claude\b/, "A Claude subscription or Anthropic API credits",
        [["Claude plans", "https://claude.com/pricing"], ["Anthropic API pricing", "https://platform.claude.com/docs/en/about-claude/pricing"]]],
      [/^ChatGPT\b/, "A ChatGPT subscription or OpenAI API credits",
        [["ChatGPT plans", "https://chatgpt.com/pricing"], ["OpenAI API pricing", "https://openai.com/api/pricing/"]]],
      [/^Other or free models\b/, "A provider such as OpenRouter, or a free open-source model",
        [["OpenRouter pricing", "https://openrouter.ai/pricing"], ["Free and local models", "https://opencode.ai/docs/providers/"]]],
    ];
    const opened = () => { try { return fs.readFileSync(path.join(home, "opened-urls.txt"), "utf8"); } catch { return ""; } };
    for (const [name, billing, links] of cards) {
      const option = w.getByTestId("agent-option").filter({ has: w.getByRole("button", { name }) });
      await expect(option.getByRole("button", { name })).toContainText(billing);
      for (const [label, url] of links) {
        await option.getByRole("link", { name: label }).click();
        await expect.poll(opened).toContain(url + "\n");
      }
    }
    await expect(w.getByText("Audial's own tools (stems, synth presets, transcription and more) are separate: they run on your Audial plan.")).toBeVisible();
    await expect(w.getByRole("heading", { name: "Choose your AI" })).toBeVisible(); // a link never chooses
    const claude = w.getByRole("button", { name: /^Claude\b/ });
    await expect(claude).toContainText("Installed · 2.1.330");
    await claude.click();

    await expect(w.getByRole("heading", { name: "Sign in to Claude Code" })).toBeVisible();
    await expect(w.getByText("Already signed in")).toBeVisible();
    await w.getByRole("button", { name: "Continue" }).click();

    await expect(w.getByRole("heading", { name: "Connect Ableton Live" })).toBeVisible();
    await w.getByRole("button", { name: "Install Audial control surface" }).click();
    await expect(w.getByText("Control surface installed")).toBeVisible();
    await expect(w.getByText("Connected to Live 12.4.16")).toBeVisible();
    await expect(w.getByLabel("Open Audial Assist when Live starts")).toBeChecked();
    expect(JSON.parse(fs.readFileSync(path.join(home, ".audial", "live", "open-app.json"), "utf8")))
      .toEqual(WIN ? { win_exe: expect.stringMatching(/\.exe$/i) } : { mac_bundle_id: "ai.audialmusic.audialassist" });
    await w.getByRole("button", { name: "Continue" }).click();

    await expect(w.getByRole("heading", { name: /Add Audial/ })).toBeVisible();
    await expect(w.getByText("Everything else in this app is free.")).toBeVisible();
    api.pendingPolls = 4; // ~4 s in the browser: the app shows the code the approval page asks you to check
    await w.getByRole("button", { name: "Sign in to Audial" }).click();
    await expect(w.getByTestId("audial-code")).toContainText("ABCD-EFGH");
    await expect(w.getByText("Signed in as maya@example.com · Audial plan active")).toBeVisible();
    await expect(w.getByTestId("audial-code")).toHaveCount(0);
    expect(fs.readFileSync(path.join(home, "opened-urls.txt"), "utf8")).toContain("/device?code=ABCD-EFGH");
    await w.getByRole("button", { name: "Continue" }).click();

    await expect(w.getByRole("heading", { name: "How should the assistant change your set?" })).toBeVisible();
    await expect(w.getByLabel("Change freely, ask before deleting")).toBeChecked();
    await w.getByRole("button", { name: "Start making music" }).click();

    await expect(w.getByTestId("live-strip")).toContainText("124 BPM");
    await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
    const start = agentStarts(f.agentLog)[0];
    expect(start.name).toBe("claude");
    expect(start.args[0]).toBe("-p"); // a first run shows the chat
    expect(start.args).toContain("--session-id");
    expect(start.args).toContain("--strict-mcp-config");
    expect(start.cwd).toBe(path.join(home, "Music", "Audial Assist", "Sessions", live.state.set_id));
    expect(fs.existsSync(path.join(home, "Music", "Audial for Live"))).toBe(false); // a fresh install: the new names only
    expect(start.env.AUDIAL_APP_SOCKET).toBe(hubPath(home));
    const settings = JSON.parse(fs.readFileSync(path.join(appDir(home), "settings.json"), "utf8"));
    expect(settings).toEqual({ agent: "claude", freedom: "free", openWithLive: true, onboarded: true, chatStyle: "chat", speed: "fast", appearance: "system" });
    await expect(w.getByTestId("composer")).toBeVisible();
    expect(fs.readFileSync(f.uvLog, "utf8")).toContain("audial-live install");
  } finally {
    await app.close();
    await live.stop();
    await api.stop();
  }
});

test("ChatGPT while signed out of Codex: Codex signs in with its own sign-in command, in the app's own Codex home", async () => {
  // No Codex session to answer: one could save a "don't ask again" rule, or trust a folder, in that home.
  const home = tempHome();
  const f = fakeBin(home);
  const app = await launch(home, appEnv(home, f, { FAKE_CODEX_LOGGED_OUT: "1" }));
  try {
    const w = await app.firstWindow();
    await w.getByRole("button", { name: "Get started" }).click();
    await w.getByRole("button", { name: /^ChatGPT\b/ }).click();
    await expect(w.getByRole("heading", { name: "Sign in to Codex" })).toBeVisible();
    const steps = w.locator("ol.checklist");
    await expect(steps).toContainText("Your browser opens ChatGPT: sign in there.");
    await expect(steps).not.toContainText(/trust|prompt/i);
    await w.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect.poll(() => agentStarts(f.agentLog).filter((s) => s.name === "codex").map((s) => [s.args, s.env.CODEX_HOME]))
      .toEqual([[["login"], path.join(appDir(home), "codex")]]);
  } finally {
    await app.close();
  }
});
