import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { doctor, findLive, findLiveWindows, installSurface } from "../../src/main/live/surface";
import { script, SYS_PATH, tmpdir } from "./helpers";

afterEach(() => { delete process.env.AUDIAL_UV; });

function fakeApp(apps: string, name: string, version: string) {
  const c = path.join(apps, `${name}.app`, "Contents");
  fs.mkdirSync(c, { recursive: true });
  fs.writeFileSync(path.join(c, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
}

// macOS: .app bundles in /Applications (Windows: findLiveWindows, below).
test.skipIf(process.platform === "win32")("findLive lists Ableton Live apps with versions, newest first", async () => {
  const apps = tmpdir();
  fakeApp(apps, "Ableton Live 11 Suite", "11.3.43");
  fakeApp(apps, "Ableton Live 12 Suite", "12.4.16 (2026-10-30_e33287a1c7)");
  fakeApp(apps, "Other App", "1.0");
  expect(await findLive(apps)).toEqual([
    { app: path.join(apps, "Ableton Live 12 Suite.app"), name: "Ableton Live 12 Suite", version: "12.4.16" },
    { app: path.join(apps, "Ableton Live 11 Suite.app"), name: "Ableton Live 11 Suite", version: "11.3.43" },
  ]);
});

test("Windows: Live's .exe under ProgramData or Program Files\\Ableton, with the version its file states, newest first", async () => {
  const data = tmpdir("afl-pd ");
  const prog = tmpdir("afl-pf ");
  const exe = (root: string, folder: string, name: string) => {
    const d = path.join(root, "Ableton", folder, "Program");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${name}.exe`), "");
    return path.join(d, `${name}.exe`);
  };
  const suite = exe(data, "Live 12 Suite", "Ableton Live 12 Suite");
  const intro = exe(prog, "Live 11 Intro", "Ableton Live 11 Intro");
  fs.mkdirSync(path.join(data, "Ableton", "Live 12 Suite", "Resources"), { recursive: true });
  fs.mkdirSync(path.join(data, "Ableton", "Not Live"), { recursive: true });
  const versions: Record<string, string> = { [suite]: "12.4.16.0" };
  expect(await findLiveWindows([data, prog, path.join(data, "missing")], async (f) => versions[f] ?? null)).toEqual([
    { app: suite, name: "Ableton Live 12 Suite", version: "12.4.16" },
    { app: intro, name: "Ableton Live 11 Intro", version: "11" }, // no file version: the folder's major version
  ]);
});

test("doctor parses audial-live doctor --json, even when it exits 1", async () => {
  const out = '{"prefs":null,"user_library":"/u","script":null,"package":"0.1.0","live":null,"error":"Live is not running"}';
  process.env.AUDIAL_UV = script(tmpdir(), "uv", `echo "noise on stderr" >&2; echo '${out}'; exit 1`);
  expect(await doctor({ PATH: SYS_PATH })).toEqual(JSON.parse(out));
});

test("installSurface reports success and output", async () => {
  const dir = tmpdir();
  process.env.AUDIAL_UV = script(dir, "uv", `echo "$@" > "${dir}/args"; echo "Installed 0.1.0 to /x"`);
  expect(await installSurface({ PATH: SYS_PATH })).toEqual({ ok: true, output: "Installed 0.1.0 to /x" });
  // The same environment as the Live tools server (same date pin), so one cache check covers both.
  expect(fs.readFileSync(path.join(dir, "args"), "utf8")).toMatch(/^tool run --python 3\.12 --exclude-newer \S+ --from .*audial_live-.*\.whl audial-live install/);
  await installSurface({ PATH: SYS_PATH }, true);
  expect(fs.readFileSync(path.join(dir, "args"), "utf8")).toMatch(/^tool run --offline --python 3\.12 --exclude-newer \S+ --from .*audial_live-.*\.whl audial-live install/);
  process.env.AUDIAL_UV = script(dir, "uv2", `echo "no user library" >&2; exit 2`);
  expect(await installSurface({ PATH: SYS_PATH })).toEqual({ ok: false, output: "no user library" });
});
