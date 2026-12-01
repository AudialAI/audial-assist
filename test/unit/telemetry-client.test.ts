// The consent gate and the batching: nothing leaves before "Share", nothing ever leaves after "Don't share", and what
// does leave goes in batches, is retried when the network fails and is logged locally only once it was accepted.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Telemetry, telemetryConfig, type TelemetryOptions } from "../../src/main/telemetry/client";
import { tmpdir, WIN } from "./helpers";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const allow = { liveTools: new Set(["transport"]), audialTools: new Set(["stem_split"]) };
const scrub = { appRoots: ["/app"], home: "/Users/maya", user: "maya" };

interface Post { url: string; body: any; signal?: AbortSignal | null }

function rig(over: Partial<TelemetryOptions> = {}, dir = tmpdir("tel-")) {
  const posts: Post[] = [];
  const answers: (number | "network" | "hang")[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init.body)), signal: init.signal });
    const a = answers.shift() ?? 200;
    if (a === "network") throw new TypeError("fetch failed");
    if (a === "hang") {
      return new Promise<Response>((_r, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }
    return new Response(a === 200 ? '{"status":"Ok"}' : "{}", { status: a });
  }) as unknown as typeof fetch;
  const opts: TelemetryOptions = {
    dir, host: "http://127.0.0.1:9/a7r", key: "phc_test", off: null, appVersion: "0.2.0",
    system: { os: "macos", os_version: "26.5", cpu: "arm64" }, allow, scrub, fetch: fetchFn,
    now: () => Date.parse("2026-11-27T12:00:00Z"), flushMs: 1000, batchSize: 5, ...over,
  };
  return { tel: new Telemetry(opts), dir, posts, answers, opts };
}
const events = (posts: Post[]) => posts.flatMap((p) => p.body.batch.map((e: any) => e.event));
const stateOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "telemetry.json"), "utf8"));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the consent gate", () => {
  test("before a choice nothing is queued or sent, and no id is made", async () => {
    const { tel, dir, posts } = rig();
    expect(tel.view()).toEqual({ available: true, choice: null, installId: null });
    tel.appStarted();
    expect(tel.track("undo")).toBe(false);
    tel.error("main_crash", new Error("x"));
    tel.identify("uid-123");
    await tel.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    await tel.shutdown(100);
    expect(posts).toEqual([]);
    expect(tel.sent()).toEqual([]);
    expect(stateOf(dir).installId).toBeUndefined();
  });

  test("\"Don't share\" sends nothing, ever, errors included", async () => {
    const { tel, dir, posts, opts } = rig();
    tel.appStarted();
    tel.choose("none");
    expect(tel.view()).toEqual({ available: true, choice: "none", installId: null });
    expect(tel.track("app_open")).toBe(false);
    tel.error("main_crash", new Error("x"));
    tel.identify("uid-123");
    await vi.advanceTimersByTimeAsync(60_000);
    await tel.shutdown(100);
    // and after a restart
    const again = new Telemetry(opts);
    again.appStarted();
    again.error("start_failed", new Error("y"));
    await vi.advanceTimersByTimeAsync(60_000);
    await again.shutdown(100);
    expect(posts).toEqual([]);
    expect(stateOf(dir).usage).toMatchObject({ choice: "none", at: "2026-11-27T12:00:00.000Z" });
  });

  test("\"Share\": the first open and this open go, from a random install id, with only the listed fields", async () => {
    const { tel, dir, posts } = rig();
    tel.appStarted();
    expect(posts).toEqual([]);
    const v = tel.choose("share");
    expect(v.choice).toBe("share");
    expect(v.installId).toMatch(UUID);
    await vi.advanceTimersByTimeAsync(1000);
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe("http://127.0.0.1:9/a7r/batch");
    const { api_key, batch } = posts[0].body;
    expect(api_key).toBe("phc_test");
    expect(Object.keys(posts[0].body).sort()).toEqual(["api_key", "batch"]);
    expect(batch.map((e: any) => [e.event, e.properties])).toEqual([
      ["app_first_open", { app_version: "0.2.0", os: "macos", os_version: "26.5", cpu: "arm64", $lib: "audial-assist", $geoip_disable: true, $ip: "0.0.0.0" }],
      ["app_open", { $lib: "audial-assist", $geoip_disable: true, $ip: "0.0.0.0" }],
    ]);
    for (const e of batch) {
      expect(Object.keys(e).sort()).toEqual(["distinct_id", "event", "properties", "timestamp", "uuid"]);
      expect(e.distinct_id).toBe(v.installId);
      expect(e.uuid).toMatch(UUID);
      expect(e.timestamp).toBe("2026-11-27T12:00:00.000Z");
    }
    expect(stateOf(dir)).toMatchObject({ installId: v.installId, firstOpenSent: true, usage: { choice: "share" } });
  });

  test("the next start: one app_open, the same id, no second first open", async () => {
    const { tel, posts, opts } = rig();
    tel.choose("share");
    tel.appStarted();
    await tel.flush();
    const id = tel.view().installId;
    const next = new Telemetry(opts);
    next.appStarted();
    await next.flush();
    expect(events(posts)).toEqual(["app_first_open", "app_open", "app_open"]);
    expect(posts[1].body.batch[0].distinct_id).toBe(id);
  });

  test("switching to \"Don't share\" drops what waits and stops a send in flight", async () => {
    const { tel, posts, answers } = rig();
    tel.choose("share");
    tel.appStarted();
    answers.push("hang");
    const sending = tel.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toHaveLength(1);
    tel.track("undo");
    tel.choose("none");
    expect(posts[0].signal?.aborted).toBe(true);
    await sending;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await tel.shutdown(100);
    expect(posts).toHaveLength(1); // never retried, the undo never went
    expect(tel.sent()).toEqual([]);
  });

  test("turned off for this copy of the app: no choice to make, nothing sent", async () => {
    const { tel, posts, dir } = rig({ off: "Sharing usage data is off in this copy of the app (AUDIAL_TELEMETRY=0).", host: null });
    expect(tel.view()).toEqual({ available: false, off: "Sharing usage data is off in this copy of the app (AUDIAL_TELEMETRY=0).", choice: null, installId: null });
    tel.choose("share");
    tel.appStarted();
    tel.track("undo");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posts).toEqual([]);
    expect(fs.existsSync(path.join(dir, "telemetry.json")) ? stateOf(dir).installId : undefined).toBeUndefined();
  });

  test("every error also goes to `seen` (Report a problem's last error), whatever the choice; that sends nothing", async () => {
    const seen: [string, unknown][] = [];
    const err = new Error("x");
    for (const [over, choice] of [[{}, null], [{}, "none"], [{ off: "off (AUDIAL_TELEMETRY=0)", host: null }, null]] as const) {
      const { tel, posts } = rig({ ...over, seen: (c, e) => seen.push([c, e]) });
      if (choice) tel.choose(choice);
      tel.error("main_crash", err);
      tel.error("assistant_exited");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(posts).toEqual([]);
    }
    expect(seen).toEqual([["main_crash", err], ["assistant_exited", undefined], ["main_crash", err], ["assistant_exited", undefined],
      ["main_crash", err], ["assistant_exited", undefined]]);
  });

  test("a `seen` that throws never breaks an error report", async () => {
    const { tel, posts } = rig({ seen: () => { throw new Error("broken getter"); } });
    tel.choose("share");
    expect(() => tel.error("main_crash")).not.toThrow();
    await tel.flush();
    expect(events(posts)).toContain("error");
  });

  test("a \"Share\" given to an older consent text is asked again", () => {
    const { dir, opts } = rig();
    fs.writeFileSync(path.join(dir, "telemetry.json"), JSON.stringify({ usage: { choice: "share", at: "2026-01-01T00:00:00Z", consentVersion: 0 }, installId: "x" }));
    const tel = new Telemetry(opts);
    expect(tel.view().choice).toBeNull();
    expect(tel.track("undo")).toBe(false);
  });

  test("events off the list are never queued", async () => {
    const { tel, posts } = rig();
    tel.choose("share");
    expect(tel.track("prompt", { text: "hi" })).toBe(false);
    expect(tel.track("undo", { text: "hi" })).toBe(true);
    await tel.flush();
    expect(posts[0].body.batch.at(-1).properties).toEqual({ $lib: "audial-assist", $geoip_disable: true, $ip: "0.0.0.0" });
  });
});

