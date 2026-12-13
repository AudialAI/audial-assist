import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CHECK_EVERY_MS, FIRST_CHECK_MS, IDLE_POLL_MS, UpdateController, type UpdateStatus, type UpdaterLike } from "../../src/main/update/controller";

/** A stand-in for electron-updater's autoUpdater: each check answers with what `next` says. */
class FakeUpdater extends EventEmitter implements UpdaterLike {
  checks = 0;
  installs: [boolean | undefined, boolean | undefined][] = [];
  next: { kind: "none" } | { kind: "update"; version: string } | { kind: "fail"; message: string } = { kind: "none" };
  async checkForUpdates(): Promise<unknown> {
    this.checks++;
    this.emit("checking-for-update");
    await Promise.resolve();
    const n = this.next;
    if (n.kind === "none") { this.emit("update-not-available", { version: "0.1.0" }); return null; }
    if (n.kind === "fail") { const e = new Error(n.message); this.emit("error", e); throw e; }
    this.emit("update-available", { version: n.version });
    this.emit("download-progress", { percent: 42.4 });
    return { updateInfo: { version: n.version } };
  }
  downloaded(version: string) { this.emit("update-downloaded", { version }); }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void { this.installs.push([isSilent, isForceRunAfter]); }
}

let up: FakeUpdater;
let busy: boolean;
let installs: number;
let ctl: UpdateController;
let seen: UpdateStatus[];

beforeEach(() => {
  vi.useFakeTimers();
  up = new FakeUpdater();
  busy = false;
  installs = 0;
  seen = [];
  ctl = new UpdateController({ updater: up, busy: () => busy, install: async () => { installs++; } });
  ctl.on("status", (s: UpdateStatus) => seen.push(s));
});
afterEach(() => { ctl.stop(); vi.useRealTimers(); });

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

test("checks once soon after the start, then every few hours", async () => {
  ctl.start();
  expect(up.checks).toBe(0); // never during the start itself
  await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
  expect(up.checks).toBe(1);
  expect(ctl.status).toMatchObject({ state: "idle", upToDate: true });
  await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
  expect(up.checks).toBe(2);
  expect(CHECK_EVERY_MS).toBeGreaterThanOrEqual(2 * 3600_000);
  expect(CHECK_EVERY_MS).toBeLessThanOrEqual(6 * 3600_000);
});

test("an update downloads in the background, then asks (it never restarts by itself)", async () => {
  up.next = { kind: "update", version: "0.2.0" };
  ctl.start();
  await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
  expect(ctl.status).toEqual({ state: "downloading", version: "0.2.0", percent: 42 });
  up.downloaded("0.2.0");
  expect(ctl.status).toEqual({ state: "ready", version: "0.2.0", waiting: false });
  await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS * 3);
  expect(installs).toBe(0);
  expect(up.checks).toBe(1); // nothing to check for while one is ready
});

test("Restart now when nothing is running installs at once", async () => {
  up.next = { kind: "update", version: "0.2.0" };
  await ctl.check();
  up.downloaded("0.2.0");
  expect(await ctl.restart()).toBe("restarting");
  expect(installs).toBe(1);
});

test("Restart now during a reply or a Live turn waits until it ends", async () => {
  up.next = { kind: "update", version: "0.2.0" };
  await ctl.check();
  up.downloaded("0.2.0");
  busy = true;
  expect(await ctl.restart()).toBe("waiting");
  expect(ctl.status).toEqual({ state: "ready", version: "0.2.0", waiting: true });
  await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 20);
  expect(installs).toBe(0);
  busy = false;
  await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
  expect(installs).toBe(1);
});

test("Later keeps the update for the next quit and stops waiting", async () => {
  up.next = { kind: "update", version: "0.2.0" };
  await ctl.check();
  up.downloaded("0.2.0");
  busy = true;
  await ctl.restart();
  ctl.later();
  busy = false;
  await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 5);
  expect(installs).toBe(0);
  expect(ctl.status).toEqual({ state: "ready", version: "0.2.0", waiting: false });
});

test("restart without a downloaded update does nothing", async () => {
  expect(await ctl.restart()).toBe("nothing");
  expect(installs).toBe(0);
});

