import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { AUDIAL_MCP_VERSION, OfflineTools, PY_DEPS_AS_OF, loadManifest, mcpServers, protectedPaths, toolsCached, uvSettings, wheelPath } from "../../src/main/mcp/servers";
import { approvalFor } from "../../src/main/agents/permissions";
import { installDir, layout, paths, resourcesDir, undoDir } from "../../src/main/paths";
import { script, SYS_PATH, tmpdir, WIN } from "./helpers";

afterEach(() => { delete process.env.AUDIAL_UV; });

test("mcpServers runs the bundled wheel and pins audial-mcp", () => {
  process.env.AUDIAL_UV = "/opt/uv";
  const s = mcpServers("/tmp/h.sock", "0.1.0");
  expect(s.live).toEqual({
    command: "/opt/uv",
    args: ["tool", "run", "--python", "3.12", "--exclude-newer", PY_DEPS_AS_OF, "--from", wheelPath(), "audial-live", "serve"],
    env: { AUDIAL_APP_SOCKET: "/tmp/h.sock" },
  });
  expect(s.audial).toEqual({
    command: "/opt/uv",
    args: ["tool", "run", "--python", "3.12", "--exclude-newer", PY_DEPS_AS_OF, `audial-mcp==${AUDIAL_MCP_VERSION}`],
    env: { AUDIAL_CLIENT: "audial-assist/0.1.0" },
  });
  expect(AUDIAL_MCP_VERSION).toBe("0.17.3");
  // Every dependency resolves as it was on this date, so a package published later can't change what users run.
  // A UTC time to the minute: a release can move it to just after the audial-mcp it pins went up on PyPI.
  expect(PY_DEPS_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/);
  expect(Date.parse(PY_DEPS_AS_OF)).toBeLessThanOrEqual(Date.now());
  expect(fs.existsSync(wheelPath())).toBe(true);
  expect(path.dirname(wheelPath())).toBe(path.join(resourcesDir(), "python"));
});

test("the Live tool server keeps its undo history in the set's folder", () => {
  process.env.AUDIAL_UV = "/opt/uv";
  const s = mcpServers("/tmp/h.sock", "0.1.0", { live: false, audial: false }, { UV_CACHE_DIR: "/c" }, "/app/agents/abc123/undo");
  expect(s.live.env).toEqual({ AUDIAL_APP_SOCKET: "/tmp/h.sock", AUDIAL_UNDO_DIR: "/app/agents/abc123/undo",
    AUDIAL_PROTECT: expect.any(String), UV_CACHE_DIR: "/c" });
  expect(s.audial.env).not.toHaveProperty("AUDIAL_UNDO_DIR");
});

test("the Live tool server is told the set's work folder, where an unsaved set's imported samples go", () => {
  process.env.AUDIAL_UV = "/opt/uv";
  const work = "/Users/ana/Music/Audial Assist/Sessions/Untitled";
  const s = mcpServers("/tmp/h.sock", "0.1.0", { live: false, audial: false }, {}, "/app/agents/abc123/undo", "/res", work);
  expect(s.live.env.AUDIAL_WORK_DIR).toBe(work);
  expect(s.audial.env).not.toHaveProperty("AUDIAL_WORK_DIR");
  expect(mcpServers("/tmp/h.sock", "0.1.0").live.env).not.toHaveProperty("AUDIAL_WORK_DIR"); // none given: none said
});

test("the files tool is told Assist's own folders, which it won't touch: the app's data and ~/.audial", () => {
  process.env.AUDIAL_UV = "/opt/uv";
  const s = mcpServers("/tmp/h.sock", "0.1.0", { live: false, audial: false }, {}, undoDir("abc123"));
  const protect = JSON.parse(s.live.env.AUDIAL_PROTECT) as string[];
  const p = paths();
  // The undo history, the Codex home (its rules and config.toml) and the agents' configs are all in the app's data.
  for (const own of [undoDir("abc123"), p.codexHome, path.join(p.agentConfig, "abc123"), p.settingsFile]) {
    expect(protect.some((d) => own.startsWith(d + path.sep))).toBe(true);
  }
  // ~/.audial: the Audial sign-in and Live's session token; the logs, outside the app's data on macOS.
  for (const own of [p.audialCredentials, p.liveSession, path.join(p.logs, "main.log")]) {
    expect(protect.some((d) => own.startsWith(d + path.sep))).toBe(true);
  }
  // The app's own code: a save over the gate or the hook would turn the edit fence off.
  for (const f of ["hooks/audial-gate", "hooks/audial_hook.py", "opencode-plugin.js", "tools.json"]) {
    expect(protect.some((d) => path.join(resourcesDir(), f).startsWith(d + path.sep))).toBe(true);
  }
  expect(protect).toEqual(protectedPaths({ paths: p, platform: process.platform, env: { ...process.env }, resources: resourcesDir(), install: null }));
  expect(protect.every((d) => path.isAbsolute(d))).toBe(true);
  expect(s.audial.env).not.toHaveProperty("AUDIAL_PROTECT");
});

