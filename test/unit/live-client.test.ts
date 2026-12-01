import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { LiveConnection, LiveCallError } from "../../src/main/live/client";
import type { LiveState } from "../../src/shared/types";
import { FakeLive } from "../fakes/fake-live";
import { tmpdir } from "./helpers";

let fake: FakeLive;
let live: LiveConnection;
let session: string;

const until = async (pred: () => boolean, ms = 3000) => {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); }
};

beforeEach(async () => {
  session = path.join(tmpdir(), "live", "session.json");
  fake = new FakeLive(session);
  await fake.start();
  live = new LiveConnection({ sessionFile: session, retryMs: 100 });
});
afterEach(async () => { live.stop(); await fake.stop(); });

test("connects, subscribes, turns turns on, and gives the set an id", async () => {
  live.start();
  await until(() => live.state.connected && !!live.state.set_id);
  expect(fake.calls.map((c) => c.op).slice(0, 3)).toEqual(["events.subscribe", "turn.config", "set.ident"]);
  expect(fake.calls[1].args).toEqual({ auto: true });
  expect(fake.calls[2].args).toEqual({ create: true });
  expect(fake.calls.every((c) => c.client === "audial-app")).toBe(true);
  expect(live.state.liveVersion).toBe("12.4.16");
});

test("state events update the state and set changes are announced", async () => {
  const sets: string[] = [];
  live.on("set-changed", (s: { setId: string }) => sets.push(s.setId));
  live.start();
  await until(() => !!live.state.set_id);
  const first = live.state.set_id!;
  fake.setState({ tempo: 124, name: "Sunrise" });
  await until(() => live.state.tempo === 124);
  expect(live.state.name).toBe("Sunrise");
  fake.setState({ set_id: "ffffffffffff" });
  await until(() => sets.length === 2);
  expect(sets).toEqual([first, "ffffffffffff"]);
});

test("a set without an id gets one", async () => {
  live.start();
  await until(() => !!live.state.set_id);
  const n = fake.calls.filter((c) => c.op === "set.ident").length;
  fake.setState({ set_id: null }); // the user opened a new set
  await until(() => fake.calls.filter((c) => c.op === "set.ident").length > n && !!live.state.set_id);
});

test("reconnects after Live restarts", async () => {
  const states: LiveState[] = [];
  live.on("state", (s: LiveState) => states.push({ ...s }));
  live.start();
  await until(() => live.state.connected);
  await fake.restart();
  await until(() => states.some((s) => !s.connected));
  await until(() => live.state.connected && fake.subscribers() === 1, 2000);
  expect(fake.subscribers()).toBe(1);
});

test("keeps the versions the last Live said at hello (Live's and the control surface's), after it goes away too", async () => {
  expect(live.seen).toEqual({ liveVersion: null, surfaceVersion: null });
  live.start();
  await until(() => live.state.connected);
  expect(live.seen).toEqual({ liveVersion: "12.4.16", surfaceVersion: "0.1.0" });
  await fake.stop();
  await until(() => !live.state.connected);
  expect(live.seen).toEqual({ liveVersion: "12.4.16", surfaceVersion: "0.1.0" });
});

test("disconnected while the session file is missing", async () => {
  await fake.stop();
  live.start();
  await new Promise((r) => setTimeout(r, 250));
  expect(live.state.connected).toBe(false);
  await fake.start();
  await until(() => live.state.connected);
});

test("call rejects with the error code, and on timeout", async () => {
  live.start();
  await until(() => live.state.connected);
  await expect(live.call("nope")).rejects.toMatchObject({ code: "UNKNOWN_OP" });
  await expect(live.call("turn.undo", { id: "t9" })).rejects.toBeInstanceOf(LiveCallError);
  fake.silent.add("silent");
  await expect(live.call("silent", {}, 150)).rejects.toMatchObject({ code: "TIMEOUT" });
  expect(await live.call("ping")).toEqual({ pong: true }); // the connection still works
});

test("chats round-trip through the set's data", async () => {
  live.start();
  await until(() => live.state.connected);
  await live.saveChatInSet("claude", "uuid-1");
  await live.saveChatInSet("codex", "thread-2");
  expect(await live.chatsFromSet()).toEqual({ claude: "uuid-1", codex: "thread-2" });
  expect(JSON.parse(fake.data["audial.chats"] as string)).toEqual({ claude: "uuid-1", codex: "thread-2" });
});

test("New chat forgets one assistant's chat in the set and keeps the others", async () => {
  live.start();
  await until(() => live.state.connected);
  await live.saveChatInSet("claude", "uuid-1");
  await live.saveChatInSet("codex", "thread-2");
  await live.forgetChatInSet("claude");
  expect(await live.chatsFromSet()).toEqual({ codex: "thread-2" });
  await live.forgetChatInSet("opencode"); // nothing to forget: nothing changes
  expect(await live.chatsFromSet()).toEqual({ codex: "thread-2" });
});

test("a Live that restarted while the app was closed is announced on the first connect; the same Live isn't", async () => {
  const tokenFile = path.join(tmpdir(), "live-session");
  const first = new LiveConnection({ sessionFile: session, retryMs: 100, tokenFile });
  first.start();
  await until(() => first.state.connected);
  first.stop();
  expect(require("node:fs").readFileSync(tokenFile, "utf8")).not.toContain(fake.token); // a hash, not the token
  await fake.restart(); // the app was closed; Live restarted
  let restarts = 0;
  const second = new LiveConnection({ sessionFile: session, retryMs: 100, tokenFile });
  second.on("live-restarted", () => restarts++);
  second.start();
  await until(() => second.state.connected && restarts === 1);
  second.stop();
  let again = 0;
  const third = new LiveConnection({ sessionFile: session, retryMs: 100, tokenFile });
  third.on("live-restarted", () => again++);
  third.start();
  await until(() => third.state.connected);
  await new Promise((r) => setTimeout(r, 100));
  expect(again).toBe(0);
  third.stop();
});

test("call while disconnected rejects as NOT_RUNNING", async () => {
  await expect(live.call("ping")).rejects.toMatchObject({ code: "NOT_RUNNING" });
});

test("a restarted Live (new session token) is announced; a plain reconnect isn't", async () => {
  let restarts = 0;
  live.on("live-restarted", () => restarts++);
  live.start();
  await until(() => live.state.connected);
  await fake.stop();
  await fake.start(); // same Live, the connection dropped
  await until(() => live.state.connected);
  expect(restarts).toBe(0);
  await fake.restart();
  await until(() => live.state.connected && restarts === 1);
});
