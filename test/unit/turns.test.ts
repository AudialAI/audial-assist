import { beforeEach, expect, test } from "vitest";
import { TurnTracker } from "../../src/main/hub/turns";
import { playClock, playProgress } from "../../src/shared/playback";
import type { ToolEvent } from "../../src/shared/types";

class StubLive {
  calls: [string, any][] = [];
  open: string | null = null;
  seq = 0;
  undoError: { code: string } | null = null;
  hold: Promise<void> | null = null; // turn.end waits for this (Live answering slowly)
  async call(op: string, args: any = {}) {
    this.calls.push([op, args]);
    if (op === "turn.end") {
      if (this.hold) await this.hold;
      const id = this.open; this.open = null;
      return id ? { id, changed: true, writes: 1 } : { id: null, changed: false, writes: 0 };
    }
    if (op === "turn.undo") { if (this.undoError) throw Object.assign(new Error("no"), this.undoError); return { id: args.id, undone: true }; }
    return null;
  }
  write() { if (!this.open) this.open = `t${++this.seq}`; }
}

let live: StubLive;
let tracker: TurnTracker;
let ended: string[];
const ev = (call: number, phase: "start" | "end", tool = "create_tracks", extra: Partial<ToolEvent> = {}): ToolEvent =>
  ({ type: "tool", phase, call, tool, title: tool === "create_tracks" ? "Create tracks" : tool, kind: tool.startsWith("get") ? "read" : "write", ts: 1000 + call, ...extra });

beforeEach(() => {
  live = new StubLive();
  ended = [];
  tracker = new TurnTracker({ live, agent: () => "claude", onTurnEnded: (t) => { ended.push(t.id); } });
});

test("log events build cards grouped by turn", async () => {
  tracker.onToolEvent(ev(1, "start", "create_tracks", { args: { tracks: [{ name: "Bass" }] } }));
  live.write();
  tracker.onToolEvent(ev(1, "end", "create_tracks", { ok: true, ms: 12, summary: '{"created":1}' }));
  tracker.onToolEvent(ev(2, "start", "get_set"));
  expect(tracker.turns).toHaveLength(1);
  const [a, b] = tracker.turns[0].cards;
  expect(a).toMatchObject({ tool: "create_tracks", status: "ok", ms: 12, summary: '{"created":1}', kind: "write" });
  expect(b).toMatchObject({ tool: "get_set", status: "running" });
  await tracker.endTurn("claude", {});
  tracker.onToolEvent(ev(3, "start"));
  expect(tracker.turns).toHaveLength(2);
  expect(tracker.turns[0]).toMatchObject({ liveTurnId: "t1", changed: true });
  expect(ended).toEqual([tracker.turns[0].id]);
});

test("failed tool calls show the error", () => {
  tracker.onToolEvent(ev(1, "start", "delete_tracks"));
  tracker.onToolEvent(ev(1, "end", "delete_tracks", { ok: false, error: "no track named x" }));
  expect(tracker.turns[0].cards[0]).toMatchObject({ status: "error", summary: "no track named x" });
});

test("card targets come from the arguments, and playing tools are marked", () => {
  tracker.onToolEvent(ev(1, "start", "set_tracks", { args: { track: "Bass" } }));
  tracker.onToolEvent(ev(2, "start", "edit_clips", { args: { clip: { track: 2, slot: 0 } } }));
  tracker.onToolEvent(ev(3, "start", "export_audio", { args: {} }));
  const [a, b, c] = tracker.turns[0].cards;
  expect(a.target).toEqual({ track: "Bass" });
  expect(b.target).toEqual({ clip: { track: 2, slot: 0 } });
  expect(c.plays).toBe(true);
  expect(a.plays).toBeFalsy();
});

