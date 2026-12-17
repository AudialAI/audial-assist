import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { legacyPaths, paths, recordSessionsRoot } from "../../src/main/paths";
import { loadSettings, normaliseSettings, saveSettings } from "../../src/main/settings";
import { tmpdir, WIN } from "./helpers";

let home: string;
beforeEach(() => { home = tmpdir(); process.env.AUDIAL_TEST_HOME = home; });
afterEach(() => { delete process.env.AUDIAL_TEST_HOME; });

test("paths live under the test home", () => {
  const p = paths();
  expect(p.root).toBe(path.join(home, "Music", "Audial Assist"));
  expect(p.sessions).toBe(path.join(home, "Music", "Audial Assist", "Sessions"));
  const appData = WIN ? path.join(home, "AppData", "Roaming", "Audial Assist") : path.join(home, "Library", "Application Support", "Audial Assist");
  expect(p.appData).toBe(appData);
  expect(p.settingsFile).toBe(path.join(appData, "settings.json"));
  expect(p.agentConfig).toBe(path.join(appData, "agents"));
  expect(p.logs).toBe(WIN ? path.join(appData, "logs") : path.join(home, "Library", "Logs", "Audial Assist"));
  expect(p.audialCredentials).toBe(path.join(home, ".audial", "credentials.json"));
  expect(p.liveSession).toBe(path.join(home, ".audial", "live", "session.json"));
  expect(p.openAppFlag).toBe(path.join(home, ".audial", "live", "open-app.json"));
  expect(p.presetsDir).toBe(path.join(home, WIN ? "Documents" : "Music", "Ableton", "User Library", "Presets"));
});

// Windows: a named pipe (paths.test.ts).
test.skipIf(WIN)("hub socket path under 100 bytes", () => {
  expect(Buffer.byteLength(paths().hubSocket)).toBeLessThan(100);
  delete process.env.AUDIAL_TEST_HOME;
  expect(Buffer.byteLength(paths().hubSocket)).toBeLessThan(100);
  expect(paths().hubSocket).toBe(path.join(require("node:os").tmpdir(), "audial-assist.sock"));
});

// Claude Code keys its saved chats by the folder it runs in (~/.claude/projects/<that path>), and the app never writes
// there: a set's folder can't move without its chat no longer resuming. So an earlier install keeps its folder.
test("the sets' folder: an earlier install's (Audial for Live) when only that one exists, otherwise Audial Assist", () => {
  const music = path.join(home, "Music");
  expect(paths().root).toBe(path.join(music, "Audial Assist")); // a fresh install
  fs.mkdirSync(path.join(music, "Audial for Live", "Sessions"), { recursive: true });
  expect(paths().root).toBe(path.join(music, "Audial for Live"));
  expect(paths().sessions).toBe(path.join(music, "Audial for Live", "Sessions"));
  fs.mkdirSync(path.join(music, "Audial Assist"), { recursive: true });
  expect(paths().root).toBe(path.join(music, "Audial Assist"));
});

test.skipIf(WIN)("the earlier install's folders, for carrying its data across, and its hub socket (it answers while it runs)", () => {
  expect(legacyPaths()).toEqual({
    appData: path.join(home, "Library", "Application Support", "Audial for Live"),
    logs: path.join(home, "Library", "Logs", "Audial for Live"),
    hubSocket: path.join(home, "legacy-hub.sock"),
  });
  delete process.env.AUDIAL_TEST_HOME;
  expect(legacyPaths()!.hubSocket).toBe(path.join(require("node:os").tmpdir(), "audial-for-live.sock"));
});