describe("batching", () => {
  test("waits for the interval, or goes at once when a batch is full", async () => {
    const { tel, posts } = rig();
    tel.appStarted();
    tel.choose("share"); // app_first_open, app_open
    for (let i = 0; i < 2; i++) tel.track("undo");
    await vi.advanceTimersByTimeAsync(999);
    expect(posts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(posts.map((p) => p.body.batch.length)).toEqual([4]);
    for (let i = 0; i < 5; i++) tel.track("undo");
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.map((p) => p.body.batch.length)).toEqual([4, 5]);
  });

  test("a failed send is retried later, with the same event ids, and logged once", async () => {
    const { tel, posts, answers } = rig();
    tel.appStarted();
    tel.choose("share");
    answers.push("network", 503);
    await vi.advanceTimersByTimeAsync(1000);
    expect(posts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(posts).toHaveLength(1); // backing off: twice the interval
    await vi.advanceTimersByTimeAsync(1);
    expect(posts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4000);
    expect(posts).toHaveLength(3);
    expect(new Set(posts.map((p) => p.body.batch[0].uuid)).size).toBe(1);
    expect(tel.sent().map((s) => s.event)).toEqual(["app_first_open", "app_open"]);
  });

  test("a batch PostHog refuses (400) is dropped, not retried", async () => {
    const { tel, posts, answers } = rig();
    tel.appStarted();
    tel.choose("share");
    answers.push(400);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posts).toHaveLength(1);
    expect(tel.sent()).toEqual([]);
  });

  test("while offline the queue keeps the newest events, up to its limit", async () => {
    const { tel, posts, answers } = rig({ maxQueue: 10, batchSize: 100 });
    tel.choose("share");
    answers.push(...Array(20).fill("network"));
    for (let i = 0; i < 30; i++) tel.track("quick_action", { action: i % 2 ? "export" : "mix_check" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(posts[0].body.batch).toHaveLength(10);
    expect(posts[0].body.batch.at(-1).properties.action).toBe("export");
  });

  test("the local log: exactly what was sent, newest last, the last N kept, on disk", async () => {
    const { tel, dir, posts, opts } = rig({ sentMax: 3 });
    tel.choose("share");
    tel.track("quick_action", { action: "export" });
    tel.track("undo");
    tel.track("chat_started", { resumed: false });
    await tel.flush();
    const sent = tel.sent();
    expect(sent.map((s) => s.event)).toEqual(["quick_action", "undo", "chat_started"]);
    const last = posts[0].body.batch.at(-1);
    expect(sent.at(-1)).toEqual({ at: last.timestamp, event: last.event, distinct_id: last.distinct_id, properties: last.properties });
    expect(new Telemetry(opts).sent()).toEqual(sent);
    if (!WIN) expect(fs.statSync(path.join(dir, "telemetry-sent.json")).mode & 0o777).toBe(0o600);
  });

  test("on quit: what waits goes, within the time allowed", async () => {
    const { tel, posts, answers } = rig();
    tel.appStarted();
    tel.choose("share");
    await tel.shutdown(500);
    expect(events(posts)).toEqual(["app_first_open", "app_open"]);
    tel.track("undo");
    answers.push("hang");
    const t0 = Date.now();
    const done = tel.shutdown(500);
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(Date.now() - t0).toBeLessThanOrEqual(600);
  });
});

describe("what the app adds by itself", () => {
  test("an update since the last start", async () => {
    const { dir, opts, posts } = rig();
    fs.writeFileSync(path.join(dir, "telemetry.json"), JSON.stringify({ usage: { choice: "share", at: "x", consentVersion: 1 }, installId: "11111111-1111-4111-8111-111111111111", firstOpenSent: true, lastVersion: "0.1.0" }));
    const tel = new Telemetry(opts);
    tel.appStarted();
    await tel.flush();
    expect(posts[0].body.batch.map((e: any) => [e.event, e.properties.version])).toEqual([["app_open", undefined], ["update_installed", "0.2.0"]]);
    expect(stateOf(dir).lastVersion).toBe("0.2.0");
  });

  test("the version is remembered without sharing, so an update isn't reported later as new", () => {
    const { tel, dir } = rig();
    tel.appStarted();
    expect(stateOf(dir).lastVersion).toBe("0.2.0");
  });

  test("identify: the Audial uid, once, after Share only; never anything else", async () => {
    const { tel, posts, opts } = rig();
    tel.identify("uid-123");
    tel.choose("share");
    const id = tel.view().installId;
    tel.identify("uid-123");
    tel.identify("uid-123");
    tel.identify("maya@example.com");
    tel.identify("aud_0123456789abcdef_kkkk with spaces");
    await tel.flush();
    const ids = posts.flatMap((p) => p.body.batch).filter((e: any) => e.event === "$identify");
    expect(ids).toEqual([{ uuid: expect.stringMatching(UUID), event: "$identify", distinct_id: "uid-123", timestamp: "2026-11-27T12:00:00.000Z",
      properties: { $anon_distinct_id: id, $lib: "audial-assist", $geoip_disable: true, $ip: "0.0.0.0" } }]);
    const next = new Telemetry(opts);
    next.identify("uid-123");
    await next.flush();
    expect(posts.flatMap((p) => p.body.batch).filter((e: any) => e.event === "$identify")).toHaveLength(1);
  });

  test("errors: scrubbed, the same one once per run, at most twenty", async () => {
    const { tel, posts } = rig({ batchSize: 100 });
    tel.choose("share");
    const e = new Error("Track \"Vocals take 3\" broke");
    e.stack = "Error: Track \"Vocals take 3\" broke\n    at f (/app/dist/main.js:1:2)";
    tel.error("main_crash", e);
    tel.error("main_crash", e);
    tel.error("tools_failed");
    for (let i = 0; i < 40; i++) { const x = new Error("x"); x.stack = `Error: x\n    at f${i} (/app/dist/main.js:1:2)`; tel.error("renderer_error", x); }
    await tel.flush();
    const errs = posts.flatMap((p) => p.body.batch).filter((x: any) => x.event === "error");
    expect(errs).toHaveLength(20);
    expect(errs[0].properties).toEqual({ category: "main_crash", stack: "Error\n    at f (app/dist/main.js:1:2)", $lib: "audial-assist", $geoip_disable: true, $ip: "0.0.0.0" });
    expect(errs[1].properties).toEqual({ category: "tools_failed", $lib: "audial-assist", $geoip_disable: true, $ip: "0.0.0.0" });
  });
});

describe("where it sends", () => {
  const packaged = true;
  test("the official app: the site's proxy", () => {
    expect(telemetryConfig({}, packaged)).toEqual({ host: "https://www.audialmusic.ai/a7r", off: null });
  });
  test("AUDIAL_TELEMETRY=0 or DO_NOT_TRACK=1 turns it off entirely (forks, CI)", () => {
    for (const v of ["0", "off", "false", "no"]) expect(telemetryConfig({ AUDIAL_TELEMETRY: v }, packaged).host).toBeNull();
    expect(telemetryConfig({ AUDIAL_TELEMETRY: "0" }, packaged).off).toContain("AUDIAL_TELEMETRY=0");
    expect(telemetryConfig({ DO_NOT_TRACK: "1" }, packaged)).toMatchObject({ host: null, off: expect.stringContaining("DO_NOT_TRACK=1") });
    expect(telemetryConfig({ AUDIAL_TELEMETRY: "0", AUDIAL_TELEMETRY_HOST: "http://127.0.0.1:1" }, packaged).host).toBeNull();
  });
  test("tests and development runs never reach the real PostHog, unless a host is given", () => {
    expect(telemetryConfig({ AUDIAL_TEST_HOME: "/tmp/x" }, packaged)).toMatchObject({ host: null, off: expect.any(String) });
    expect(telemetryConfig({}, false)).toMatchObject({ host: null, off: expect.stringContaining("development") });
    expect(telemetryConfig({ AUDIAL_TEST_HOME: "/tmp/x", AUDIAL_TELEMETRY_HOST: "http://127.0.0.1:5555/a7r/" }, false))
      .toEqual({ host: "http://127.0.0.1:5555/a7r", off: null });
    expect(telemetryConfig({ AUDIAL_TELEMETRY_HOST: "file:///etc/passwd" }, false).host).toBeNull();
  });
});