test("codex and opencode turn ends report the chat id", async () => {
  const ids: string[] = [];
  tracker.on("chat-id", (x: { agent: string; chatId: string }) => ids.push(`${x.agent}:${x.chatId}`));
  await tracker.endTurn("codex", { type: "agent-turn-complete", "thread-id": "01a20964-f077-7ec1-bf49-53b636356ba0" });
  await tracker.endTurn("opencode", { sessionID: "ses_abcdef9" });
  await tracker.endTurn("codex", { thread_id: "01a20964-f077-7ec1-bf49-53b636356bb1" });
  expect(ids).toEqual(["codex:01a20964-f077-7ec1-bf49-53b636356ba0", "opencode:ses_abcdef9", "codex:01a20964-f077-7ec1-bf49-53b636356bb1"]);
});

test("agent exit ends the open turn", async () => {
  tracker.onToolEvent(ev(1, "start"));
  live.write();
  await tracker.agentExited();
  expect(live.calls.map((c) => c[0])).toContain("turn.end");
  expect(tracker.turns[0].liveTurnId).toBe("t1");
});

test("a Live turn without logged cards is still recorded and undoable", async () => {
  live.write();
  await tracker.endTurn("claude", {});
  expect(tracker.turns).toHaveLength(1);
  expect(tracker.undoableId()).toBe(tracker.turns[0].id);
});

test("only the newest changed turn is undoable, once", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  tracker.onToolEvent(ev(2, "start")); live.write(); await tracker.endTurn("claude", {});
  expect(tracker.undoableId()).toBe(tracker.turns[1].id);
  expect(await tracker.undoLatest()).toEqual({ ok: true });
  expect(live.calls.at(-1)).toEqual(["turn.undo", { id: "t2" }]);
  expect(tracker.turns[1].undone).toBe(true);
  expect(tracker.undoableId()).toBeNull();
});

test("nothing is undoable while a turn is running", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  tracker.onToolEvent(ev(2, "start"));
  expect(tracker.undoableId()).toBeNull();
});

test("undo maps Live's refusals to plain messages", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  live.undoError = { code: "EDITED" };
  expect(await tracker.undoLatest()).toEqual({ ok: false, message: "You've changed the set since this turn. Use Live's Undo (⌘Z) instead." });
  live.undoError = { code: "NO_CHANGES" };
  expect(await tracker.undoLatest()).toEqual({ ok: false, message: "That turn didn't change the set." });
  live.undoError = { code: "TURN_OPEN" };
  expect(await tracker.undoLatest()).toEqual({ ok: false, message: "Wait for the assistant to finish." });
});

test("a tool's end event that arrives after the turn ended updates its card, not a new turn", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write();
  await tracker.endTurn("claude", {});
  tracker.onToolEvent(ev(1, "end", "create_tracks", { ok: true, ms: 5, summary: "done" }));
  expect(tracker.turns).toHaveLength(1);
  expect(tracker.turns[0].cards[0]).toMatchObject({ status: "ok", summary: "done" });
});

test("cards still running when the agent exits are marked stopped", async () => {
  tracker.onToolEvent(ev(1, "start"));
  await tracker.agentExited();
  expect(tracker.turns[0].cards[0]).toMatchObject({ status: "error", summary: "The assistant stopped before this finished." });
});

test("a tool call that starts while Live is still ending the turn belongs to the next turn", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write();
  let release!: () => void;
  live.hold = new Promise<void>((r) => (release = r));
  const ending = tracker.endTurn("codex", {});
  await Promise.resolve();
  tracker.onToolEvent(ev(2, "start", "set_tracks"));
  release();
  await ending;
  expect(tracker.turns).toHaveLength(2);
  expect(tracker.turns[0].cards.map((c) => c.tool)).toEqual(["create_tracks"]);
  expect(tracker.turns[0].liveTurnId).toBe("t1");
  expect(tracker.turns[1].cards.map((c) => c.tool)).toEqual(["set_tracks"]);
  expect(tracker.turns[1].endedAt).toBeUndefined();
  expect(tracker.undoableId()).toBeNull(); // the next turn is running
});

