// What a turn, an Audial tool and an alignment report: counts, names from the bundled tool lists and fixed values,
// never the text of a message, a tool's arguments or its output.
import { describe, expect, test } from "vitest";
import { UsageTurns } from "../../src/main/telemetry/turns";
import type { Card, Turn } from "../../src/shared/types";

const liveTools = new Set(["transport", "set_tracks", "align_midi_to_audio"]);
const audialTools = new Set(["stem_split", "sound2serum"]);

function card(tool: string, status: Card["status"]): Card {
  return { id: `t:${tool}`, turnId: "t", tool, title: tool, kind: "write", status, summary: "Bass track renamed", startedAt: 0 };
}
function turn(o: Partial<Turn>): Turn { return { id: "turn-1", agent: "claude", cards: [], startedAt: 0, ...o }; }

function rig(latest: Turn | null = null) {
  let now = 1000;
  const out: [string, Record<string, unknown> | undefined][] = [];
  const turns = new UsageTurns((e, p) => out.push([e, p]), { liveTools, audialTools, now: () => now, latestTurn: async () => latest });
  return { turns, out, at: (t: number) => { now = t; }, setLatest: (t: Turn | null) => { latest = t; } };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("turn_done in the chat view", () => {
  test("how long, which Live tools by name, any error, whether the set changed", async () => {
    const r = rig();
    r.turns.chatEvent({ type: "user", id: "u1", at: 1000, text: "Set the tempo to 121 and split the Bass", files: [] });
    r.turns.chatEvent({ type: "text", id: "x", delta: "Sure: Bass is now…" });
    r.at(11_400);
    r.setLatest(turn({ cards: [card("transport", "ok"), card("set_tracks", "ok"), card("set_tracks", "error")], changed: true, endedAt: 11_400 }));
    r.turns.chatEvent({ type: "turn-end", stopped: false });
    await settle();
    expect(r.out).toEqual([["turn_done", { duration_ms: 10_400, live_tool_calls: 3, live_tools: { transport: 1, set_tracks: 2 }, error: true, changed: true }]]);
  });

  test("a reply that used no Live tool, with an error in the chat", async () => {
    const r = rig(turn({ cards: [card("transport", "ok")], changed: true, endedAt: 500 })); // an earlier turn
    r.turns.chatEvent({ type: "user", id: "u1", at: 1000, text: "hi", files: [] });
    r.turns.chatEvent({ type: "error", text: "rate limited for maya@example.com" });
    r.at(3000);
    r.turns.chatEvent({ type: "turn-end", stopped: true });
    await settle();
    expect(r.out).toEqual([["turn_done", { duration_ms: 2000, live_tool_calls: 0, live_tools: {}, error: true, changed: false }]]);
  });

  test("a message read mid-reply is part of the same turn: one turn, timed from the first message", async () => {
    const r = rig();
    r.turns.chatEvent({ type: "user", id: "u1", at: 1000, text: "split the Bass", files: [] });
    r.turns.chatEvent({ type: "error", text: "one failed step" });
    r.at(4000);
    r.turns.chatEvent({ type: "user", id: "u2", at: 2000, text: "and the drums", files: [] });
    r.at(9000);
    r.turns.chatEvent({ type: "turn-end", stopped: false });
    await settle();
    expect(r.out).toEqual([["turn_done", { duration_ms: 8000, live_tool_calls: 0, live_tools: {}, error: true, changed: false }]]);
  });

  test("a new assistant session drops a turn the last one left open: the next turn is timed from its own message", async () => {
    const r = rig();
    r.turns.chatEvent({ type: "user", id: "u1", at: 1000, text: "hi", files: [] });
    r.turns.chatEvent({ type: "error", text: "boom" }); // then a restart: the old chat's events stop here
    r.at(5000);
    r.turns.chatEvent({ type: "ready", model: null });
    r.turns.chatEvent({ type: "user", id: "u2", at: 5000, text: "again", files: [] });
    r.at(6000);
    r.turns.chatEvent({ type: "turn-end", stopped: false });
    await settle();
    expect(r.out).toEqual([["turn_done", { duration_ms: 1000, live_tool_calls: 0, live_tools: {}, error: false, changed: false }]]);
  });

  test("a turn end with no message before it (a replayed or closed chat) reports nothing", async () => {
    const r = rig();
    r.turns.chatEvent({ type: "turn-end", stopped: true });
    await settle();
    expect(r.out).toEqual([]);
  });
});

describe("turn_done in the terminal", () => {
  test("Claude Code's prompt hook starts the clock; the stop hook ends it", () => {
    const r = rig();
    r.turns.terminalPrompt(null);
    r.at(6000);
    r.turns.terminalTurnEnd(turn({ cards: [card("transport", "ok")], changed: false, endedAt: 6000 }));
    expect(r.out).toEqual([["turn_done", { duration_ms: 5000, live_tool_calls: 1, live_tools: { transport: 1 }, error: false, changed: false }]]);
  });

  test("no prompt hook (Codex, OpenCode): no duration", () => {
    const r = rig();
    r.turns.terminalTurnEnd(null);
    expect(r.out).toEqual([["turn_done", { live_tool_calls: 0, live_tools: {}, error: false, changed: false }]]);
  });

  test("a turn the producer interrupted is counted when the next prompt closes it", () => {
    const r = rig();
    r.turns.terminalPrompt(null);
    r.at(4000);
    r.turns.terminalPrompt(turn({ cards: [card("set_tracks", "running")], changed: true, endedAt: 4000 }));
    expect(r.out).toEqual([["turn_done", { duration_ms: 3000, live_tool_calls: 1, live_tools: { set_tracks: 1 }, error: false, changed: true }]]);
  });
});

describe("audial_tool", () => {
  test("which tool and how it ended, for each assistant's naming, once per call", async () => {
    const r = rig();
    r.turns.chatEvent({ type: "user", id: "u1", at: 1000, text: "split", files: [] });
    r.turns.chatEvent({ type: "tool", id: "a", name: "mcp__audial__stem_split", status: "running", detail: '{"file":"/Users/maya/Music/Bass.wav"}' });
    r.turns.chatEvent({ type: "tool", id: "a", status: "done", output: "Saved /Users/maya/Music/stems" }); // Claude Code: no name on the result
    r.turns.chatEvent({ type: "tool", id: "a", status: "done" });
    r.turns.chatEvent({ type: "tool", id: "b", name: "audial_sound2serum", status: "error", output: "HTTP 402" }); // OpenCode
    r.turns.chatEvent({ type: "tool", id: "c", name: "mcp__audial__stem_split", status: "denied" });
    r.turns.chatEvent({ type: "tool", id: "d", name: "mcp__audial__not_a_tool", status: "done" });
    r.turns.chatEvent({ type: "tool", id: "e", name: "Bash", status: "done", output: "ls /Users/maya" });
    r.turns.chatEvent({ type: "tool", id: "f", name: "mcp__audial__stem_split", status: "running" });
    r.turns.chatEvent({ type: "turn-end", stopped: true });
    await settle();
    expect(r.out.filter(([e]) => e === "audial_tool")).toEqual([
      ["audial_tool", { tool: "stem_split", result: "ok" }],
      ["audial_tool", { tool: "sound2serum", result: "error" }],
      ["audial_tool", { tool: "stem_split", result: "denied" }],
      ["audial_tool", { tool: "stem_split", result: "stopped" }],
    ]);
    expect(r.out.find(([e]) => e === "turn_done")?.[1]).toMatchObject({ error: true });
  });
});

describe("align_result", () => {
  const output = JSON.stringify({ changed: true, parts: [
    { clip: "Lead", audio: "4: Lead.wav", method: "onset", basis: "identity", flags: [{ message: "3 notes held" }] },
    { clip: "Bass", audio: "5: Bass.wav", method: "original", basis: "none" },
  ] }, null, 2);

  test("method and basis for each clip aligned, nothing else from the result", () => {
    const r = rig();
    r.turns.chatEvent({ type: "tool", id: "x", name: "mcp__audial-live__align_midi_to_audio", status: "running" });
    r.turns.chatEvent({ type: "tool", id: "x", status: "done", output });
    expect(r.out).toEqual([["align_result", { method: "onset", basis: "identity" }], ["align_result", { method: "original", basis: "none" }]]);
  });

  test("OpenCode's naming; values off the list or a failed call give nothing", () => {
    const r = rig();
    r.turns.chatEvent({ type: "tool", id: "y", name: "audial-live_align_midi_to_audio", status: "done", output: '{"parts":[{"method":"uniform","basis":"map"}]}' });
    r.turns.chatEvent({ type: "tool", id: "z", name: "audial-live_align_midi_to_audio", status: "done", output: '{"parts":[{"method":"Lead","basis":"My Song"}]}' });
    r.turns.chatEvent({ type: "tool", id: "w", name: "mcp__audial-live__align_midi_to_audio", status: "error", output });
    r.turns.chatEvent({ type: "tool", id: "v", name: "mcp__audial-live__align_midi_to_audio", status: "done", output: 'clip "\\"method\\": \\"onset\\"" moved' });
    expect(r.out).toEqual([["align_result", { method: "uniform", basis: "map" }]]);
  });
});
