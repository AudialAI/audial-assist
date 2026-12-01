// An install from before the rename (named Audial for Live): its settings and each set's chat come across on the
// first start of Audial Assist, the sets' folder stays where Claude Code keyed its chats, and Live opens the new app.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, tempHome, WIN } from "./helpers";

// Audial for Live only ever shipped for macOS: on Windows there is nothing to carry over or wait for.
test.skip(WIN, "the earlier app never shipped on Windows");

let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive; let app: ElectronApplication | null = null; let w: Page;
const oldAppDir = () => path.join(home, "Library", "Application Support", "Audial for Live");
const arg = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

async function open(env: Record<string, string> = {}, wait = true): Promise<void> {
  const before = agentStarts(f.agentLog).length;
  app = await launch(home, appEnv(home, f, env));
  w = await app.firstWindow();
  if (wait) await expect.poll(() => agentStarts(f.agentLog).length).toBeGreaterThan(before);
}

const SET = "abc123def456";
const CHAT = "11111111-aaaa-4bbb-8ccc-000000000001";
/** An earlier install as Audial for Live left it: onboarded, one set with a Claude chat. Live has that set open. */
function seedOld(): void {
  fs.mkdirSync(path.join(oldAppDir(), "agents", SET), { recursive: true });
  fs.writeFileSync(path.join(oldAppDir(), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: true, onboarded: true, chatStyle: "chat" }));
  fs.writeFileSync(path.join(oldAppDir(), "agents", SET, "state.json"), JSON.stringify({ setId: SET, name: "Sunrise", chats: { claude: CHAT }, lastAgent: "claude" }));
  fs.mkdirSync(path.join(home, "Music", "Audial for Live", "Sessions", SET), { recursive: true });
  fs.mkdirSync(path.join(home, ".audial", "live"), { recursive: true });
  fs.writeFileSync(path.join(home, ".audial", "live", "open-app.json"), JSON.stringify({ mac_bundle_id: "ai.audialmusic.audialforlive" }));
  live.setState({ set_id: SET, name: "Sunrise" });
}
const flag = () => JSON.parse(fs.readFileSync(path.join(home, ".audial", "live", "open-app.json"), "utf8"));

test.beforeEach(async () => {
  home = tempHome();
  f = fakeBin(home);
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
});
test.afterEach(async () => { await app?.close(); app = null; await live.stop(); });

test("an earlier install's chat resumes in its own folder, its settings come across, and Live opens the new app", async () => {
  // A chat made by the app, then everything renamed back to where Audial for Live kept it.
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "ask", openWithLive: true, onboarded: true, chatStyle: "chat" }));
  await open();
  const box = w.getByTestId("composer").getByRole("textbox");
  await expect(box).toBeEnabled();
  await box.fill("hello");
  await box.press("Enter");
  await expect(w.getByTestId("msg-assistant").filter({ hasText: "Hi from fake claude" })).toHaveCount(1);
  await expect(w.getByTestId("composer").getByRole("button", { name: "Stop" })).toHaveCount(0);
  await app!.close();
  app = null;
  const first = agentStarts(f.agentLog)[0];
  const setId = path.basename(first.cwd);
  fs.renameSync(appDir(home), oldAppDir());
  fs.renameSync(path.join(home, "Music", "Audial Assist"), path.join(home, "Music", "Audial for Live"));
  fs.renameSync(path.join(home, "Library", "Logs", "Audial Assist"), path.join(home, "Library", "Logs", "Audial for Live"));
  const flag = path.join(home, ".audial", "live", "open-app.json");
  fs.writeFileSync(flag, JSON.stringify({ mac_bundle_id: "ai.audialmusic.audialforlive" }));
  fs.writeFileSync(path.join(oldAppDir(), "agents", setId, "opencode-serve.pid"), "999999");

  await open();
  // The chat is back, and Claude Code resumes the same conversation in the same folder (it keys chats by that path).
  await expect(w.getByTestId("msg-user")).toContainText("hello");
  await expect(w.getByTestId("msg-assistant").filter({ hasText: "Hi from fake claude" })).toHaveCount(1);
  const again = agentStarts(f.agentLog).at(-1)!;
  expect(arg(again.args, "--resume")).toBe(arg(first.args, "--session-id"));
  expect(again.cwd).toBe(path.join(home, "Music", "Audial for Live", "Sessions", setId));
  expect(fs.existsSync(path.join(home, "Music", "Audial Assist"))).toBe(false);
  // Settings and the set's state now live in Audial Assist's folder; the old folder is left as it was.
  expect(JSON.parse(fs.readFileSync(path.join(appDir(home), "settings.json"), "utf8")).freedom).toBe("ask");
  expect(fs.existsSync(path.join(appDir(home), "agents", setId, "state.json"))).toBe(true);
  expect(fs.existsSync(path.join(appDir(home), "agents", setId, "opencode-serve.pid"))).toBe(false);
  expect(fs.existsSync(path.join(oldAppDir(), "settings.json"))).toBe(true);
  // Live's "open the app" flag names the new app.
  expect(JSON.parse(fs.readFileSync(flag, "utf8"))).toEqual({ mac_bundle_id: "ai.audialmusic.audialassist" });
  // The log carried on, and says what came across.
  const log = fs.readFileSync(path.join(home, "Library", "Logs", "Audial Assist", "main.log"), "utf8");
  expect(log).toContain("carried over from the earlier install: logs, agents, live-session, settings.json");
  expect(log.split("app start:").length - 1).toBe(2); // the earlier run's lines, then this one's
  // The set's instructions are marked as Audial Assist's.
  expect(fs.readFileSync(path.join(again.cwd, "CLAUDE.md"), "utf8")).toMatch(/^<!-- audial-assist:start/);
});

