// Where the events come from: the app's own emitters (Live, the runner) and a few direct calls, each reported once
// where once is what the funnel needs.
import { EventEmitter } from "node:events";
import { describe, expect, test } from "vitest";
import { watchUsage, type UsageSink } from "../../src/main/telemetry/hooks";
import type { LiveState } from "../../src/shared/types";

function rig(sharing = true) {
  const tracked: [string, unknown][] = [];
  const errors: [string, unknown][] = [];
  const ids: string[] = [];
  const sink = Object.assign(new EventEmitter(), {
    sharing,
    track: (e: string, p?: unknown) => { if (sink.sharing) tracked.push([e, p ?? {}]); return sink.sharing; },
    error: (c: string, e?: unknown) => { if (sink.sharing) errors.push([c, e]); },
    identify: (uid: string | null) => { if (sink.sharing && uid) ids.push(uid); },
  }) as unknown as UsageSink & EventEmitter & { sharing: boolean };
  const live = Object.assign(new EventEmitter(), { state: { connected: false } as LiveState });
  const runner = Object.assign(new EventEmitter(), { style: "chat" as const });
  const hooks = watchUsage(sink, { live, runner, turns: { turns: [], settled: async () => {} },
    manifest: { live: { transport: "write" }, audial: { stem_split: "write" } }, uid: () => "uid-123" });
  const setLive = (s: LiveState) => { live.state = s; live.emit("state", s); };
  return { sink, live, runner, hooks, tracked, errors, ids, setLive };
}

describe("watchUsage", () => {
  test("live_connected: once per run and Live version, not for every state change", () => {
    const r = rig();
    r.setLive({ connected: true, liveVersion: "12.4.16", tempo: 120 });
    r.setLive({ connected: true, liveVersion: "12.4.16", tempo: 121 });
    r.setLive({ connected: false });
    r.setLive({ connected: true, liveVersion: "12.4.16" });
    r.setLive({ connected: true, liveVersion: "12.5.0" });
    expect(r.tracked).toEqual([["live_connected", { live_version: "12.4.16" }], ["live_connected", { live_version: "12.5.0" }]]);
  });

  test("Share chosen while Live is already connected: reported then", () => {
    const r = rig(false);
    r.setLive({ connected: true, liveVersion: "12.4.16" });
    expect(r.tracked).toEqual([]);
    r.sink.sharing = true;
    r.sink.emit("sharing", true);
    expect(r.tracked).toEqual([["live_connected", { live_version: "12.4.16" }]]);
  });

  test("chat_started: new or resumed", () => {
    const r = rig();
    r.runner.emit("started", { agent: "claude", workspace: { id: "s1" }, resumed: true });
    r.runner.emit("started", { agent: "claude", workspace: { id: "s1" } });
    expect(r.tracked).toEqual([["chat_started", { resumed: true }], ["chat_started", { resumed: false }]]);
  });

  test("ai_detected: which CLI and its version, once per run each", () => {
    const r = rig();
    r.hooks.aiDetected("claude", "2.1.330");
    r.hooks.aiDetected("claude", "2.1.330");
    r.hooks.aiDetected("codex", null);
    expect(r.tracked).toEqual([["ai_detected", { cli: "claude", cli_version: "2.1.330" }], ["ai_detected", { cli: "codex" }]]);
  });

  test("undo; sign-in, and the identify by the Audial uid (at the start too, and when Share is chosen)", () => {
    const r = rig(false);
    expect(r.ids).toEqual([]);
    r.sink.sharing = true;
    r.sink.emit("sharing", true);
    expect(r.ids).toEqual(["uid-123"]);
    r.hooks.undo();
    r.hooks.signedIn();
    expect(r.tracked).toEqual([["undo", {}], ["audial_signed_in", {}]]);
    expect(r.ids).toEqual(["uid-123", "uid-123"]); // the client sends it once (telemetry-client.test.ts)
  });

  test("errors: the assistant stopping by itself, a failed start, the app's tools failing", () => {
    const r = rig();
    const e = new Error("x");
    r.runner.emit("exited", { code: 1 });
    r.runner.emit("failed", "assistant_start_failed", e);
    r.runner.emit("failed", "not a category", e);
    r.hooks.toolsFailed();
    expect(r.errors).toEqual([["assistant_exited", undefined], ["assistant_start_failed", e], ["tools_failed", undefined]]);
  });

  test("chat events reach the turn counter", async () => {
    const r = rig();
    r.runner.emit("chat", 1, { type: "user", id: "u", at: 0, text: "hi", files: [] });
    r.runner.emit("chat", 2, { type: "turn-end", stopped: false });
    await new Promise((res) => setTimeout(res, 0));
    expect(r.tracked.map(([e]) => e)).toEqual(["turn_done"]);
  });
});
