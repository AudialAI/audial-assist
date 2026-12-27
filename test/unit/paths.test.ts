import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { hubAddress, layout, legacyLayout } from "../../src/main/paths";
import { tmpdir } from "./helpers";

const W = path.win32;

test("macOS: Application Support, Logs, the Music folder and the hub socket in the per-user temp folder", () => {
  const home = "/Users/ana";
  const p = layout({ home, platform: "darwin", env: {}, tmp: "/var/folders/xy/abc/T", root: "/Users/ana/Music/Audial Assist" });
  expect(p.appData).toBe("/Users/ana/Library/Application Support/Audial Assist");
  expect(p.logs).toBe("/Users/ana/Library/Logs/Audial Assist");
  expect(p.sessions).toBe("/Users/ana/Music/Audial Assist/Sessions");
  expect(p.hubSocket).toBe("/var/folders/xy/abc/T/audial-assist.sock");
  expect(p.audialCredentials).toBe("/Users/ana/.audial/credentials.json");
  expect(p.audialHome).toBe("/Users/ana/.audial");
});

test("Windows: %APPDATA% for the app's folder and logs, a named pipe for the hub", () => {
  const home = "C:\\Users\\Ana";
  const env = { APPDATA: "C:\\Users\\Ana\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\Ana\\AppData\\Local" };
  const p = layout({ home, platform: "win32", env, tmp: "C:\\Users\\Ana\\AppData\\Local\\Temp", root: W.join(home, "Music", "Audial Assist") });
  expect(p.appData).toBe("C:\\Users\\Ana\\AppData\\Roaming\\Audial Assist");
  expect(p.settingsFile).toBe("C:\\Users\\Ana\\AppData\\Roaming\\Audial Assist\\settings.json");
  expect(p.logs).toBe("C:\\Users\\Ana\\AppData\\Roaming\\Audial Assist\\logs");
  expect(p.sessions).toBe("C:\\Users\\Ana\\Music\\Audial Assist\\Sessions");
  expect(p.liveSession).toBe("C:\\Users\\Ana\\.audial\\live\\session.json");
  expect(p.audialHome).toBe("C:\\Users\\Ana\\.audial");
  expect(p.hubSocket).toMatch(/^\\\\\.\\pipe\\audial-assist-[0-9a-f]{16}$/);
});

test("a test home keeps everything under it, the Windows app folder included", () => {
  const p = layout({ home: "C:\\t\\h", platform: "win32", env: { APPDATA: "C:\\Users\\Real\\AppData\\Roaming" }, tmp: "C:\\t", root: "C:\\t\\h\\Music\\Audial Assist", testHome: "C:\\t\\h" });
  expect(p.appData).toBe("C:\\t\\h\\AppData\\Roaming\\Audial Assist");
  expect(p.hubSocket).toBe(hubAddress({ platform: "win32", tmp: "C:\\t", testHome: "C:\\t\\h" }));
  expect(p.hubSocket).toMatch(/^\\\\\.\\pipe\\audial-assist-test-[0-9a-f]{16}$/);
  const m = layout({ home: "/t/h", platform: "darwin", env: {}, tmp: "/t", root: "/t/h/Music/Audial Assist", testHome: "/t/h" });
  expect(m.hubSocket).toBe("/t/h/hub.sock");
});

test("the hub's pipe name is the same all through one run, and another run gets another", () => {
  const a = hubAddress({ platform: "win32", tmp: "C:\\t" });
  expect(hubAddress({ platform: "win32", tmp: "C:\\t" })).toBe(a);
  expect(hubAddress({ platform: "win32", tmp: "C:\\t", nonce: "0123456789abcdef" })).toBe("\\\\.\\pipe\\audial-assist-0123456789abcdef");
});

test("macOS: a socket path over the 103-byte limit moves to /tmp, named for the user", () => {
  const long = "/var/folders/" + "x".repeat(100);
  const s = hubAddress({ platform: "darwin", tmp: long, uid: 501 });
  expect(s).toBe("/tmp/audial-assist-501.sock");
  const testHome = "/private/var/folders/" + "y".repeat(100);
  const t = hubAddress({ platform: "darwin", tmp: "/t", testHome });
  expect(Buffer.byteLength(t)).toBeLessThanOrEqual(103);
  expect(t).toMatch(/^\/tmp\/audial-assist-test-[0-9a-f]{16}\.sock$/);
  // Short enough: where it always was.
  expect(hubAddress({ platform: "darwin", tmp: "/var/folders/ab/cd/T/", uid: 501 })).toBe("/var/folders/ab/cd/T/audial-assist.sock");
});

test("Windows has no earlier install to wait for or carry over (Audial for Live never shipped there)", () => {
  expect(legacyLayout({ home: "C:\\Users\\Ana", platform: "win32", tmp: "C:\\t" })).toBeNull();
  expect(legacyLayout({ home: "/Users/ana", platform: "darwin", tmp: "/var/T" })).toEqual({
    appData: "/Users/ana/Library/Application Support/Audial for Live", logs: "/Users/ana/Library/Logs/Audial for Live",
    hubSocket: "/var/T/audial-for-live.sock" });
});

test("Live's User Library: from Live's own Library.cfg (the newest Live 12+), else the platform's default", () => {
  const home = tmpdir("afl-ulib ");
  const prefs = path.join(home, "Library", "Preferences", "Ableton");
  fs.mkdirSync(path.join(prefs, "Live 12.4.7"), { recursive: true });
  fs.mkdirSync(path.join(prefs, "Live 12.4.16"), { recursive: true });
  fs.writeFileSync(path.join(prefs, "Live 12.4.7", "Library.cfg"), `<UserLibrary><Location><ProjectLocation Value="/old" /><ProjectName Value="User Library" /></Location></UserLibrary>`);
  fs.writeFileSync(path.join(prefs, "Live 12.4.16", "Library.cfg"), `<Ableton><ContentLibrary><UserLibrary><LibraryProject><ProjectLocation Value="/Volumes/Big/Live" /><ProjectName Value="My Library" /></LibraryProject></UserLibrary></ContentLibrary></Ableton>`);
  const p = layout({ home, platform: "darwin", env: {}, tmp: "/t", root: path.join(home, "Music", "Audial Assist") });
  expect(p.presetsDir).toBe("/Volumes/Big/Live/My Library/Presets");
  const fresh = layout({ home: "/Users/nobody-here", platform: "darwin", env: {}, tmp: "/t", root: "/r" });
  expect(fresh.presetsDir).toBe("/Users/nobody-here/Music/Ableton/User Library/Presets");
  const win = layout({ home: "C:\\Users\\Ana", platform: "win32", env: { APPDATA: "C:\\nowhere" }, tmp: "C:\\t", root: "C:\\r" });
  expect(win.presetsDir).toBe("C:\\Users\\Ana\\Documents\\Ableton\\User Library\\Presets");
});
