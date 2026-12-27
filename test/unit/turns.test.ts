import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import { TurnTracker } from "../../src/main/hub/turns";
import { recordResults } from "../../src/main/undo/results";
import { type ActionRecord, UndoStore, stateOf } from "../../src/main/undo/store";
import { Undoer, agentNotes, redoNote, undoNote } from "../../src/main/undo/undoer";
import { playClock, playProgress } from "../../src/shared/playback";
import type { ToolEvent, UndoResult } from "../../src/shared/types";
import { turnActions } from "../../src/shared/undo";
import { tmpdir } from "./helpers";

process.env.AUDIAL_TEST_HOME = tmpdir();

class StubLive {
  calls: [string, any][] = [];
  open: string | null = null;
  seq = 0;
  hold: Promise<void> | null = null; // turn.end waits for this (Live answering slowly)
  split = false; // an idle gap closed the turn's undo step in Live and opened another
  async call(op: string, args: any = {}) {
    this.calls.push([op, args]);
    if (op === "turn.end") {
      if (this.hold) await this.hold;
      const id = this.open; this.open = null;
      return id ? { id, ids: this.split ? ["t0", id] : [id], changed: true, writes: 1 } : { id: null, changed: false, writes: 0 };
    }
    return null;
  }
  write() { if (!this.open) this.open = `t${++this.seq}`; }
}

let live: StubLive;
let tracker: TurnTracker;
let ended: string[];
// The set's history, as the app keeps it: the tool server's records, and the app's Undoer telling the agent each undo.
let store: UndoStore;
let work: string;
let undoer: Undoer;
let undoneOrder: string[];
const ev = (call: number, phase: "start" | "end", tool = "create_tracks", extra: Partial<ToolEvent> = {}): ToolEvent =>
  ({ type: "tool", phase, call, tool, title: tool === "create_tracks" ? "Create tracks" : tool, kind: tool.startsWith("get") ? "read" : "write", ts: 1000 + call, ...extra });

beforeEach(() => {
  live = new StubLive();
  ended = [];
  // A reply's own records make it a turn (app.ts: the set's history has one carrying its id, not an undo's).
  tracker = new TurnTracker({ live, agent: () => "claude", onTurnEnded: (t) => { ended.push(t.id); },
    recorded: (h) => undoer.entries().some((e) => e.turn === h && !e.undoOf) });
  store = new UndoStore(tmpdir("afl-undo-"));
  work = tmpdir("afl-work-");
  undoneOrder = [];
  const tell = agentNotes(store, tracker);
  undoer = new Undoer(store, null, (rec) => { undoneOrder.push(rec.id); tell(rec); });
});

/** Tool call `call` in the open turn wrote `after` over `name` in the work folder: recorded the way the tool server
 * records it (a kept copy, then the record), and logged with the record's id. Later calls are newer. */