test("macOS: the files tool won't touch the app, uv's folders, the assistants' settings or what runs at login", () => {
  const p = layout({ home: "/Users/ana", platform: "darwin", env: {}, tmp: "/t", root: "/Users/ana/Music/Audial Assist" });
  const res = "/Applications/Audial Assist.app/Contents/Resources";
  expect(protectedPaths({ paths: p, platform: "darwin", env: {}, resources: res, install: "/Applications/Audial Assist.app" })).toEqual([
    "/Users/ana/Library/Application Support/Audial Assist", "/Users/ana/Library/Logs/Audial Assist", "/Users/ana/.audial",
    res, "/Applications/Audial Assist.app",
    "/Users/ana/.cache/uv", "/Users/ana/.local/share/uv", "/Users/ana/.config/uv",
    "/Users/ana/.claude", "/Users/ana/.claude.json", "/Users/ana/.codex", "/Users/ana/.opencode", "/Users/ana/.config/opencode",
    "/Users/ana/Library/Application Support/Claude", // Claude Desktop: its config names the tool servers it starts
    "/Users/ana/Library/LaunchAgents",
    "/Users/ana/Music/Ableton/User Library/Remote Scripts", // every control surface there loads with Live
    // what a shell runs in every terminal it opens
    "/Users/ana/.zshrc", "/Users/ana/.zprofile", "/Users/ana/.zshenv", "/Users/ana/.zlogin", "/Users/ana/.bash_profile",
    "/Users/ana/.bashrc", "/Users/ana/.profile",
  ]);
  // uv's and OpenCode's folders move with their variables; a relative one is left out (the tool would refuse the list).
  const moved = protectedPaths({ paths: p, platform: "darwin", resources: res, install: null,
    env: { UV_CACHE_DIR: "/big/uv", UV_PYTHON_INSTALL_DIR: "/py", XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "rel" } });
  for (const d of ["/big/uv", "/py", "/cfg/uv", "/cfg/opencode", "/Users/ana/.config/opencode"]) expect(moved).toContain(d);
  expect(moved.every((d) => path.posix.isAbsolute(d))).toBe(true);
  // zsh's files move with ZDOTDIR (the home folder's are still kept: bash and sh read them).
  const zdot = protectedPaths({ paths: p, platform: "darwin", resources: res, install: null, env: { ZDOTDIR: "/Users/ana/.config/zsh" } });
  for (const f of [".zshrc", ".zprofile", ".zshenv", ".zlogin"]) expect(zdot).toContain(`/Users/ana/.config/zsh/${f}`);
  expect(zdot).toContain("/Users/ana/.profile");
  expect(protectedPaths({ paths: p, platform: "darwin", resources: res, install: null, env: { ZDOTDIR: "zsh" } }).some((d) => d.includes("zsh/"))).toBe(false);
});

test("Live's control surfaces are protected where its Library.cfg puts the User Library, and in the default one", () => {
  // Read from a real folder, so as this platform's Live keeps it: ~/Library/Preferences/Ableton on macOS,
  // %APPDATA%\Ableton\Live x\Preferences on Windows (no APPDATA here: the home's AppData\Roaming).
  const platform = WIN ? "win32" : "darwin";
  const home = tmpdir("afl-ul ");
  const prefs = WIN ? path.join(home, "AppData", "Roaming", "Ableton", "Live 12.1.5", "Preferences")
    : path.join(home, "Library", "Preferences", "Ableton", "Live 12.1.5");
  const lib = WIN ? "D:\\Live" : "/Volumes/Big/Live";
  fs.mkdirSync(prefs, { recursive: true });
  fs.writeFileSync(path.join(prefs, "Library.cfg"),
    `<Ableton><UserLibrary><ProjectLocation Value="${lib}" /><ProjectName Value="My Library" /></UserLibrary></Ableton>`);
  const p = layout({ home, platform, env: {}, tmp: "/t", root: path.join(home, "Music", "Audial Assist") });
  const list = protectedPaths({ paths: p, platform, env: {}, resources: path.resolve("/r"), install: null });
  expect(list).toContain(path.join(lib, "My Library", "Remote Scripts"));
  expect(list).toContain(path.join(home, WIN ? "Documents" : "Music", "Ableton", "User Library", "Remote Scripts"));
  expect(list).not.toContain(path.join(lib, "My Library", "Presets")); // where Assist stages presets stays open
});