test("a fresh install uses the new names only", async () => {
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: true, onboarded: true, chatStyle: "chat" }));
  await open();
  expect(agentStarts(f.agentLog)[0].cwd).toMatch(new RegExp(`^${path.join(home, "Music", "Audial Assist", "Sessions")}/`));
  expect(fs.existsSync(path.join(home, "Music", "Audial for Live"))).toBe(false);
  expect(fs.existsSync(oldAppDir())).toBe(false);
  expect(fs.existsSync(path.join(home, "Library", "Logs", "Audial for Live"))).toBe(false);
  expect(fs.existsSync(path.join(home, "Library", "Logs", "Audial Assist", "main.log"))).toBe(true);
  expect(JSON.parse(fs.readFileSync(path.join(home, ".audial", "live", "open-app.json"), "utf8"))).toEqual({ mac_bundle_id: "ai.audialmusic.audialassist" });
});

// Both apps at once would both answer Live and run the assistant on the same set, resuming one chat in one folder.
test("while Audial for Live still runs, Audial Assist waits for it to quit, then carries its data over", async () => {
  seedOld();
  const old = net.createServer((c) => c.end()); // the earlier app's hub answers while it runs
  await new Promise<void>((r) => old.listen(path.join(home, "legacy-hub.sock"), r));
  await open({}, false);
  await expect(w.getByRole("heading", { name: "Quit Audial for Live to continue" })).toBeVisible();
  await expect(w.getByText("its icon in the menu bar")).toBeVisible();
  await new Promise((r) => setTimeout(r, 1500));
  expect(agentStarts(f.agentLog)).toEqual([]); // nothing started: no assistant, no carry-over
  expect(fs.existsSync(path.join(appDir(home), "settings.json"))).toBe(false);
  expect(fs.existsSync(path.join(home, "hub.sock"))).toBe(false);
  expect(flag()).toEqual({ mac_bundle_id: "ai.audialmusic.audialforlive" });
  await new Promise<void>((r) => old.close(() => r())); // the user quits it
  await expect.poll(() => agentStarts(f.agentLog).length, { timeout: 10_000 }).toBe(1); // it goes on by itself
  const start = agentStarts(f.agentLog)[0];
  expect(start.args[start.args.indexOf("--resume") + 1]).toBe(CHAT);
  expect(start.cwd).toBe(path.join(home, "Music", "Audial for Live", "Sessions", SET));
  expect(flag()).toEqual({ mac_bundle_id: "ai.audialmusic.audialassist" });
  await expect(w.getByTestId("composer")).toBeVisible();
});

test("a carry-over that fails says so in the window; Try again brings the chats over", async () => {
  seedOld();
  const locked = path.join(oldAppDir(), "agents", SET, "state.json");
  fs.chmodSync(locked, 0o000);
  try {
    await open({}, false);
    await expect(w.getByRole("heading", { name: "Couldn't bring over everything from Audial for Live" })).toBeVisible();
    await expect(w.getByRole("alert")).toContainText(/EACCES|permission denied/i);
    await expect(w.getByRole("alert")).toContainText("Audial for Live's own folders are untouched");
    expect(agentStarts(f.agentLog)).toEqual([]);
  } finally {
    fs.chmodSync(locked, 0o644);
  }
  await w.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
  const start = agentStarts(f.agentLog)[0];
  expect(start.args[start.args.indexOf("--resume") + 1]).toBe(CHAT);
  expect(fs.existsSync(path.join(appDir(home), "carried-over.json"))).toBe(true);
});

test("Continue for now starts without them, and the next start tries the carry-over again", async () => {
  seedOld();
  const locked = path.join(oldAppDir(), "agents", SET, "state.json");
  fs.chmodSync(locked, 0o000);
  try {
    await open({}, false);
    await w.getByRole("button", { name: "Continue for now" }).click();
    await expect.poll(() => agentStarts(f.agentLog).length).toBe(1); // settings came across; this set's chat didn't
    expect(agentStarts(f.agentLog)[0].args).not.toContain("--resume");
    expect(fs.existsSync(path.join(appDir(home), "carried-over.json"))).toBe(false);
  } finally {
    fs.chmodSync(locked, 0o644);
  }
  await app!.close();
  app = null;
  await open({}, false);
  await expect.poll(() => fs.existsSync(path.join(appDir(home), "carried-over.json"))).toBe(true);
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(2);
});

// A development run (`npm run dev`) uses the real home: it mustn't use up the carry-over or point Live at an app that
// isn't installed.
test("a development run leaves the earlier install's data and Live's open-app flag alone", async () => {
  seedOld();
  await open({ AUDIAL_MIGRATE: "" }, false);
  await w.getByRole("button", { name: "Get started" }).click(); // nothing came across: a first run
  await w.getByRole("button", { name: /^Claude\b/ }).click();
  await w.getByRole("button", { name: "Continue" }).click();
  await expect(w.getByRole("heading", { name: "Connect Ableton Live" })).toBeVisible();
  await expect(w.getByLabel("Open Audial Assist when Live starts")).toBeChecked();
  await new Promise((r) => setTimeout(r, 500));
  expect(flag()).toEqual({ mac_bundle_id: "ai.audialmusic.audialforlive" });
  expect(fs.existsSync(path.join(appDir(home), "carried-over.json"))).toBe(false);
  expect(fs.existsSync(path.join(appDir(home), "agents"))).toBe(false);
});
