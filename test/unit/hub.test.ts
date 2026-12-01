import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { liveContextText } from "../../src/main/hub/context";
import { type Hub, startHub } from "../../src/main/hub/server";
import type { ToolEvent } from "../../src/shared/types";
import { hubTestAddress, tmpdir, WIN } from "./helpers";

let hub: Hub;
let sock: string;
const logs: ToolEvent[] = [];
const hooks: [string, string, unknown][] = [];

function post(url: string, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, path: url, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

beforeEach(async () => {
  sock = hubTestAddress(tmpdir());
  logs.length = 0;
  hooks.length = 0;
  hub = await startHub(sock, {
    onLog: (e) => logs.push(e),
    onHook: async (agent, event, payload) => { hooks.push([agent, event, payload]); return event === "prompt" ? "Live set \"S\" · 124 BPM" : ""; },
  });
});
afterEach(async () => { await hub.close(); });

test("log events reach the handler", async () => {
  const ev = { type: "tool", phase: "start", call: 1, tool: "get_set", title: "Read the whole set", kind: "read", ts: 1 };
  expect((await post("/log", JSON.stringify(ev))).status).toBe(204);
  expect(logs).toEqual([ev]);
});

test("claude prompt hook returns the context text", async () => {
  const r = await post("/hook/claude/prompt", '{"prompt":"hi","session_id":"u"}');
  expect(r).toEqual({ status: 200, text: 'Live set "S" · 124 BPM' });
  expect(hooks[0]).toEqual(["claude", "prompt", { prompt: "hi", session_id: "u" }]);
});

test("turn-end hooks from each agent; bad JSON becomes {}", async () => {
  await post("/hook/claude/stop", "{}");
  await post("/hook/codex/turn-end", '{"type":"agent-turn-complete","thread-id":"t1"}');
  await post("/hook/opencode/turn-end", "not json");
  expect(hooks.map((h) => h.slice(0, 2))).toEqual([["claude", "stop"], ["codex", "turn-end"], ["opencode", "turn-end"]]);
  expect(hooks[2][2]).toEqual({});
});

test("a turn end with an oversized body still ends the turn, keeping its chat id", async () => {
  const id = "01a20964-f077-7ec1-bf49-53b636356ba0";
  const big = JSON.stringify({ type: "agent-turn-complete", "thread-id": id, "last-assistant-message": "x".repeat(1_200_000) });
  const r = await post("/hook/codex/turn-end", big);
  expect(r.status).toBe(200);
  expect(hooks).toEqual([["codex", "turn-end", { "thread-id": id }]]);
  await post("/hook/opencode/turn-end", JSON.stringify({ sessionID: "ses_abcdef9", junk: "y".repeat(1_200_000) }));
  expect(hooks[1]).toEqual(["opencode", "turn-end", { sessionID: "ses_abcdef9" }]);
});

test("an oversized log line is refused", async () => {
  const r = await post("/log", JSON.stringify({ type: "tool", phase: "start", call: 1, tool: "x", summary: "z".repeat(1_200_000) }));
  expect(r.status).toBe(413);
  expect(logs).toEqual([]);
});

test("404 on unknown routes and agents", async () => {
  expect((await post("/hook/claude/turn-end", "{}")).status).toBe(404);
  expect((await post("/hook/gemini/stop", "{}")).status).toBe(404);
  expect((await post("/other", "{}")).status).toBe(404);
});

test.skipIf(WIN)("a stale socket file is replaced and the socket is private", async () => {
  await hub.close();
  fs.writeFileSync(sock, "stale");
  hub = await startHub(sock, { onLog: () => {}, onHook: () => "" });
  expect(fs.statSync(sock).isSocket()).toBe(true);
  expect(fs.statSync(sock).mode & 0o077).toBe(0);
  expect((await post("/hook/claude/stop", "{}")).status).toBe(200);
});

test.runIf(WIN)("Windows: the hub is a named pipe; a second hub on the same name is refused, the first keeps answering", async () => {
  expect(sock).toMatch(/^\\\\\.\\pipe\\/);
  await expect(startHub(sock, { onLog: () => {}, onHook: () => "" })).rejects.toThrow();
  expect((await post("/hook/claude/stop", "{}")).status).toBe(200);
});

test("live context text", () => {
  expect(liveContextText({ connected: false })).toMatch(/isn't connected/);
  expect(liveContextText({
    connected: true, name: "Sunrise", tempo: 124, playing: false, signature: [4, 4],
    selected_track: { index: 1, ref: 9002, name: "Bass", kind: "midi" },
    detail_clip: { track: 2, track_ref: 9003, track_name: "Chords", slot: 0, start: null, name: "Chords", length: 16, is_midi: true },
  })).toBe('[Live] Set "Sunrise" · 124 BPM · stopped · selected track: Bass (MIDI, #9002) · selected clip: "Chords" on Chords (#9003, slot index 0, 4 bars)');
  // A control surface from before ids: positions, said as the tools count them (from 0), never as "#".
  expect(liveContextText({
    connected: true, name: "Sunrise", tempo: 124, playing: false, signature: [4, 4],
    selected_track: { index: 1, name: "Bass", kind: "midi" },
    detail_clip: { track: 2, track_name: "Chords", slot: null, start: 16, name: "Chords", length: 8, is_midi: true },
  })).toBe('[Live] Set "Sunrise" · 124 BPM · stopped · selected track: Bass (MIDI, index 1) · selected clip: "Chords" on Chords (track index 2, at bar 5, 2 bars)');
  expect(liveContextText({ connected: true, name: "", tempo: 90.5, playing: true, position: 32, signature: [3, 4] }))
    .toBe('[Live] Set "Untitled set" · 90.5 BPM · playing at bar 11.67');
});