function wrote(call: number, name: string, after: string, title = "Export MIDI"): ActionRecord {
  const p = path.join(work, name);
  if (!fs.existsSync(p)) fs.writeFileSync(p, `${name} before`);
  tracker.onToolEvent(ev(call, "start", "export_midi", { title }));
  const id = store.newId();
  const before = store.keep(p, id);
  fs.writeFileSync(p, after);
  const rec: ActionRecord = { v: 1, id, at: Date.now() - 60_000 + call * 1000, status: "done", source: "audial-live", tool: "export_midi",
    title, turn: null, call, files: [{ path: p, before, after: stateOf(p) }], live: [], irreversible: [], undone: null, undoOf: null };
  store.write(rec);
  tracker.onToolEvent(ev(call, "end", "export_midi", { ok: true, ms: 3, title, undo: { id, files: 1, live: 0 } }));
  return rec;
}
const text = (r: ActionRecord) => fs.readFileSync(r.files[0].path, "utf8");
/** The assistant's own command, during the reply recorded under `turn`, made `name` in the work folder (undo/steps.ts). */
function ranCommand(turn: string, name: string, at = Date.now() - 30_000): ActionRecord {
  const p = path.join(work, name);
  const id = store.newId();
  fs.writeFileSync(p, `${name} by the command`);
  const rec: ActionRecord = { v: 1, id, at, status: "done", source: "claude", tool: "Bash", title: `Run a command: make ${name}`, turn,
    files: [{ path: p, before: { exists: false }, after: stateOf(p) }], live: [] };
  store.write(rec);
  return rec;
}
/** An Audial run during the reply recorded under `turn` downloaded a run folder (undo/results.ts). */
function audialRun(turn: string): ActionRecord {
  const folder = path.join(work, "results", "stem_split", "2026-12-27_101500_Night_Drive");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "vocals.wav"), "stem");
  return recordResults(store, [folder], { source: "claude", turn })!;
}
const recordOf = (r: UndoResult) => { expect(r).toMatchObject({ ok: true }); return (r as { record: string }).record; };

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
  expect(tracker.turns[0]).toMatchObject({ changed: true });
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
  expect(tracker.turns[0]).toMatchObject({ changed: true });
});

test("a Live turn without logged cards is still recorded", async () => {
  live.write();
  await tracker.endTurn("claude", {});
  expect(tracker.turns).toHaveLength(1);
  expect(tracker.turns[0]).toMatchObject({ changed: true, cards: [] });
});

test("undo this turn undoes every action in it, newest first", async () => {
  const a = wrote(1, "a.mid", "a after", "Export MIDI");
  tracker.onToolEvent(ev(2, "start", "get_set"));
  tracker.onToolEvent(ev(2, "end", "get_set", { ok: true })); // a read: nothing to undo
  const b = wrote(3, "b.mid", "b after", "Save the bass");
  live.write();
  const t = tracker.turns[0];
  // Not while the turn is still going.
  expect(await tracker.undoTurn(t.id, undoer)).toEqual({ ok: false, message: "Wait until the assistant has finished, then undo." });
  await tracker.endTurn("claude", {});
  const asked: string[][] = [];
  recordOf(await tracker.undoTurn(t.id, { entries: () => undoer.entries(), undoTurn: (ids, force) => { asked.push(ids); return undoer.undoTurn(ids, force); } }));
  // The turn's cards' history ids, newest first, and History undid them in that order.
  expect(asked).toEqual([[b.id, a.id]]);
  expect(undoneOrder).toEqual([b.id, a.id]);
  expect([text(a), text(b)]).toEqual(["a.mid before", "b.mid before"]);
  expect(turnActions(t, undoer.entries())).toEqual({ left: [], undone: 2, total: 2 });
  // One undo system: Live's own undo step for the turn is never undone from the app (Live keeps grouping it).
  expect(live.calls.map((c) => c[0])).not.toContain("turn.undo");
  // Nothing is left, and a turn the app no longer lists isn't found.
  expect(await tracker.undoTurn(t.id, undoer)).toEqual({ ok: false, message: "Nothing in this turn is left to undo." });
  expect(await tracker.undoTurn("turn-99", undoer)).toEqual({ ok: false, message: "That turn isn't listed any more." });
  // A turn that changed nothing Assist recorded has nothing to undo; without the set's history, nothing is undone.
  tracker.onToolEvent(ev(4, "start", "get_set")); live.write(); await tracker.endTurn("claude", {});
  expect(await tracker.undoTurn(tracker.turns[1].id, undoer)).toEqual({ ok: false, message: "Nothing in this turn can be undone." });
  expect(await tracker.undoTurn(t.id, null)).toEqual({ ok: false, message: "This set's history isn't open, so nothing was undone." });
});

