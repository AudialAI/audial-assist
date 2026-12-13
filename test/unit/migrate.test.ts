// Carrying an earlier install's data (named Audial for Live) across to Audial Assist on its first start, and pointing
// Live's "open the app" flag at the new app id.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { BUNDLE_ID, LEGACY } from "../../src/shared/brand";
import { carryOver, carryOverAllowed, CARRY_MARKER, legacyAppRunning } from "../../src/main/migrate";
import { refreshOpenAppFlag, writeOpenAppFlag } from "../../src/main/openapp";
import { legacyPaths, paths } from "../../src/main/paths";
import { loadSettings } from "../../src/main/settings";
import { tmpdir, WIN } from "./helpers";

/** The macOS flag (Live opens the app by its bundle id), whatever this machine is. */
const MAC = { platform: "darwin" as const, exe: "" };

let home: string;
beforeEach(() => { home = tmpdir(); process.env.AUDIAL_TEST_HOME = home; });
afterEach(() => { delete process.env.AUDIAL_TEST_HOME; });

const put = (file: string, body: string, mode?: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, mode === undefined ? undefined : { mode });
};
const OLD_SETTINGS = { agent: "claude", freedom: "ask", openWithLive: true, onboarded: true, chatStyle: "chat", speed: "thorough" };
const STATE = { setId: "abc123", name: "Sunrise", chats: { claude: "11111111-aaaa-4bbb-8ccc-000000000001" }, lastAgent: "claude" };

/** An earlier install's Application Support folder and log, as Audial for Live left them (Electron's own data too). */
function seedOld(): { old: string } {
  const old = legacyPaths()!.appData;
  put(path.join(old, "settings.json"), JSON.stringify(OLD_SETTINGS));
  put(path.join(old, "agents", "abc123", "state.json"), JSON.stringify(STATE));
  put(path.join(old, "agents", "abc123", "chat-claude.json"), '{"items":[{"kind":"user","text":"hello"}]}', 0o600);
  put(path.join(old, "agents", "abc123", "claude-settings.json"), "{}");
  put(path.join(old, "agents", "abc123", "opencode-serve.pid"), "4242"); // the old app's own server, maybe still running
  put(path.join(old, "agents", "abc123", "state.json.tmp"), "{half");
  put(path.join(old, "live-session"), "deadbeef\n", 0o600);
  put(path.join(old, "Local Storage", "leveldb", "000003.log"), "chromium");
  put(path.join(old, "GPUCache", "data_0"), "chromium");
  put(path.join(legacyPaths()!.logs, "main.log"), "2026-11-26T10:00:00.000Z +0.1s app start: version 0.1.0\n");
  return { old };
}

test.skipIf(WIN)("an earlier install's settings, sets' chats, Live session and log come across; its folder stays as it was", () => {
  const { old } = seedOld();
  const before = fs.readFileSync(path.join(old, "settings.json"), "utf8");
  const r = carryOver();
  expect(r?.copied.sort()).toEqual(["agents", "live-session", "logs", "settings.json"]);
  const p = paths();
  expect(loadSettings()).toEqual({ ...OLD_SETTINGS, appearance: "system" });
  expect(JSON.parse(fs.readFileSync(path.join(p.agentConfig, "abc123", "state.json"), "utf8"))).toEqual(STATE);
  const chat = path.join(p.agentConfig, "abc123", "chat-claude.json");
  expect(fs.readFileSync(chat, "utf8")).toContain("hello");
  expect(fs.statSync(chat).mode & 0o777).toBe(0o600); // the transcript stays private
  expect(fs.readFileSync(path.join(p.appData, "live-session"), "utf8")).toBe("deadbeef\n");
  expect(fs.statSync(path.join(p.appData, "live-session")).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(path.join(p.logs, "main.log"), "utf8")).toContain("app start: version 0.1.0");
  // Not carried: the old app's OpenCode server pid (a sweep would stop a server the old app still runs), half-written
  // files, and Electron's own caches.
  expect(fs.existsSync(path.join(p.agentConfig, "abc123", "opencode-serve.pid"))).toBe(false);
  expect(fs.existsSync(path.join(p.agentConfig, "abc123", "state.json.tmp"))).toBe(false);
  expect(fs.existsSync(path.join(p.appData, "Local Storage"))).toBe(false);
  expect(fs.existsSync(path.join(p.appData, "GPUCache"))).toBe(false);
  // A copy, not a move: the old app (or a return to it) finds everything where it was.
  expect(fs.readFileSync(path.join(old, "settings.json"), "utf8")).toBe(before);
  expect(fs.existsSync(path.join(old, "agents", "abc123", "opencode-serve.pid"))).toBe(true);
  const marker = JSON.parse(fs.readFileSync(path.join(p.appData, CARRY_MARKER), "utf8"));
  expect(marker.from).toBe(old);
  expect(marker.copied.sort()).toEqual(["agents", "live-session", "logs", "settings.json"]);
  expect(r?.recorded).toBe(true);
});