test("reset forgets every turn (another set opened)", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  let changed = 0;
  tracker.on("changed", () => changed++);
  tracker.reset();
  expect(tracker.turns).toEqual([]);
  expect(tracker.undoableId()).toBeNull();
  expect(changed).toBe(1);
});

test("after Live restarts, earlier turns can no longer be undone from the app", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  tracker.forgetLiveTurns();
  expect(tracker.turns).toHaveLength(1);
  expect(tracker.undoableId()).toBeNull();
});

test("after Undo this turn, the agent is told once", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  expect(tracker.takeUndoNote("claude")).toBeNull();
  await tracker.undoLatest();
  expect(tracker.takeUndoNote("claude")).toMatch(/undid your last turn/);
  expect(tracker.takeUndoNote("claude")).toBeNull();
});

test("a refused undo tells the agent nothing", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  live.undoError = { code: "EDITED" };
  await tracker.undoLatest();
  expect(tracker.takeUndoNote("claude")).toBeNull();
});

test("playing tools carry the bars Live will play", () => {
  tracker.onToolEvent(ev(1, "start", "export_audio", { args: { file: "/x.wav", start_bar: 1, end_bar: 9 } }));
  tracker.onToolEvent(ev(2, "start", "analyze_audio", { args: { start_beat: 8, end_beat: 24 } }));
  tracker.onToolEvent(ev(3, "start", "analyze_audio", { args: {} }));
  tracker.onToolEvent(ev(4, "start", "analyze_audio", { args: { clip: { track: 1, slot: 0 } } }));
  tracker.onToolEvent(ev(5, "start", "export_audio", { args: { file: "/x.wav" } }));
  const [a, b, c, d, e] = tracker.turns[0].cards;
  expect(a.playRange).toEqual({ start: 1, end: 9, unit: "bar" });
  expect(b.playRange).toEqual({ start: 8, end: 24, unit: "beat" });
  expect(c.playRange).toEqual({ start: 1, end: 3, unit: "bar" }); // analyze_audio's default
  expect(d.plays).toBeFalsy(); // a clip's file is analysed without playing
  expect(e.plays).toBe(true);
  expect(e.playRange).toBeNull(); // the whole arrangement: length unknown here
});

test("a transport call that starts Live playing is marked", () => {
  tracker.onToolEvent(ev(1, "start", "transport", { args: { action: "play" } }));
  tracker.onToolEvent(ev(2, "start", "transport", { args: { tempo: 120 } }));
  tracker.onToolEvent(ev(3, "start", "transport", { args: { action: "continue" } }));
  const [a, b, c] = tracker.turns[0].cards;
  expect(a.startsPlayback).toBe(true);
  expect(b.startsPlayback).toBeFalsy();
  expect(c.startsPlayback).toBe(true);
});

test("play progress from Live's position", () => {
  const sig: [number, number] = [4, 4];
  const bars = { start: 1, end: 9, unit: "bar" as const }; // beats 0..32
  expect(playProgress(bars, { connected: true, playing: true, position: 16, tempo: 120, signature: sig }))
    .toEqual({ fraction: 0.5, secondsLeft: 8, label: "bars 1–9" });
  expect(playProgress(bars, { connected: true, playing: true, position: 40, tempo: 120, signature: sig })?.fraction).toBe(1);
  expect(playClock(59.6)).toBe("1:00");
  expect(playClock(8)).toBe("0:08");
  expect(playClock(125.2)).toBe("2:05");
  expect(playProgress(bars, { connected: true, playing: false, tempo: 120, signature: sig }))
    .toEqual({ fraction: 0, secondsLeft: 16, label: "bars 1–9" });
  expect(playProgress({ start: 8, end: 24, unit: "beat" }, { connected: true, playing: true, position: 12, tempo: 60, signature: [3, 4] }))
    .toEqual({ fraction: 0.25, secondsLeft: 12, label: "bars 3.67–9" });
  expect(playProgress(null, { connected: true, playing: true, position: 3, tempo: 120, signature: sig })).toBeNull();
});