test("Check for updates says up to date, or why it couldn't check", async () => {
  expect(await ctl.check()).toMatchObject({ state: "idle", upToDate: true });
  up.next = { kind: "fail", message: "net::ERR_INTERNET_DISCONNECTED" };
  const s = await ctl.check();
  expect(s).toMatchObject({ state: "error" });
  expect(s.state === "error" && s.message).toMatch(/internet/i);
  expect(up.checks).toBe(2);
});

test("a manual check while one is ready keeps it ready", async () => {
  up.next = { kind: "update", version: "0.2.0" };
  await ctl.check();
  up.downloaded("0.2.0");
  expect(await ctl.check()).toEqual({ state: "ready", version: "0.2.0", waiting: false });
  expect(up.checks).toBe(1);
});

test("checks asked at once share one", async () => {
  await Promise.all([ctl.check(), ctl.check(), ctl.check()]);
  expect(up.checks).toBe(1);
});

test("a background check that fails stays quiet and tries again later", async () => {
  up.next = { kind: "fail", message: "getaddrinfo ENOTFOUND github.com" };
  ctl.start();
  await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
  await flush();
  expect(ctl.status).toMatchObject({ state: "idle", upToDate: false });
  up.next = { kind: "none" };
  await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
  expect(ctl.status).toMatchObject({ state: "idle", upToDate: true });
});

test("an error while downloading says why", async () => {
  up.next = { kind: "update", version: "0.2.0" };
  await ctl.check();
  up.emit("error", new Error("sha512 checksum mismatch"));
  expect(ctl.status).toMatchObject({ state: "error" });
});

test("status changes are announced", async () => {
  up.next = { kind: "update", version: "0.2.0" };
  await ctl.check();
  up.downloaded("0.2.0");
  const states = seen.map((s) => s.state).filter((s, i, all) => s !== all[i - 1]); // progress repeats "downloading"
  expect(states).toEqual(["checking", "downloading", "ready"]);
});

test("off: a run with no update feed never checks", async () => {
  const off = new UpdateController({ updater: null, busy: () => false, install: async () => {}, offReason: "a development run" });
  off.start();
  await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS + CHECK_EVERY_MS);
  expect(off.status).toEqual({ state: "off", reason: "a development run" });
  expect(await off.check()).toEqual({ state: "off", reason: "a development run" });
  expect(await off.restart()).toBe("nothing");
  off.stop();
});

test("a failing install goes back to ready, so the user can try again", async () => {
  const bad = new UpdateController({ updater: up, busy: () => false, install: async () => { throw new Error("boom"); } });
  up.next = { kind: "update", version: "0.2.0" };
  await bad.check();
  up.downloaded("0.2.0");
  await expect(bad.restart()).resolves.toBe("failed");
  expect(bad.status).toMatchObject({ state: "ready", version: "0.2.0", waiting: false });
  bad.stop();
});

test("the update feed: the release feed in the installed app, a test feed only under a test home, none in a development run", async () => {
  const { updateFeed } = await import("../../src/main/update/feed");
  expect(updateFeed({}, true)).toEqual({ kind: "release" });
  expect(updateFeed({}, false)).toMatchObject({ kind: "off" });
  expect(updateFeed({ AUDIAL_UPDATE_FEED: "http://127.0.0.1:9/", AUDIAL_TEST_HOME: "/tmp/h" }, false)).toEqual({ kind: "url", url: "http://127.0.0.1:9/" });
  expect(updateFeed({ AUDIAL_UPDATE_FEED: "http://127.0.0.1:9/", AUDIAL_TEST_HOME: "/tmp/h" }, true)).toEqual({ kind: "url", url: "http://127.0.0.1:9/" });
  // Without a test home the variable is ignored: an installed app takes updates only from the release feed.
  expect(updateFeed({ AUDIAL_UPDATE_FEED: "http://evil.example/" }, true)).toEqual({ kind: "release" });
  expect(updateFeed({}, true, true)).toMatchObject({ kind: "off" }); // a design preview build never updates
  expect(updateFeed({}, true, false)).toEqual({ kind: "release" });
  expect(updateFeed({ AUDIAL_UPDATE_FEED: "file:///tmp/x", AUDIAL_TEST_HOME: "/tmp/h" }, true)).toMatchObject({ kind: "off" });
});