// Decided by which folders exist on every call, a folder named "Audial Assist" appearing later would move every
// existing set (and stop its chat resuming). The choice is recorded once and read back.
test("once recorded, the sets' folder never moves", () => {
  const music = path.join(home, "Music");
  fs.mkdirSync(path.join(music, "Audial for Live", "Sessions"), { recursive: true });
  expect(recordSessionsRoot()).toBe(path.join(music, "Audial for Live"));
  fs.mkdirSync(path.join(music, "Audial Assist"), { recursive: true }); // made later, by anyone
  expect(paths().root).toBe(path.join(music, "Audial for Live"));
  expect(recordSessionsRoot()).toBe(path.join(music, "Audial for Live")); // recorded once, never changed
  expect(JSON.parse(fs.readFileSync(path.join(paths().appData, "sessions-root.json"), "utf8"))).toEqual({ root: path.join(music, "Audial for Live") });
});

test("a fresh install records Audial Assist's folder", () => {
  expect(recordSessionsRoot()).toBe(path.join(home, "Music", "Audial Assist"));
  fs.mkdirSync(path.join(home, "Music", "Audial for Live", "Sessions"), { recursive: true });
  expect(paths().root).toBe(path.join(home, "Music", "Audial Assist"));
});

test("a broken record falls back to the rule; AUDIAL_ROOT still wins over a record", () => {
  fs.mkdirSync(path.join(home, "Library", "Application Support", "Audial Assist"), { recursive: true });
  fs.writeFileSync(path.join(home, "Library", "Application Support", "Audial Assist", "sessions-root.json"), "{nope");
  expect(paths().root).toBe(path.join(home, "Music", "Audial Assist"));
  recordSessionsRoot();
  process.env.AUDIAL_ROOT = "/tmp/afl-root";
  try { expect(paths().root).toBe("/tmp/afl-root"); } finally { delete process.env.AUDIAL_ROOT; }
});

test("settings defaults and round-trip", () => {
  expect(loadSettings()).toEqual({ agent: null, freedom: "free", openWithLive: true, onboarded: false, chatStyle: "chat", speed: "fast", appearance: "system" });
  saveSettings({ agent: "codex", freedom: "ask", openWithLive: false, onboarded: true, chatStyle: "terminal", speed: "thorough", appearance: "system" });
  expect(loadSettings()).toEqual({ agent: "codex", freedom: "ask", openWithLive: false, onboarded: true, chatStyle: "terminal", speed: "thorough", appearance: "system" });
});

test("settings from before the speed choice, or with an unknown speed, get Fast", () => {
  fs.mkdirSync(path.dirname(paths().settingsFile), { recursive: true });
  fs.writeFileSync(paths().settingsFile, JSON.stringify({ agent: "claude", freedom: "free", openWithLive: true, onboarded: true, chatStyle: "chat" }));
  expect(loadSettings().speed).toBe("fast");
  fs.writeFileSync(paths().settingsFile, JSON.stringify({ speed: "--yolo" }));
  expect(loadSettings().speed).toBe("fast");
});

test("a broken settings file falls back to defaults", () => {
  fs.mkdirSync(path.dirname(paths().settingsFile), { recursive: true });
  fs.writeFileSync(paths().settingsFile, "{nope");
  expect(loadSettings().freedom).toBe("free");
});

test("AUDIAL_ROOT moves only the sessions root (for the real-agent journey test)", () => {
  delete process.env.AUDIAL_TEST_HOME;
  process.env.AUDIAL_ROOT = "/tmp/afl-root";
  try {
    expect(paths().root).toBe("/tmp/afl-root");
    expect(paths().sessions).toBe(path.join("/tmp/afl-root", "Sessions"));
    expect(paths().liveSession).toBe(path.join(require("node:os").homedir(), ".audial", "live", "session.json"));
  } finally {
    delete process.env.AUDIAL_ROOT;
  }
});

test("the Audial tip settings keep only well-formed values", () => {
  expect(normaliseSettings({ audialTips: false, audialTipsShown: { stem_split: 5 } })).toMatchObject({ audialTips: false, audialTipsShown: { stem_split: 5 } });
  const bad = normaliseSettings({ audialTips: "no", audialTipsShown: { stem_split: "yesterday" } });
  expect(bad.audialTips).toBeUndefined();
  expect(bad.audialTipsShown).toBeUndefined();
  expect(normaliseSettings({ audialTipsShown: [1] }).audialTipsShown).toBeUndefined();
});