test("undo this turn undoes every action recorded during the reply, newest first: Live tools, commands and Audial's results", async () => {
  const live1 = wrote(1, "a.mid", "a after"); // a Live tool's call: its card
  const command = ranCommand("reply-1", "mix.wav"); // the assistant's own command, recorded under the reply's id
  const results = audialRun("reply-1"); // what an Audial run downloaded during the reply
  const other = ranCommand("reply-2", "next.wav"); // the next reply's: not this turn's
  live.write();
  await tracker.endTurn("claude", {}, null, { history: "reply-1" });
  const t = tracker.turns[0];
  expect(t.history).toBe("reply-1");
  expect(turnActions(t, undoer.entries())).toEqual({ left: [results.id, command.id, live1.id], undone: 0, total: 3 });
  const asked: string[][] = [];
  recordOf(await tracker.undoTurn(t.id, { entries: () => undoer.entries(), undoTurn: (ids, f) => { asked.push(ids); return undoer.undoTurn(ids, f); } }));
  expect(asked).toEqual([[results.id, command.id, live1.id]]);
  expect(undoneOrder).toEqual([results.id, command.id, live1.id]);
  expect(fs.existsSync(results.files[0].path)).toBe(false); // the run folder went into History
  expect(fs.existsSync(command.files[0].path)).toBe(false);
  expect(text(live1)).toBe("a.mid before");
  expect(fs.existsSync(other.files[0].path)).toBe(true);
  expect(turnActions(t, undoer.entries())).toEqual({ left: [], undone: 3, total: 3 });
  // The next message names all three, by their titles in History.
  expect(tracker.takeUndoNote("claude")).toBe([results, command, live1].map(undoNote).join("\n"));
});

test("a reply that only changed files gets a turn of its own, with Undo this turn", async () => {
  const command = ranCommand("reply-3", "mix.wav");
  // No Live tool ran, so Live has no turn: the reply's records still make one.
  expect(await tracker.endTurn("claude", {}, null, { history: "reply-3" })).toMatchObject({ history: "reply-3", cards: [], changed: false });
  const t = tracker.turns[0];
  expect(turnActions(t, undoer.entries())).toEqual({ left: [command.id], undone: 0, total: 1 });
  recordOf(await tracker.undoTurn(t.id, undoer));
  expect(fs.existsSync(command.files[0].path)).toBe(false);
  // A reply that changed nothing and wasn't recorded makes no turn.
  expect(await tracker.endTurn("claude", {})).toBeNull();
  expect(tracker.turns).toHaveLength(1);
});

test("a reply that recorded nothing makes no turn, though it carries an id; one that ran a Live tool still does", async () => {
  // Every chat reply carries the id its records would have: one that only talked (or only read) has none in History.
  expect(await tracker.endTurn("claude", {}, null, { history: "reply-5" })).toBeNull();
  expect(await tracker.endTurn("claude", {}, null, { history: "reply-6", late: true })).toBeNull(); // Esc'd, in the terminal
  expect(tracker.turns).toHaveLength(0);
  expect(ended).toEqual([]); // so no status check or read of the set follows it either
  // An undo carrying the id isn't the reply's own record.
  store.write({ v: 1, id: store.newId(), at: Date.now(), status: "done", source: "assist", tool: "undo", title: "Undo", turn: "reply-7",
    files: [{ path: path.join(work, "x"), before: { exists: false }, after: { exists: false } }], live: [], undoOf: "a-1700000000000-aaaaaa" });
  expect(await tracker.endTurn("claude", {}, null, { history: "reply-7" })).toBeNull();
  // A Live tool's call is a turn whether anything was recorded or not.
  tracker.onToolEvent(ev(1, "start", "get_set"));
  expect(await tracker.endTurn("claude", {}, null, { history: "reply-8" })).toMatchObject({ history: "reply-8" });
  ranCommand("reply-9", "mix.wav");
  expect(await tracker.endTurn("claude", {}, null, { history: "reply-9" })).toMatchObject({ history: "reply-9", cards: [] });
  expect(tracker.turns.map((t) => t.history)).toEqual(["reply-8", "reply-9"]);
});