test.skipIf(WIN)("it runs once: a second start carries nothing again, even after the settings are reset", () => {
  seedOld();
  expect(carryOver()).not.toBeNull();
  fs.unlinkSync(paths().settingsFile); // the user starts over
  expect(carryOver()).toBeNull();
  expect(fs.existsSync(paths().settingsFile)).toBe(false);
});

test.skipIf(WIN)("Audial Assist's own files always win: its settings stay, and the sets' chats still come across", () => {
  seedOld();
  put(paths().settingsFile, JSON.stringify({ agent: "codex" }));
  const mine = { setId: "abc123", name: "Mine", chats: {} };
  put(path.join(paths().agentConfig, "abc123", "state.json"), JSON.stringify(mine));
  put(path.join(legacyPaths()!.appData, "agents", "def456", "state.json"), JSON.stringify({ ...STATE, setId: "def456" }));
  const r = carryOver();
  expect(r?.error).toBeUndefined();
  expect(loadSettings().agent).toBe("codex");
  expect(JSON.parse(fs.readFileSync(path.join(paths().agentConfig, "abc123", "state.json"), "utf8"))).toEqual(mine);
  expect(fs.existsSync(path.join(paths().agentConfig, "abc123", "chat-claude.json"))).toBe(true);
  expect(JSON.parse(fs.readFileSync(path.join(paths().agentConfig, "def456", "state.json"), "utf8")).setId).toBe("def456");
  expect(r?.copied).not.toContain("settings.json");
});

// A failed carry-over mustn't lose the chats for good: the first run after it writes settings.json, and only the
// marker says the carry-over is done.
test.skipIf(WIN)("a carry-over that fails part-way is tried again on the next start, even after the first run wrote settings", () => {
  seedOld();
  const locked = path.join(legacyPaths()!.appData, "agents", "abc123", "chat-claude.json");
  fs.chmodSync(locked, 0o000);
  try {
    const r = carryOver();
    expect(r?.error).toMatch(/EACCES|permission/i);
    expect(fs.existsSync(path.join(paths().appData, CARRY_MARKER))).toBe(false);
    put(paths().settingsFile, JSON.stringify({ agent: "codex", onboarded: true })); // the first run, after "Continue for now"
  } finally {
    fs.chmodSync(locked, 0o600);
  }
  const again = carryOver();
  expect(again?.error).toBeUndefined();
  expect(fs.readFileSync(path.join(paths().agentConfig, "abc123", "chat-claude.json"), "utf8")).toContain("hello");
  expect(loadSettings().agent).toBe("codex"); // not replaced
  expect(fs.existsSync(path.join(paths().appData, CARRY_MARKER))).toBe(true);
  expect(carryOver()).toBeNull();
});

test.skipIf(WIN)("OpenCode's node_modules aren't carried (OpenCode installs them again); other links stay exactly as they were", () => {
  const set = path.join(legacyPaths()!.appData, "agents", "abc123");
  seedOld();
  put(path.join(set, "opencode-chat", "node_modules", "yaml", "index.js"), "x");
  fs.mkdirSync(path.join(set, "opencode-chat", "node_modules", ".bin"), { recursive: true });
  fs.symlinkSync("../yaml/index.js", path.join(set, "opencode-chat", "node_modules", ".bin", "yaml"));
  put(path.join(set, "opencode-chat", "opencode.json"), "{}");
  fs.symlinkSync("opencode.json", path.join(set, "opencode-chat", "current.json"));
  carryOver();
  const to = path.join(paths().agentConfig, "abc123", "opencode-chat");
  expect(fs.existsSync(path.join(to, "opencode.json"))).toBe(true);
  expect(fs.existsSync(path.join(to, "node_modules"))).toBe(false);
  expect(fs.readlinkSync(path.join(to, "current.json"))).toBe("opencode.json"); // still relative, inside the new folder
});

test.skipIf(WIN)("a marker that can't be written is reported as that, with the data in place; the next start writes it", () => {
  seedOld();
  fs.mkdirSync(path.join(paths().appData, CARRY_MARKER), { recursive: true }); // writing the file will fail
  const r = carryOver();
  expect(r?.error).toBeUndefined();
  expect(r?.recorded).toBe(false);
  expect(loadSettings()).toEqual({ ...OLD_SETTINGS, appearance: "system" });
  fs.rmdirSync(path.join(paths().appData, CARRY_MARKER));
  const again = carryOver();
  expect(again).toEqual({ copied: [], recorded: true });
});