test("Windows: the install folder, uv's folders in AppData, and the Startup folder", () => {
  const W = path.win32;
  const home = "C:\\Users\\Ana";
  const env = { APPDATA: W.join(home, "AppData", "Roaming"), LOCALAPPDATA: W.join(home, "AppData", "Local") };
  const p = layout({ home, platform: "win32", env, tmp: W.join(home, "AppData", "Local", "Temp"), root: W.join(home, "Music", "Audial Assist") });
  const install = W.join(home, "AppData", "Local", "Programs", "Audial Assist");
  const list = protectedPaths({ paths: p, platform: "win32", env, resources: W.join(install, "resources"), install });
  for (const d of [W.join(home, "AppData", "Roaming", "Audial Assist"), W.join(home, ".audial"), install, W.join(install, "resources"),
    W.join(home, "AppData", "Local", "uv"), W.join(home, "AppData", "Roaming", "uv"), W.join(home, ".claude"), W.join(home, ".claude.json"),
    W.join(home, ".codex"), W.join(home, ".config", "opencode"),
    W.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup"),
    W.join(home, "AppData", "Roaming", "Claude"), W.join(home, "Documents", "Ableton", "User Library", "Remote Scripts"),
    W.join(home, ".bashrc"), W.join(home, ".bash_profile")]) expect(list).toContain(d);
});

test("the install folder is the .app bundle on macOS and the install folder on Windows; none from the repo", () => {
  expect(installDir({ resourcesPath: "/Applications/Audial Assist.app/Contents/Resources", dirname: "/Applications/Audial Assist.app/Contents/Resources/app.asar/out/main",
    execPath: "/Applications/Audial Assist.app/Contents/MacOS/Audial Assist", platform: "darwin" })).toBe("/Applications/Audial Assist.app");
  const dir = "C:\\Users\\Ana\\AppData\\Local\\Programs\\Audial Assist";
  expect(installDir({ resourcesPath: `${dir}\\resources`, dirname: `${dir}\\resources\\app.asar\\out\\main`, execPath: `${dir}\\Audial Assist.exe`,
    platform: "win32" })).toBe(dir);
  expect(installDir({ resourcesPath: undefined, dirname: "/repo/out/main", execPath: "/repo/node_modules/electron/dist/Electron", platform: "darwin" })).toBeNull();
  expect(installDir()).toBeNull(); // the tests run from the repo
});

test("manifest has all 60 audial-live tools with their kinds, and the audial tools", () => {
  const m = loadManifest();
  expect(Object.keys(m.live)).toHaveLength(60);
  // It removes files, and save replaces one: asked about like the other deletes under "Change freely, ask before deleting".
  expect(m.live.files).toBe("destructive");
  expect(approvalFor(m.live.files, "free")).toBe("ask");
  expect(m.live.get_set).toBe("read");
  expect(m.live.align_midi_to_audio).toBe("write");
  expect(m.live.live_context).toBe("read");
  expect(m.live.create_tracks).toBe("write");
  expect(m.live.delete_tracks).toBe("destructive");
  expect(Object.keys(m.audial)).toHaveLength(28);
  expect(m.audial.affiliate_terms).toBe("read");
  expect(m.audial.affiliate_status).toBe("read");
  expect(m.audial.affiliate_join).toBe("write");
  expect(m.audial.affiliate_payout_link).toBe("write");
  expect(m.audial.affiliate_leave).toBe("destructive");
  expect(Object.values(m.audial).every((k) => ["read", "write", "destructive"].includes(k))).toBe(true);
  // Anything that uploads audio or starts a job is a write, so "Ask before every change" asks before audio leaves.
  expect(m.audial.vox2vox).toBe("write");
  expect(m.audial.mashup).toBe("write");
  expect(m.audial.analyze).toBe("write");
  expect(m.audial.sign_out).toBe("destructive");
  // Reading the account's own state sends nothing: reads.
  expect(m.audial.usage).toBe("read");
  expect(m.audial.service_status).toBe("read");
  expect(m.audial.pipeline_status).toBe("read");
});

test("the tool manifest is made from the pinned audial-mcp", () => {
  const script = fs.readFileSync(path.join(__dirname, "..", "..", "scripts", "tool-manifest.mjs"), "utf8");
  expect(script).toContain(`"audial-mcp==${AUDIAL_MCP_VERSION}"`);
});