test("a reply cut off by the assistant's exit keeps its records in its turn", async () => {
  tracker.onToolEvent(ev(1, "start", "set_tracks"));
  live.write();
  await tracker.agentExited("reply-4");
  expect(tracker.turns[0]).toMatchObject({ history: "reply-4", endedAt: expect.any(Number) });
  await tracker.agentExited(); // nothing open, nothing recorded: no turn
  expect(tracker.turns).toHaveLength(1);
});

test("a split turn can be undone action by action", async () => {
  const a = wrote(1, "a.mid", "a after");
  const b = wrote(2, "b.mid", "b after", "Save the bass");
  const c = wrote(3, "c.mid", "c after", "Save the lead");
  live.split = true; // Live split the turn into two undo steps (the assistant paused): History doesn't mind
  live.write();
  await tracker.endTurn("claude", {});
  const t = tracker.turns[0];
  expect(turnActions(t, undoer.entries())).toEqual({ left: [c.id, b.id, a.id], undone: 0, total: 3 });
  // The user changed b.mid since: Undo this turn undoes the newest, then stops at b and says what changed.
  fs.writeFileSync(b.files[0].path, "b, the user's edit");
  const r = await tracker.undoTurn(t.id, undoer);
  expect(r).toEqual({ ok: false, conflicts: [{ kind: "file", what: b.files[0].path, why: expect.stringContaining("changed") }], stoppedAt: "Save the bass" });
  expect([text(a), text(b), text(c)]).toEqual(["a after", "b, the user's edit", "c.mid before"]);
  // Split: part undone, the rest left to undo one action at a time (each card's own Undo).
  expect(turnActions(t, undoer.entries())).toEqual({ left: [b.id, a.id], undone: 1, total: 3 });
  recordOf(await undoer.undo(a.id));
  expect(await undoer.undo(b.id)).toMatchObject({ ok: false, conflicts: [{ what: b.files[0].path }] });
  recordOf(await undoer.undo(b.id, true)); // Undo anyway
  expect([text(a), text(b), text(c)]).toEqual(["a.mid before", "b.mid before", "c.mid before"]);
  expect(turnActions(t, undoer.entries())).toEqual({ left: [], undone: 3, total: 3 });
  // A card whose record isn't in History (an action changed nothing), and one removed for good, don't count.
  tracker.onToolEvent(ev(4, "start", "export_midi"));
  tracker.onToolEvent(ev(4, "end", "export_midi", { ok: true, undo: { id: "a-1766707200000-000000", files: 1, live: 0 } }));
  const d = wrote(5, "d.mid", "d after");
  store.write({ ...store.get(d.id)!, purged: true });
  live.write();
  await tracker.endTurn("claude", {});
  expect(turnActions(tracker.turns[1], undoer.entries())).toEqual({ left: [], undone: 0, total: 1 });
});

test("the next message names what the user undid or redid since the agent's last one, by History title, once", async () => {
  const a = wrote(1, "a.mid", "a after", "Export MIDI");
  const b = wrote(2, "b.mid", "b after", "Save the bass");
  live.write();
  await tracker.endTurn("claude", {});
  expect(tracker.takeUndoNote("claude")).toBeNull();
  recordOf(await tracker.undoTurn(tracker.turns[0].id, undoer));
  expect(tracker.peekUndoNote("codex")).toBeNull(); // only the assistant that's running hears it
  expect(tracker.takeUndoNote("claude")).toBe([undoNote(b), undoNote(a)].join("\n"));
  expect(undoNote(b)).toBe(`[Audial Assist] The user undid "Save the bass" from the app and it's back as it was. Don't do it again unless they ask.`);
  expect(tracker.takeUndoNote("claude")).toBeNull();
  // Redo from History: the next message says it's back.
  const undoOfA = undoer.entries().find((e) => e.undoOf === a.id)!.id;
  recordOf(await undoer.undo(undoOfA));
  expect(tracker.takeUndoNote("claude")).toBe(redoNote(a));
  // A refused undo tells the agent nothing.
  fs.writeFileSync(b.files[0].path, "b, the user's edit");
  const redoB = undoer.entries().find((e) => e.undoOf === b.id)!.id;
  expect(await undoer.undo(redoB)).toMatchObject({ ok: false });
  expect(tracker.takeUndoNote("claude")).toBeNull();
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
  expect(tracker.turns[0]).toMatchObject({ changed: true });
  expect(tracker.turns[1].cards.map((c) => c.tool)).toEqual(["set_tracks"]);
  expect(tracker.turns[1].endedAt).toBeUndefined(); // the next turn is running
});