test.skipIf(WIN)("a carry-over a crash cut short leaves no half-copied file: the next start finishes it", () => {
  seedOld();
  const half = path.join(paths().agentConfig, "abc123", "state.json.carry-tmp");
  put(half, "{half"); // what the crash left
  const r = carryOver();
  expect(r?.error).toBeUndefined();
  expect(JSON.parse(fs.readFileSync(path.join(paths().agentConfig, "abc123", "state.json"), "utf8"))).toEqual(STATE);
  expect(fs.existsSync(half)).toBe(false);
});

test("a development run (not the packaged app) carries nothing over unless AUDIAL_MIGRATE=1", () => {
  expect(carryOverAllowed(true, {})).toBe(true);
  expect(carryOverAllowed(false, {})).toBe(false);
  expect(carryOverAllowed(false, { AUDIAL_MIGRATE: "1" })).toBe(true);
  expect(carryOverAllowed(false, { AUDIAL_MIGRATE: "" })).toBe(false);
});

test.skipIf(WIN)("the earlier app counts as running while its hub socket answers", async () => {
  const sock = legacyPaths()!.hubSocket;
  expect(await legacyAppRunning(sock)).toBe(false); // no socket
  const server = net.createServer((c) => c.end());
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    expect(await legacyAppRunning(sock)).toBe(true);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  fs.writeFileSync(sock, ""); // a file left by a crash, nobody listening
  expect(await legacyAppRunning(sock)).toBe(false);
});

test.skipIf(WIN)("a fresh install has nothing to carry and writes nothing", () => {
  expect(carryOver()).toBeNull();
  expect(fs.existsSync(paths().appData)).toBe(false);
  expect(fs.existsSync(paths().logs)).toBe(false);
});

test.skipIf(WIN)("an existing log in the new folder isn't replaced by the old one", () => {
  seedOld();
  put(path.join(paths().logs, "main.log"), "new log\n");
  carryOver();
  expect(fs.readFileSync(path.join(paths().logs, "main.log"), "utf8")).toBe("new log\n");
});

const flag = () => paths().openAppFlag;
const readFlag = () => JSON.parse(fs.readFileSync(flag(), "utf8"));

test("Live's open-the-app flag names Audial Assist's id", () => {
  writeOpenAppFlag(flag(), true, MAC);
  expect(readFlag()).toEqual({ mac_bundle_id: BUNDLE_ID });
  writeOpenAppFlag(flag(), false, MAC);
  expect(fs.existsSync(flag())).toBe(false);
  writeOpenAppFlag(flag(), false, MAC); // off already
});

test("at start, a flag the earlier install wrote is pointed at Audial Assist, so Live opens the new app", () => {
  put(flag(), JSON.stringify({ mac_bundle_id: LEGACY.bundleId }));
  expect(refreshOpenAppFlag(flag(), { onboarded: true, openWithLive: true }, MAC)).toBe(true);
  expect(readFlag()).toEqual({ mac_bundle_id: BUNDLE_ID });
  expect(refreshOpenAppFlag(flag(), { onboarded: true, openWithLive: true }, MAC)).toBe(false); // already right
});

test("at start, the flag is left alone when Open with Live is off or the first run isn't done", () => {
  expect(refreshOpenAppFlag(flag(), { onboarded: false, openWithLive: true }, MAC)).toBe(false);
  expect(fs.existsSync(flag())).toBe(false);
  expect(refreshOpenAppFlag(flag(), { onboarded: true, openWithLive: false }, MAC)).toBe(false);
  expect(fs.existsSync(flag())).toBe(false);
  // Turned on but the flag went missing: written again, as the setting says.
  expect(refreshOpenAppFlag(flag(), { onboarded: true, openWithLive: true }, MAC)).toBe(true);
  expect(readFlag()).toEqual({ mac_bundle_id: BUNDLE_ID });
});

test("Windows: the flag names the app's .exe (the control surface starts it with win_exe), and follows it if it moves", () => {
  const win = { platform: "win32" as const, exe: "C:\\Users\\Ana\\AppData\\Local\\Programs\\Audial Assist\\Audial Assist.exe" };
  writeOpenAppFlag(flag(), true, win);
  expect(readFlag()).toEqual({ win_exe: win.exe });
  expect(refreshOpenAppFlag(flag(), { onboarded: true, openWithLive: true }, win)).toBe(false); // already right
  const moved = { ...win, exe: "D:\\Apps\\Audial Assist\\Audial Assist.exe" };
  expect(refreshOpenAppFlag(flag(), { onboarded: true, openWithLive: true }, moved)).toBe(true);
  expect(readFlag()).toEqual({ win_exe: moved.exe });
});

test.runIf(WIN)("Windows: nothing to carry over (Audial for Live never shipped there)", () => {
  expect(legacyPaths()).toBeNull();
  expect(carryOver()).toBeNull();
});