test("the pinned audial-mcp was published before PY_DEPS_AS_OF (or uv can't find it)", () => {
  // Releases of audial-mcp and their PyPI upload dates: add a line when AUDIAL_MCP_VERSION moves. null: not on PyPI
  // yet. Once it is, put its upload time here and move PY_DEPS_AS_OF to after it (and after the audial-sdk it
  // needs), with the release.
  const released: Record<string, string | null> = { "0.8.1": "2026-11-11", "0.12.0": "2026-12-16", "0.13.0": "2026-12-16", "0.14.0": "2026-12-23T15:36:45Z", "0.15.0": "2026-12-26T17:49:12Z", "0.16.0": "2026-12-27T16:43:59Z", "0.16.1": "2026-12-28T15:12:59Z", "0.17.2": "2026-12-30T17:24:48Z", "0.17.3": "2026-12-31T15:45:12Z" };
  expect(released[AUDIAL_MCP_VERSION]).toBeDefined();
  const date = released[AUDIAL_MCP_VERSION];
  expect(date, `audial-mcp ${AUDIAL_MCP_VERSION} isn't on PyPI yet: set its upload date and PY_DEPS_AS_OF at release`).not.toBeNull();
  expect(Date.parse(date!)).toBeLessThan(Date.parse(PY_DEPS_AS_OF));
});

test("a server whose packages are all cached starts offline (no PyPI check that can hang without internet)", () => {
  process.env.AUDIAL_UV = "/opt/uv";
  const s = mcpServers("/tmp/h.sock", "0.1.0", { live: true, audial: false });
  expect(s.live.args).toEqual(["tool", "run", "--offline", "--python", "3.12", "--exclude-newer", PY_DEPS_AS_OF, "--from", wheelPath(), "audial-live", "serve"]);
  expect(s.audial.args).not.toContain("--offline");
});

test("toolsCached asks uv, offline, whether each server's packages are all in its cache", async () => {
  const dir = tmpdir();
  // This uv has audial-live's packages cached and not audial-mcp's.
  process.env.AUDIAL_UV = script(dir, "uv", `echo "$@" >> "${dir}/args"; case "$*" in *"import audial_mcp"*) echo "network disabled" >&2; exit 2;; esac`);
  expect(await toolsCached({ PATH: SYS_PATH })).toEqual({ live: true, audial: false });
  const calls = fs.readFileSync(path.join(dir, "args"), "utf8").trim().split("\n").sort();
  expect(calls).toEqual([
    `tool run --offline --python 3.12 --exclude-newer ${PY_DEPS_AS_OF} --from audial-mcp==${AUDIAL_MCP_VERSION} python -c import audial_mcp`,
    `tool run --offline --python 3.12 --exclude-newer ${PY_DEPS_AS_OF} --from ${wheelPath()} python -c import audial_live`,
  ].sort());
});

test("OfflineTools asks once per app run for a server found cached, and again for one that wasn't", async () => {
  const answers = [{ live: true, audial: false }, { live: false, audial: true }];
  let asked = 0;
  const tools = new OfflineTools(async () => answers[asked++]);
  expect(tools.settled).toBe(false);
  expect(await tools.check({})).toEqual({ live: true, audial: false });
  expect(await tools.check({})).toEqual({ live: true, audial: true }); // live stays known; audial is cached now
  expect(tools.settled).toBe(true);
  expect(await tools.check({})).toEqual({ live: true, audial: true });
  expect(asked).toBe(2);
});

test("OfflineTools shares one check between callers that ask at once", async () => {
  let asked = 0;
  const tools = new OfflineTools(async () => { asked++; await new Promise((r) => setTimeout(r, 20)); return { live: false, audial: false }; });
  await Promise.all([tools.check({}), tools.check({})]);
  expect(asked).toBe(1);
});

test("each server gets the uv settings the check ran with (Codex starts servers with a cleared environment)", () => {
  process.env.AUDIAL_UV = "/opt/uv";
  const uvEnv = uvSettings({ PATH: "/bin", HOME: "/h", UV_CACHE_DIR: "/big/uv", XDG_CACHE_HOME: "/c", XDG_DATA_HOME: "/d", SECRET_TOKEN: "x" });
  expect(uvEnv).toEqual({ UV_CACHE_DIR: "/big/uv", XDG_CACHE_HOME: "/c", XDG_DATA_HOME: "/d" });
  const s = mcpServers("/tmp/h.sock", "0.1.0", { live: true, audial: true }, uvEnv);
  expect(s.live.env).toEqual({ AUDIAL_APP_SOCKET: "/tmp/h.sock", UV_CACHE_DIR: "/big/uv", XDG_CACHE_HOME: "/c", XDG_DATA_HOME: "/d" });
  expect(s.audial.env).toEqual({ AUDIAL_CLIENT: "audial-assist/0.1.0", UV_CACHE_DIR: "/big/uv", XDG_CACHE_HOME: "/c", XDG_DATA_HOME: "/d" });
});

test("a server distrusted after failing offline starts online for the rest of the run", async () => {
  const tools = new OfflineTools(async () => ({ live: true, audial: true }));
  expect(await tools.check({})).toEqual({ live: true, audial: true });
  tools.distrust(["audial-live"]);
  expect(await tools.check({})).toEqual({ live: false, audial: true });
  expect(await tools.check({})).toEqual({ live: false, audial: true });
});