test("reset forgets every turn (another set opened)", async () => {
  tracker.onToolEvent(ev(1, "start")); live.write(); await tracker.endTurn("claude", {});
  let changed = 0;
  tracker.on("changed", () => changed++);
  tracker.setActionNote("a-1", { kind: "undo", text: "undid A" });
  tracker.reset();
  expect(tracker.turns).toEqual([]);
  expect(tracker.peekUndoNote("claude")).toBeNull(); // the notes were about the other set
  expect(changed).toBe(1);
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

test("an end event with undo sets the card's undoId", () => {
  tracker.onToolEvent(ev(1, "start", "export_midi"));
  tracker.onToolEvent(ev(1, "end", "export_midi", { ok: true, undo: { id: "a-1766707200000-3f9c2a", files: 1, live: 0 } }));
  // A failed call that changed something is undoable too; a call that changed nothing has no record.
  tracker.onToolEvent(ev(2, "start", "export_audio"));
  tracker.onToolEvent(ev(2, "end", "export_audio", { ok: false, error: "disk full", undo: { id: "a-1766707200001-3f9c2b", files: 1, live: 0 } }));
  tracker.onToolEvent(ev(3, "start", "set_tracks"));
  tracker.onToolEvent(ev(3, "end", "set_tracks", { ok: true }));
  const [a, b, c] = tracker.turns[0].cards;
  expect(a.undoId).toBe("a-1766707200000-3f9c2a");
  expect(b).toMatchObject({ status: "error", undoId: "a-1766707200001-3f9c2b" });
  expect(c.undoId).toBeUndefined();
});

test("notes about actions wait by action id until the agent's next prompt takes them", async () => {
  tracker.setActionNote("a-1", { kind: "undo", text: "undid A" });
  tracker.setActionNote("a-2", { kind: "undo", text: "undid A" }); // another action with the same title keeps its own
  expect(tracker.actionNote("a-1")).toBe("undo");
  expect(tracker.peekUndoNote("codex")).toBeNull();
  expect(tracker.peekUndoNote("claude")).toBe("undid A\nundid A");
  tracker.setActionNote("a-1", null);
  expect(tracker.actionNote("a-1")).toBeNull();
  expect(tracker.peekUndoNote("claude")).toBe("undid A");
  expect(tracker.takeUndoNote("claude")).toBe("undid A");
  expect(tracker.takeUndoNote("claude")).toBeNull();
  expect(tracker.actionNote("a-2")).toBeNull();
});

test("callRunning: a call with this tool and number has started and not ended, in any turn", async () => {
  expect(tracker.callRunning("export_midi", 1)).toBe(false);
  tracker.onToolEvent(ev(1, "start", "export_midi"));
  tracker.onToolEvent(ev(11, "start", "export_audio"));
  expect(tracker.callRunning("export_midi", 1)).toBe(true);
  expect(tracker.callRunning("export_audio", 1)).toBe(false); // another tool
  expect(tracker.callRunning("export_midi", 11)).toBe(false); // another call
  await tracker.endTurn("claude", {}); // its end can come after the turn's
  expect(tracker.callRunning("export_midi", 1)).toBe(true);
  tracker.onToolEvent(ev(1, "end", "export_midi", { ok: true }));
  expect(tracker.callRunning("export_midi", 1)).toBe(false);
});
