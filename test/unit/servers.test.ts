import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { AUDIAL_MCP_VERSION, OfflineTools, PY_DEPS_AS_OF, loadManifest, mcpServers, toolsCached, uvSettings, wheelPath } from "../../src/main/mcp/servers";
import { resourcesDir } from "../../src/main/paths";
import { script, SYS_PATH, tmpdir } from "./helpers";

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
  expect(AUDIAL_MCP_VERSION).toBe("0.15.0");
  // Every dependency resolves as it was on this date, so a package published later can't change what users run.
  // A UTC time to the minute: a release can move it to just after the audial-mcp it pins went up on PyPI.
  expect(PY_DEPS_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/);
  expect(Date.parse(PY_DEPS_AS_OF)).toBeLessThanOrEqual(Date.now());
  expect(fs.existsSync(wheelPath())).toBe(true);
  expect(path.dirname(wheelPath())).toBe(path.join(resourcesDir(), "python"));
});

test("manifest has all 59 audial-live tools with their kinds, and the audial tools", () => {
  const m = loadManifest();
  expect(Object.keys(m.live)).toHaveLength(59);
  expect(m.live.get_set).toBe("read");
  expect(m.live.align_midi_to_audio).toBe("write");
  expect(m.live.live_context).toBe("read");
  expect(m.live.create_tracks).toBe("write");
  expect(m.live.delete_tracks).toBe("destructive");
  expect(Object.keys(m.audial)).toHaveLength(23);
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
  const released: Record<string, string | null> = { "0.8.1": "2026-11-11", "0.12.0": "2026-12-16", "0.13.0": "2026-12-16", "0.14.0": "2026-12-23T15:36:45Z", "0.15.0": "2026-12-26T17:49:12Z" };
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