test("the card that pressed play is marked until Live stops", () => {
  tracker.onToolEvent(ev(1, "start", "transport", { args: { action: "play" } }));
  expect(tracker.turns[0].cards[0].playingNow).toBeFalsy(); // not yet: it hasn't run
  tracker.onToolEvent(ev(1, "end", "transport", { ok: true }));
  expect(tracker.turns[0].cards[0].playingNow).toBe(true);
  tracker.playbackStopped();
  expect(tracker.turns[0].cards[0].playingNow).toBe(false);
  tracker.onToolEvent(ev(2, "start", "transport", { args: { action: "continue" } }));
  tracker.onToolEvent(ev(2, "end", "transport", { ok: true }));
  expect(tracker.turns[0].cards.map((c) => c.playingNow)).toEqual([false, true]);
});

test("a late end from a call the app no longer lists opens no turn", () => {
  tracker.onToolEvent(ev(1, "start")); live.write();
  tracker.reset();
  tracker.onToolEvent(ev(1, "end", "create_tracks", { ok: true }));
  expect(tracker.turns).toEqual([]);
  expect(tracker.undoableId()).toBeNull();
});

test("the undo note goes only to the agent whose turn was undone", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  await tracker.undoLatest();
  expect(tracker.takeUndoNote("codex")).toBeNull();
  expect(tracker.takeUndoNote("claude")).toMatch(/undid your last turn/);
});

test("settled() waits for turn ends in flight, including what runs when a turn ends", async () => {
  let release!: () => void;
  live.hold = new Promise<void>((r) => { release = r; });
  const order: string[] = [];
  tracker = new TurnTracker({ live, agent: () => "claude", onTurnEnded: async () => { order.push("ended"); } });
  tracker.onToolEvent(ev(1, "start"));
  live.write();
  tracker.onToolEvent(ev(1, "end", "create_tracks", { ok: true }));
  void tracker.endTurn("codex", {});
  const waiting = tracker.settled().then(() => order.push("settled"));
  await new Promise((r) => setTimeout(r, 20));
  expect(order).toEqual([]);
  release();
  await waiting;
  expect(order).toEqual(["ended", "settled"]);
  await tracker.settled(); // nothing in flight: at once
});

test("a turn the next prompt closes (an interrupted reply) is flagged late, and endTurn says what it ended", async () => {
  const late: boolean[] = [];
  tracker = new TurnTracker({ live, agent: () => "claude", onTurnEnded: (_t, o) => { late.push(!!o?.late); } });
  tracker.onToolEvent(ev(1, "start"));
  live.write();
  tracker.onToolEvent(ev(1, "end", "create_tracks", { ok: true }));
  expect(await tracker.endTurn("claude", {}, null, { late: true })).not.toBeNull();
  expect(late).toEqual([true]);
  expect(await tracker.endTurn("claude", {}, null, { late: true })).toBeNull(); // nothing open: nothing ended
});

test("a hook from a launch the app replaced is told apart from the current one", () => {
  tracker.setLaunch("L2");
  expect(tracker.isCurrentLaunch("L2")).toBe(true);
  expect(tracker.isCurrentLaunch("L1")).toBe(false);
  expect(tracker.isCurrentLaunch(null)).toBe(true);
});

test("inTurn: a turn is open in Live from the first tool call until the turn ends (an update waits for it)", async () => {
  expect(tracker.inTurn).toBe(false);
  tracker.onToolEvent(ev(1, "start"));
  expect(tracker.inTurn).toBe(true);
  tracker.onToolEvent(ev(1, "end", "create_tracks", { ok: true }));
  expect(tracker.inTurn).toBe(true); // the turn goes on until the agent's turn ends
  await tracker.endTurn("claude", {});
  expect(tracker.inTurn).toBe(false);
});
