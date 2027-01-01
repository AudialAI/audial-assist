import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { expect, test } from "vitest";
import { ChatSession } from "../../src/main/chat/session";
import type { ChatAdapter } from "../../src/main/chat/adapter";
import { applyChatEvent, type ChatEvent, type ChatInput } from "../../src/shared/chat";
import type { AgentId, LaunchSpec, LiveState } from "../../src/shared/types";
import { chatContextFor, liveContextText, PromptIds } from "../../src/main/hub/context";
import { type ActionRecord, stateOf, UndoStore } from "../../src/main/undo/store";
import { undoNote } from "../../src/main/undo/undoer";
import { FolderSteps, NOT_RECORDED } from "../../src/main/undo/steps";
import { tmpdir, WIN } from "./helpers";

/** What the turn tracker hands out once after the user undid an action (from History or Undo this turn). */
const UNDO_NOTE = undoNote({ title: "Set tempo" } as ActionRecord);

class FakeAdapter extends EventEmitter implements ChatAdapter {
  sent: ChatInput[] = [];
  async start() { this.emit("event", { type: "ready", model: "m1" } satisfies ChatEvent); }
  send(i: ChatInput) { this.sent.push(i); }
  interrupt() {}
  answer() {}
  async models() { return []; }
  async setModel() {}
  async setSpeed() { return "applied" as const; }
  reconnected: string[][] = [];
  async reconnectTools(names: string[]) { this.reconnected.push(names); return "done" as const; }
  async kill() {}
  say(e: ChatEvent) { this.emit("event", e); }
}

const spec = (resumeId: string | null): LaunchSpec => ({ file: "x", args: [], env: {}, cwd: "/", files: [], chat: { resumeId, title: "t" } });

function make(logFile = path.join(tmpdir(), "chat-claude.json")) {
  const adapter = new FakeAdapter();
  const session = new ChatSession({ agent: "claude", adapter, logFile, now: () => 1000 });
  return { adapter, session, logFile };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const noChanges = { read: async () => ({ text: "", accept: () => {} }) };
const settledTurns = (note: () => string | null = () => null) => ({ peekUndoNote: note, takeUndoNote: note, settled: async () => {} });
const reply = (a: FakeAdapter, text = "hi") => { a.say({ type: "text", id: "t1", text }); a.say({ type: "turn-end", stopped: false }); };

test("send adds the user message and passes images and file paths", async () => {
  const { adapter, session } = make();
  await session.start(spec(null), {});
  const files = [{ path: "/a/pic.png", kind: "image" as const }, { path: "/a/loop.wav", kind: "audio" as const }];
  expect(session.send("use these", files)).toBe(true);
  const user = session.state.items[0];
  expect(user).toMatchObject({ role: "user", text: "use these", at: 1000, files });
  expect(session.state.working).toBe(true);
  expect(adapter.sent).toEqual([{ text: 'use these\n"/a/loop.wav"', images: ["/a/pic.png"] }]);
});

test("send is refused before ready; while a reply runs messages wait, and go together when it ends", async () => {
  const adapter = new FakeAdapter();
  adapter.start = async () => {};
  const s = new ChatSession({ agent: "opencode", adapter, logFile: path.join(tmpdir(), "l.json") });
  await s.start(spec(null), {});
  expect(s.send("early", [])).toBe(false);
  adapter.say({ type: "ready", model: null });
  expect(s.send("one", [])).toBe(true);
  expect(s.send("two", [{ path: "/a/x.wav", kind: "audio" }])).toBe(true);
  expect(s.send("three", [])).toBe(true);
  expect(s.state.queued.map((q) => [q.text, q.step])).toEqual([["two", false], ["three", false]]);
  expect(adapter.sent.map((i) => i.text)).toEqual(["one"]);
  reply(adapter);
  expect(adapter.sent.map((i) => i.text)).toEqual(["one", 'two\n\nthree\n"/a/x.wav"']);
  expect(s.state.queued).toEqual([]);
  expect(s.state.items.filter((i) => i.role === "user").map((i) => i.text)).toEqual(["one", "two", "three"]);
  expect(s.state.working).toBe(true);
});

/** An assistant that reads a message mid-reply (Claude Code, Codex): it emits "taken" when it does. */
class SteerAdapter extends FakeAdapter {
  steered: [string, ChatInput][] = [];
  calls: string[] = [];
  accept = true;
  giveBack = true;
  steer(id: string, input: ChatInput) { if (!this.accept) return false; this.steered.push([id, input]); return true; }
  /** Set to hold unsteer's answer until released. */
  gate: Promise<void> | null = null;
  async unsteer(id: string) { this.calls.push(`unsteer ${id}`); if (this.gate) await this.gate; return this.giveBack; }
  interrupt() { this.calls.push("interrupt"); }
  async kill() { this.calls.push("kill"); }
}

function steering(agent: AgentId = "codex") {
  const adapter = new SteerAdapter();
  const session = new ChatSession({ agent, adapter, logFile: path.join(tmpdir(), "l.json"), now: () => 1000, steerContext: () => "[Live] now" });
  return { adapter, session };
}
const roles = (s: ChatSession) => s.state.items.map((i) => i.role);

test("an assistant that reads messages mid-reply gets a queued one at once, and it joins the reply when read", async () => {
  const { adapter, session } = steering();
  await session.start(spec(null), {});
  session.send("one", []);
  adapter.say({ type: "text", id: "t1", text: "Working" });
  expect(session.send("also this", [{ path: "/a/pic.png", kind: "image" }])).toBe(true);
  const id = session.state.queued[0].id;
  expect(adapter.steered).toEqual([[id, { text: "[Live] now\n\nalso this", images: ["/a/pic.png"] }]]);
  expect(session.state.queued[0]).toMatchObject({ text: "also this", step: true });
  adapter.emit("taken", id);
  expect(session.state.queued).toEqual([]);
  expect(roles(session)).toEqual(["user", "assistant", "user"]);
  expect(session.state.items[2]).toMatchObject({ id, text: "also this" });
  adapter.say({ type: "text", id: "t2", text: "Sure" });
  reply(adapter);
  expect(roles(session)).toEqual(["user", "assistant", "user", "assistant"]);
  expect(adapter.sent.map((i) => i.text)).toEqual(["one"]); // nothing more to send after the reply
});

test("a handed-over message read after the reply ended starts the next one; messages sent meanwhile join it", async () => {
  const { adapter, session } = steering("claude");
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("two", []);
  const two = session.state.queued[0].id;
  reply(adapter); // Claude Code ends the reply, then runs what it has queued
  expect(session.state.working).toBe(false);
  expect(adapter.sent).toHaveLength(1);
  expect(session.send("three", [])).toBe(true); // waits too, behind "two"
  expect(session.state.queued.map((q) => [q.text, q.step])).toEqual([["two", true], ["three", false]]);
  adapter.emit("taken", two);
  expect(session.state.working).toBe(true);
  expect(adapter.steered.map(([, i]) => i.text)).toEqual(["[Live] now\n\ntwo", "[Live] now\n\nthree"]);
  expect(session.state.queued.map((q) => [q.text, q.step])).toEqual([["three", true]]);
});

test("a message the assistant won't take mid-reply goes when the reply ends (or at once, if it has)", async () => {
  const { adapter, session } = steering();
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("two", []);
  adapter.emit("steer-failed", session.state.queued[0].id);
  expect(session.state.queued[0].step).toBe(false);
  reply(adapter);
  expect(adapter.sent.map((i) => i.text)).toEqual(["one", "two"]);
  reply(adapter);
  session.send("three", []); // idle: sent at once
  session.send("four", []);
  reply(adapter);
  adapter.emit("steer-failed", session.state.queued[0].id);
  expect(adapter.sent.map((i) => i.text)).toEqual(["one", "two", "three", "four"]);
  expect(session.state.queued).toEqual([]);
});

test("Cancel takes a waiting message back, unless the assistant has already read it", async () => {
  const { adapter, session } = steering();
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("handed", []);
  adapter.accept = false;
  session.send("held", []);
  const [handed, held] = session.state.queued.map((q) => q.id);
  expect(await session.unqueue(held)).toBe(true);
  expect(adapter.calls).toEqual([]); // the app had it: nothing to ask
  adapter.giveBack = false;
  expect(await session.unqueue(handed)).toBe(false);
  expect(session.state.queued.map((q) => q.id)).toEqual([handed]);
  adapter.giveBack = true;
  expect(await session.unqueue(handed)).toBe(true);
  expect(session.state.queued).toEqual([]);
  expect(await session.unqueue("nope")).toBe(false);
});

test("Stop takes back what waits first, then stops the reply", async () => {
  const { adapter, session } = steering();
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("handed", []);
  adapter.accept = false;
  session.send("held", []);
  const handed = session.state.queued[0].id;
  await session.interrupt();
  expect(session.state.queued).toEqual([]);
  expect(adapter.calls).toEqual([`unsteer ${handed}`, "interrupt"]);
});

test("Stop and ↑ take everything back as one change, in the order it was sent", async () => {
  for (const how of ["stop", "recall"] as const) {
    const { adapter, session } = steering();
    await session.start(spec(null), {});
    const gone: string[][] = [];
    session.on("event", (_n: number, e: ChatEvent) => { if (e.type === "unqueued") gone.push(e.ids); });
    session.send("one", []);
    session.send("a", []);
    adapter.accept = false;
    session.send("b", []);
    session.send("c", []);
    const ids = session.state.queued.map((q) => q.id);
    await (how === "stop" ? session.interrupt() : session.unqueueAll());
    expect(gone).toEqual([ids]);
    expect(adapter.calls).toEqual(how === "stop" ? [`unsteer ${ids[0]}`, "interrupt"] : [`unsteer ${ids[0]}`]);
  }
});

test("a message never overtakes one the app still holds: both wait for the reply's end, in order", async () => {
  const { adapter, session } = steering();
  await session.start(spec(null), {});
  session.send("one", []);
  adapter.accept = false; // e.g. Codex while the first message still waits for Live
  session.send("a", []);
  adapter.accept = true;
  session.send("b", []);
  expect(session.state.queued.map((q) => q.step)).toEqual([false, false]);
  expect(adapter.steered).toEqual([]);
  reply(adapter);
  expect(adapter.sent.map((i) => i.text)).toEqual(["one", "a\n\nb"]);
});

test("Cancel is offered only for what can still be taken back", async () => {
  const { adapter, session } = steering();
  (adapter as { unsteer?: unknown }).unsteer = undefined; // Codex: no way to take one back
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("handed", []);
  adapter.accept = false;
  session.send("held", []);
  expect(session.state.queued.map((q) => [q.text, q.cancellable])).toEqual([["handed", false], ["held", true]]);
});

test("taking back the message the assistant held sends what the app held after it", async () => {
  const { adapter, session } = steering("claude");
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("a", []);
  reply(adapter); // Claude Code holds "a" and will run it next
  session.send("b", []); // the app holds this one
  expect(await session.unqueue(session.state.queued[0].id)).toBe(true);
  expect(adapter.sent.map((i) => i.text)).toEqual(["one", "b"]);
});

test("Stop: a held message isn't handed over while the take-back is under way", async () => {
  const { adapter, session } = steering("claude");
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("a", []);
  reply(adapter);
  session.send("b", []);
  const [a, b] = session.state.queued.map((q) => q.id);
  let release!: () => void;
  adapter.gate = new Promise<void>((r) => { release = r; });
  adapter.giveBack = false; // Claude Code read "a" meanwhile
  const stopping = session.interrupt();
  adapter.emit("taken", a);
  release();
  await stopping;
  expect(adapter.steered.map(([id]) => id)).toEqual([a]); // "b" never went to Claude Code
  expect(session.state.queued).toEqual([]);
  expect(session.state.items.some((i) => i.id === b)).toBe(false); // back in the box
});

test("closing the chat takes back what the assistant holds before it stops", async () => {
  const { adapter, session } = steering("claude");
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("a", []);
  const a = session.state.queued[0].id;
  await session.kill();
  expect(adapter.calls).toEqual([`unsteer ${a}`, "kill"]);
  expect(session.state.queued).toEqual([]);
});

test("a reply that ends stopped gives waiting messages back instead of sending them", async () => {
  const { adapter, session } = make();
  await session.start(spec(null), {});
  session.send("one", []);
  session.send("two", []);
  adapter.say({ type: "turn-end", stopped: true });
  expect(session.state.queued).toEqual([]);
  expect(adapter.sent).toHaveLength(1);
});

test("what waits is dropped when the assistant exits or the chat closes", async () => {
  const a = make();
  await a.session.start(spec(null), {});
  a.session.send("one", []);
  a.session.send("two", []);
  a.adapter.emit("exit", { code: 1 });
  expect(a.session.state.queued).toEqual([]);
  const b = make();
  await b.session.start(spec(null), {});
  b.session.send("one", []);
  b.session.send("two", []);
  await b.session.kill();
  expect(b.session.state.queued).toEqual([]);
});

test("the transcript is saved at turn end and loaded only for the same chat id", async () => {
  const a = make();
  await a.session.start(spec("chat-1"), {});
  a.session.send("hello", []);
  reply(a.adapter, "hey");
  const saved = JSON.parse(fs.readFileSync(a.logFile, "utf8"));
  expect(saved.chatId).toBe("chat-1");
  expect(saved.items).toHaveLength(2);
  if (!WIN) expect(fs.statSync(a.logFile).mode & 0o777).toBe(0o600); // Windows has no POSIX modes

  const same = make(a.logFile);
  await same.session.start(spec("chat-1"), {});
  expect(same.session.state.items).toHaveLength(2);
  expect(same.session.state.working).toBe(false);

  const other = make(a.logFile);
  await other.session.start(spec("chat-2"), {});
  expect(other.session.state.items).toEqual([]);
  const fresh = make(a.logFile);
  await fresh.session.start(spec(null), {});
  expect(fresh.session.state.items).toEqual([]);
});

test("a chat id from the adapter names the saved transcript", async () => {
  const { adapter, session, logFile } = make();
  const ids: string[] = [];
  session.on("chat-id", (id: string) => ids.push(id));
  await session.start(spec(null), {});
  adapter.emit("chat-id", "new-id");
  session.send("q", []);
  reply(adapter);
  expect(ids).toEqual(["new-id"]);
  expect(JSON.parse(fs.readFileSync(logFile, "utf8")).chatId).toBe("new-id");
});

test("snapshot plus later events rebuild the same state", async () => {
  const { adapter, session } = make();
  const seen: [number, ChatEvent][] = [];
  session.on("event", (n: number, e: ChatEvent) => seen.push([n, e]));
  await session.start(spec(null), {});
  session.send("a", []);
  const snap = session.snapshot();
  adapter.say({ type: "text", id: "t1", delta: "he" });
  adapter.say({ type: "text", id: "t1", delta: "llo" });
  adapter.say({ type: "turn-end", stopped: false });
  let rebuilt = snap.state;
  for (const [n, e] of seen) if (n > snap.seq) rebuilt = applyChatEvent(rebuilt, e);
  expect(rebuilt).toEqual(session.state);
  expect(session.snapshot().seq).toBe(seen.at(-1)![0]);
});

test("permissions and turn ends are announced; exit saves and is passed on", async () => {
  const { adapter, session, logFile } = make();
  const got: unknown[] = [];
  session.on("permission", (p) => got.push(p));
  session.on("turn-end", (t) => got.push(t));
  session.on("exit", (x) => got.push(x));
  await session.start(spec("c"), {});
  session.send("q", []);
  adapter.say({ type: "permission", id: "p1", title: "Delete it", detail: "", canAlways: false });
  adapter.say({ type: "turn-end", stopped: true });
  adapter.emit("exit", { code: 1 });
  expect(got).toEqual([{ id: "p1", title: "Delete it" }, { stopped: true, turn: null }, { code: 1 }]); // no work folder: no records
  expect(fs.existsSync(logFile)).toBe(true);
});

test("only images the model can read go as images; other images go as paths", async () => {
  const { adapter, session } = make();
  await session.start(spec(null), {});
  session.send("look", [{ path: "/a/p.png", kind: "image" }, { path: "/a/p.heic", kind: "image" }, { path: "/a/s.TIFF", kind: "image" }]);
  expect(adapter.sent).toEqual([{ text: 'look\n"/a/p.heic" "/a/s.TIFF"', images: ["/a/p.png"] }]);
});

const part = (s: ChatSession | { items: { parts: { id: string }[] }[] }, id: string) =>
  ("state" in s ? s.state.items : s.items).flatMap((i) => i.parts).find((p) => p.id === id) as any;

test("a chat closed mid-reply is saved with the reply stopped, and kill waits for the assistant to exit", async () => {
  const { adapter, session, logFile } = make();
  let exited!: () => void;
  adapter.kill = () => new Promise<void>((r) => { exited = r; });
  await session.start(spec("c-kill"), {});
  session.send("q", []);
  adapter.say({ type: "tool", id: "t1", name: "Bash", status: "running" });
  adapter.say({ type: "permission", id: "p1", title: "Allow: Run a command", detail: "ls", canAlways: true });
  let done = false;
  const killed = session.kill().then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 20));
  expect(done).toBe(false);
  exited();
  await killed;
  const saved = JSON.parse(fs.readFileSync(logFile, "utf8"));
  expect(part(saved, "t1").status).toBe("stopped");
  expect(part(saved, "p1").status).toBe("expired");
  expect(saved.items.at(-1).parts.at(-1).kind).toBe("stopped");
  const again = make(logFile);
  await again.session.start(spec("c-kill"), {});
  expect(again.session.state.working).toBe(false);
  expect(again.session.state.items).toEqual(saved.items);
});

test("an assistant that exits mid-reply is saved with the reply stopped, and the chat says it stopped", async () => {
  const { adapter, session, logFile } = make();
  const order: string[] = [];
  session.on("event", (_n: number, e: ChatEvent) => order.push(e.type));
  session.on("exit", () => order.push("exit"));
  await session.start(spec("c-exit"), {});
  session.send("q", []);
  adapter.say({ type: "text", id: "x1", text: "partial" });
  adapter.say({ type: "tool", id: "t1", name: "Bash", status: "running" });
  adapter.emit("exit", { code: 1 });
  const saved = JSON.parse(fs.readFileSync(logFile, "utf8"));
  expect(saved.items.at(-1).parts[0]).toMatchObject({ kind: "text", text: "partial" });
  expect(part(saved, "t1").status).toBe("stopped");
  expect(session.state).toMatchObject({ working: false, ready: false, exited: true });
  expect(order.slice(-2)).toEqual(["exited", "exit"]);
  expect(session.send("again", [])).toBe(false);
});

test("a transcript saved mid-reply reopens with nothing running or waiting", async () => {
  const logFile = path.join(tmpdir(), "chat-claude.json");
  fs.writeFileSync(logFile, JSON.stringify({ chatId: "c-old", items: [
    { id: "u1", role: "user", at: 1, text: "q", files: [], parts: [] },
    { id: "a-u1", role: "assistant", at: 2, text: "", files: [], parts: [
      { kind: "tool", id: "t1", name: "Bash", title: "Run a command", detail: "ls", status: "running", output: "" },
      { kind: "permission", id: "p1", title: "Allow: Run a command", detail: "ls", status: "pending", canAlways: true },
      { kind: "tool", id: "t2", name: "Bash", title: "Run a command", detail: "pwd", status: "done", output: "/" }] }] }));
  const { session } = make(logFile);
  await session.start(spec("c-old"), {});
  expect(session.state.items[1].parts.map((p: any) => p.status)).toEqual(["stopped", "expired", "done"]);
  expect(session.state.working).toBe(false);
  expect(session.send("next", [])).toBe(true);
});


test("a process that dies before it is ready (a failed start) doesn't say the assistant stopped", async () => {
  const adapter = new FakeAdapter();
  adapter.start = async () => { adapter.emit("exit", { code: 2 }); throw new Error("boom"); };
  const s = new ChatSession({ agent: "codex", adapter, logFile: path.join(tmpdir(), "l.json") });
  const seen: string[] = [];
  s.on("event", (_n: number, e: ChatEvent) => seen.push(e.type));
  await expect(s.start(spec(null), {})).rejects.toThrow("boom");
  expect(seen).toEqual([]);
  expect(s.state.exited).toBe(false);
});

test("codex and opencode chat messages carry the Live context and the undo note once; the transcript shows only the user's text", async () => {
  const state: LiveState = { connected: true, name: "Sunrise", tempo: 120, playing: false, signature: [4, 4],
    selected_track: { index: 1, name: "Bass", kind: "midi" } };
  for (const agent of ["codex", "opencode"] as const) {
    let note: string | null = UNDO_NOTE; // what TurnTracker hands out once after an undo
    const asked: AgentId[] = [];
    const turns = { peekUndoNote: () => note, takeUndoNote: (a: AgentId) => { asked.push(a); const n = note; note = null; return n; },
      settled: async () => {} };
    const adapter = new FakeAdapter();
    const session = new ChatSession({ agent, adapter, logFile: path.join(tmpdir(), "l.json"), context: chatContextFor(agent, { state }, turns, noChanges) });
    await session.start(spec(null), {});
    const line = liveContextText(state);
    expect(line).toMatch(/^\[Live\] Set "Sunrise" · 120 BPM · stopped · selected track: Bass/);
    session.send("make it louder", [{ path: "/a/loop.wav", kind: "audio" }]);
    await flush();
    reply(adapter);
    state.tempo = 124;
    session.send("again", []);
    await flush();
    reply(adapter);
    expect(adapter.sent.map((i) => i.text)).toEqual([
      `${line}\n${UNDO_NOTE}\n\nmake it louder\n"/a/loop.wav"`,
      `${liveContextText(state)}\n\nagain`,
    ]);
    expect(adapter.sent[1].text).toContain("124 BPM"); // read when sent, not when the chat started
    expect(asked).toEqual([agent]); // taken once, when the message carrying it went
    const users = session.state.items.filter((i) => i.role === "user");
    expect(users.map((u) => u.text)).toEqual(["make it louder", "again"]);
    state.tempo = 120;
  }
  // Claude Code gets the same text from its UserPromptSubmit hook: nothing is added to what it's sent.
  expect(chatContextFor("claude", { state }, settledTurns(() => UNDO_NOTE), noChanges)).toBeUndefined();
});

test("the producer's changes in Live go with the message, after the [Live] line, read when it is sent", async () => {
  const state: LiveState = { connected: true, name: "S", tempo: 120, playing: false, signature: [4, 4] };
  let block = "Since your last reply, the producer changed this in Live:\n- Tempo 118 → 120 BPM";
  const mirror = { read: async () => ({ text: block, accept: () => { block = ""; } }) };
  const adapter = new FakeAdapter();
  const session = new ChatSession({ agent: "codex", adapter, logFile: path.join(tmpdir(), "l.json"),
    context: chatContextFor("codex", { state }, settledTurns(), mirror) });
  await session.start(spec(null), {});
  session.send("hi", []);
  await flush();
  reply(adapter);
  session.send("again", []);
  await flush();
  expect(adapter.sent.map((i) => i.text)).toEqual([
    `${liveContextText(state)}\nSince your last reply, the producer changed this in Live:\n- Tempo 118 → 120 BPM\n\nhi`,
    `${liveContextText(state)}\n\nagain`,
  ]);
});

test("the message waits for the last turn's end (and its mark) before Live is asked what changed", async () => {
  const state: LiveState = { connected: true, name: "S", tempo: 120, playing: false, signature: [4, 4] };
  const order: string[] = [];
  let release!: () => void;
  const turns = { peekUndoNote: () => null, takeUndoNote: () => null,
    settled: () => new Promise<void>((r) => { release = () => { order.push("settled"); r(); }; }) };
  const mirror = { read: async () => { order.push("changes"); return { text: "", accept: () => {} }; } };
  const pending = chatContextFor("codex", { state }, turns, mirror)!();
  await flush();
  expect(order).toEqual([]);
  release();
  await pending;
  expect(order).toEqual(["settled", "changes"]);
});

test("Stop while a message waits for Live keeps the undo note and the changes for the next message", async () => {
  const state: LiveState = { connected: true, name: "S", tempo: 120, playing: false, signature: [4, 4] };
  let note: string | null = UNDO_NOTE;
  const turns = { peekUndoNote: () => note, takeUndoNote: () => { const n = note; note = null; return n; }, settled: async () => {} };
  let accepted = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const mirror = { read: async () => { await gate; return { text: "Since your last reply, the producer changed this in Live:\n- Tempo 118 → 120 BPM", accept: () => { accepted++; } }; } };
  const adapter = new FakeAdapter();
  const session = new ChatSession({ agent: "codex", adapter, logFile: path.join(tmpdir(), "l.json"),
    context: chatContextFor("codex", { state }, turns, mirror) });
  await session.start(spec(null), {});
  session.send("hi", []);
  session.interrupt();
  release();
  await flush();
  expect(adapter.sent).toHaveLength(0);
  expect(note).toBe(UNDO_NOTE); // still there for the next message
  expect(accepted).toBe(0); // Live keeps the baseline: the changes come again
  session.send("again", []);
  await flush();
  expect(adapter.sent[0].text).toContain(UNDO_NOTE);
  expect(adapter.sent[0].text).toContain("Tempo 118 → 120 BPM");
  expect(note).toBeNull();
  expect(accepted).toBe(1);
});

test("Stop while the message waits for Live: nothing is sent, and the reply ends as stopped", async () => {
  let release!: (s: string) => void;
  const adapter = new FakeAdapter();
  let interrupts = 0;
  adapter.interrupt = () => { interrupts++; };
  const session = new ChatSession({ agent: "codex", adapter, logFile: path.join(tmpdir(), "l.json"),
    context: () => new Promise<string>((r) => { release = r; }) });
  await session.start(spec(null), {});
  expect(session.send("hi", [])).toBe(true);
  expect(session.state.working).toBe(true);
  session.interrupt();
  release("[Live] x");
  await flush();
  expect(adapter.sent).toHaveLength(0);
  expect(interrupts).toBe(0); // nothing had started on the assistant's side
  expect(session.state.working).toBe(false);
  const last = session.state.items.at(-1)!;
  expect(last.role === "assistant" && last.parts.some((p) => p.kind === "stopped")).toBe(true);
  expect(session.send("again", [])).toBe(true); // ready for the next message
});

test("the adapter's tool servers pass through, and Reconnect goes to the adapter", async () => {
  const { adapter, session } = make();
  const seen: unknown[] = [];
  session.on("tools", (t) => seen.push(t));
  await session.start(spec(null), {});
  adapter.emit("tools", [{ name: "audial-live", ok: false, error: "timed out" }]);
  expect(seen).toEqual([[{ name: "audial-live", ok: false, error: "timed out" }]]);
  expect(await session.reconnectTools(["audial-live"])).toBe("done");
  expect(adapter.reconnected).toEqual([["audial-live"]]);
});

test("Claude Code's prompt hook: a message read mid-reply carries the reply's prompt_id; a new reply has its own", () => {
  const ids = new PromptIds();
  expect(ids.midReply({ prompt_id: "p1", prompt: "make a beat" })).toBe(false);
  expect(ids.midReply({ prompt_id: "p1", prompt: "use the 808" })).toBe(true); // read mid-reply
  expect(ids.midReply({ prompt_id: "p2", prompt: "next" })).toBe(false);
  expect(ids.midReply({ prompt: "no id (an older Claude Code)" })).toBe(false);
  expect(ids.midReply({ prompt: "still none" })).toBe(false);
  expect(ids.midReply(null)).toBe(false);
});

test("the app's gate answers Audial's jobs itself, or shows the free-run offer; turning it down tells the assistant why", async () => {
  const adapter = new FakeAdapter();
  const answers: [string, string, string | undefined][] = [];
  Object.assign(adapter, { answer: (id: string, d: string, reason?: string) => { answers.push([id, d, reason]); } });
  const offer = { line: "Audial's AI Stem Splitter can do this better.", remaining: 4 };
  const gate = (tool: string | undefined) =>
    tool === "mcp__audial__stem_split" ? { do: "offer" as const, audial: offer, declined: "Not run: the user chose to do this without Audial." }
      : tool === "mcp__audial__master" ? { do: "deny" as const, message: "Not run: no plan." }
        : tool === "mcp__audial__analyze" ? { do: "allow" as const } : { do: "pass" as const };
  const s = new ChatSession({ agent: "claude", adapter, logFile: path.join(tmpdir(), "gate.json"), gate });
  const asked: unknown[] = [];
  s.on("permission", (p) => asked.push(p));
  await s.start(spec(null), {});
  s.send("go", []);
  adapter.say({ type: "permission", id: "a", title: "Allow: Analyze", detail: "", canAlways: true, tool: "mcp__audial__analyze" });
  adapter.say({ type: "permission", id: "m", title: "Allow: Master", detail: "", canAlways: true, tool: "mcp__audial__master" });
  expect(answers).toEqual([["a", "once", undefined], ["m", "deny", "Not run: no plan."]]);
  expect(asked).toEqual([]); // nothing for the user to answer: no card, no notification
  adapter.say({ type: "permission", id: "s", title: "Allow: Stem split", detail: "", canAlways: true, tool: "mcp__audial__stem_split" });
  const card = s.state.items.at(-1)!.parts.find((p) => p.kind === "permission");
  expect(card).toMatchObject({ id: "s", status: "pending", canAlways: false, audial: offer });
  expect(asked).toEqual([{ id: "s", title: "Allow: Stem split" }]);
  s.answer("s", "deny");
  expect(answers.at(-1)).toEqual(["s", "deny", "Not run: the user chose to do this without Audial."]);
  adapter.say({ type: "permission", id: "b", title: "Allow: Run a command", detail: "ls", canAlways: true, tool: "Bash" });
  s.answer("b", "deny");
  expect(answers.at(-1)).toEqual(["b", "deny", undefined]); // the usual card: the CLI's own "The user clicked Deny."
});

test("an Audial job's card says it uses credits; other cards don't", async () => {
  const adapter = new FakeAdapter();
  const gate = (tool: string | undefined) => (tool === "mcp__audial__mashup" ? { do: "pass" as const, credits: true } : { do: "pass" as const });
  const s = new ChatSession({ agent: "claude", adapter, logFile: path.join(tmpdir(), "credits.json"), gate });
  await s.start(spec(null), {});
  s.send("go", []);
  adapter.say({ type: "permission", id: "m", title: "Allow: Mashup", detail: "{}", canAlways: true, tool: "mcp__audial__mashup" });
  adapter.say({ type: "permission", id: "b", title: "Allow: Run a command", detail: "ls", canAlways: true, tool: "Bash" });
  const cards = s.state.items.at(-1)!.parts.filter((p) => p.kind === "permission");
  expect(cards.map((p) => [p.id, p.kind === "permission" && p.credits === true])).toEqual([["m", true], ["b", false]]);
});

test("an Audial job that uses credits has no Always: each call shows its card, whichever assistant runs it", async () => {
  const adapter = new FakeAdapter();
  const answers: [string, string, string | undefined][] = [];
  Object.assign(adapter, { answer: (id: string, d: string, r?: string) => { answers.push([id, d, r]); } });
  const gate = (tool: string | undefined) => (tool === "mcp__audial__mashup" ? { do: "pass" as const, credits: true } : { do: "pass" as const });
  const s = new ChatSession({ agent: "claude", adapter, logFile: path.join(tmpdir(), "always.json"), gate });
  await s.start(spec(null), {});
  s.send("go", []);
  adapter.say({ type: "permission", id: "m", title: "Allow: Mashup", detail: "{}", canAlways: true, tool: "mcp__audial__mashup" });
  adapter.say({ type: "permission", id: "b", title: "Allow: Run a command", detail: "ls", canAlways: true, tool: "Bash" });
  const cards = s.state.items.at(-1)!.parts.filter((p) => p.kind === "permission");
  expect(cards.map((p) => [p.id, p.kind === "permission" && p.canAlways])).toEqual([["m", false], ["b", true]]);
  // An "always" that reaches it anyway goes to the assistant as "once", so the next call asks again.
  s.answer("m", "always");
  s.answer("b", "always");
  expect(answers).toEqual([["m", "once", undefined], ["b", "always", undefined]]);
});

test("after a failed step, a paid job in a turn the user asked to stop on errors is refused; cleanup still asks as usual", async () => {
  // P06a: the binary .aiff Read failed (#5), then a paid split ran (#6), although the user said to stop on any error
  const { stopGate } = await import("../../src/main/audial/gate");
  const adapter = new FakeAdapter();
  const answers: [string, string, string | undefined][] = [];
  Object.assign(adapter, { answer: (id: string, d: string, reason?: string) => { answers.push([id, d, reason]); } });
  const gate = (tool: string | undefined, turn?: Parameters<typeof stopGate>[0]) => {
    if (!tool?.startsWith("mcp__audial__")) return { do: "pass" as const };
    const stop = stopGate(turn);
    return stop ? { do: "deny" as const, message: stop } : { do: "allow" as const };
  };
  const s = new ChatSession({ agent: "claude", adapter, logFile: path.join(tmpdir(), "stop.json"), gate });
  const asked: unknown[] = [];
  s.on("permission", (p) => asked.push(p));
  await s.start(spec(null), {});
  s.send("Split stems once on the .aiff. Stop on any error and report the exact failure.", []);
  adapter.say({ type: "tool", id: "r", name: "Read", title: "Read a file", status: "error", output: "This tool cannot read binary files." });
  adapter.say({ type: "permission", id: "p1", title: "Allow: Stem split", detail: "", canAlways: true, tool: "mcp__audial__stem_split" });
  expect(answers).toHaveLength(1);
  expect(answers[0][0]).toBe("p1");
  expect(answers[0][1]).toBe("deny");
  expect(answers[0][2]).toContain("Read a file: This tool cannot read binary files.");
  // cleanup in Live is the usual card, for the user to answer
  adapter.say({ type: "permission", id: "p2", title: "Allow: Delete tracks", detail: "", canAlways: true, tool: "mcp__audial-live__delete_tracks" });
  expect(asked).toEqual([{ id: "p2", title: "Allow: Delete tracks" }]);
  s.answer("p2", "once");
  adapter.say({ type: "turn-end", stopped: false });
  // the next turn starts afresh
  s.send("OK, use the .aif instead and split it.", []);
  adapter.say({ type: "permission", id: "p3", title: "Allow: Stem split", detail: "", canAlways: true, tool: "mcp__audial__stem_split" });
  expect(answers.at(-1)).toEqual(["p3", "once", undefined]);
  adapter.say({ type: "turn-end", stopped: false });
  // no stop condition: a failure doesn't hold the job back
  s.send("Split the stems of the .aiff.", []);
  adapter.say({ type: "tool", id: "r2", name: "Read", title: "Read a file", status: "error", output: "binary" });
  adapter.say({ type: "permission", id: "p4", title: "Allow: Stem split", detail: "", canAlways: true, tool: "mcp__audial__stem_split" });
  expect(answers.at(-1)).toEqual(["p4", "once", undefined]);
});

// The gate's view of the turn: kept by the session, not read off the chat's items (which drop the oldest past 300)
function stopSession() {
  return import("../../src/main/audial/gate").then(({ stopGate }) => {
    const adapter = new FakeAdapter();
    const answers: [string, string, string | undefined][] = [];
    let steerOk = true;
    Object.assign(adapter, {
      answer: (id: string, d: string, reason?: string) => { answers.push([id, d, reason]); },
      steer: () => steerOk,
    });
    const gate = (tool: string | undefined, turn?: Parameters<typeof stopGate>[0]) => {
      if (tool === "mcp__audial__master") return { do: "deny" as const, message: "Not run: no plan." };
      if (!tool?.startsWith("mcp__audial__")) return { do: "pass" as const };
      const stop = stopGate(turn);
      return stop ? { do: "deny" as const, message: stop } : { do: "allow" as const };
    };
    const s = new ChatSession({ agent: "claude", adapter, logFile: path.join(tmpdir(), `stop-${Math.random()}.json`), gate });
    const split = (id: string) => adapter.say({ type: "permission", id, title: "Allow: Stem split", detail: "", canAlways: true, tool: "mcp__audial__stem_split" });
    return { adapter, s, answers, split, noSteer: () => { steerOk = false; } };
  });
}

test("the stop still holds in a long chat (the chat keeps only its last 300 items)", async () => {
  const { adapter, s, answers, split } = await stopSession();
  await s.start(spec(null), {});
  for (let i = 0; i < 160; i++) { s.send(`turn ${i}`, []); reply(adapter); }
  s.send("Split the stems. Stop on any error and report the exact failure.", []);
  adapter.say({ type: "tool", id: "r", name: "Read", title: "Read a file", status: "error", output: "This tool cannot read binary files." });
  split("p1");
  expect(answers.at(-1)?.[1]).toBe("deny");
  expect(answers.at(-1)?.[2]).toContain("Read a file: This tool cannot read binary files.");
});

test("a call the user denied, or the app refused, is not an earlier failure", async () => {
  const { adapter, s, answers, split } = await stopSession();
  await s.start(spec(null), {});
  s.send("Tidy the set and split the stems. Stop on any error.", []);
  // Claude Code returns a denied call as an error result for the same tool call
  adapter.say({ type: "permission", id: "b", title: "Allow: Run a command", detail: "rm x", canAlways: true, tool: "Bash", toolId: "tu-b" });
  s.answer("b", "deny");
  adapter.say({ type: "tool", id: "tu-b", name: "Bash", title: "Run a command", status: "error", output: "The user clicked Deny." });
  adapter.say({ type: "permission", id: "m", title: "Allow: Master", detail: "", canAlways: true, tool: "mcp__audial__master", toolId: "tu-m" });
  adapter.say({ type: "tool", id: "tu-m", name: "mcp__audial__master", title: "Master", status: "error", output: "Not run: no plan." });
  // an adapter that gives no call id: the next error of that tool is the denial
  adapter.say({ type: "permission", id: "c", title: "Allow: Delete tracks", detail: "", canAlways: true, tool: "audial-live/delete_tracks" });
  s.answer("c", "deny");
  adapter.say({ type: "tool", id: "tu-c", name: "mcp__audial-live__delete_tracks", title: "Delete tracks", status: "error", output: "user cancelled" });
  split("p1");
  expect(answers.at(-1)).toEqual(["p1", "once", undefined]);
  // a real failure after them still counts
  adapter.say({ type: "tool", id: "tu-r", name: "Read", title: "Read a file", status: "error", output: "binary" });
  split("p2");
  expect(answers.at(-1)?.[1]).toBe("deny");
});

test("a message read after the reply ended starts a new turn; one read mid-reply can take the stop back", async () => {
  const { adapter, s, answers, split } = await stopSession();
  await s.start(spec(null), {});
  s.send("Split the stems. Stop on any error.", []);
  adapter.say({ type: "tool", id: "r", name: "Read", title: "Read a file", status: "error", output: "binary" });
  s.send("OK, go ahead with the split anyway.", []); // handed over mid-reply
  adapter.emit("taken", (s as unknown as { queue: { id: string }[] }).queue[0].id);
  split("p1");
  expect(answers.at(-1)).toEqual(["p1", "once", undefined]);
  adapter.say({ type: "turn-end", stopped: false });
  // the same instruction again, then a message handed over during the reply and read only after it ended
  s.send("Split the other file. Stop on any error.", []);
  adapter.say({ type: "tool", id: "r2", name: "Read", title: "Read a file", status: "error", output: "binary" });
  split("p2");
  expect(answers.at(-1)?.[1]).toBe("deny");
  s.send("Use the .aif instead and split that.", []);
  const id = (s as unknown as { queue: { id: string }[] }).queue[0].id;
  adapter.say({ type: "turn-end", stopped: false });
  adapter.emit("taken", id); // Claude Code starts the next reply for it
  split("p3");
  expect(answers.at(-1)).toEqual(["p3", "once", undefined]);
});

/** A set's work folder and its history, with the chat recording what the assistant's own tools change there. With
 * `viaLink`, the app names the folder through a symbolic link (the tool server names files by their real place). */
function withFolder(opts: { viaLink?: boolean; adapter?: FakeAdapter } = {}) {
  process.env.AUDIAL_TEST_HOME = tmpdir();
  const top = tmpdir();
  fs.mkdirSync(path.join(top, "real", "work"), { recursive: true });
  const real = path.join(top, "real", "work");
  if (opts.viaLink) fs.symlinkSync(path.join(top, "real"), path.join(top, "link"));
  const work = opts.viaLink ? path.join(top, "link", "work") : real;
  const store = new UndoStore(path.join(top, "undo"));
  const logs: string[] = [];
  let changed = 0;
  const steps = new FolderSteps({ dir: work, store, baseDir: path.join(top, "undo", "baseline"), log: (l) => logs.push(l), changed: () => changed++ });
  const adapter = opts.adapter ?? new FakeAdapter();
  const session = new ChatSession({ agent: "claude", adapter, logFile: path.join(top, "chat.json"), now: () => 1000, steps });
  return { top, real, work, store, steps, adapter, session, logs, changed: () => changed };
}
/** A tool call that does `act` while it runs. */
const call = (a: FakeAdapter, id: string, name: string, title: string, detail: string, act?: () => void) => {
  a.say({ type: "tool", id, name, title, status: "running" });
  a.say({ type: "tool", id, detail });
  act?.();
  a.say({ type: "tool", id, status: "done", output: "" });
};

test("a command that wrote in the work folder becomes one action", async () => {
  const { work, store, adapter, session, changed } = withFolder();
  fs.writeFileSync(path.join(work, "loop.wav"), "the producer's"); // before the message: not the assistant's
  await session.start(spec(null), {});
  session.send("bounce the mix", []);
  const turn = session.state.items[0].id;
  call(adapter, "b1", "Bash", "Run a command", "python3 mix.py\n  --out mix.wav", () => fs.writeFileSync(path.join(work, "mix.wav"), "audio"));
  const recs = store.list();
  expect(recs).toHaveLength(1);
  const rec = recs[0];
  expect(rec.source).toBe("claude");
  expect(rec.tool).toBe("Bash");
  expect(rec.title.startsWith("Run a command")).toBe(true);
  expect(rec.title).toBe("Run a command: python3 mix.py --out mix.wav");
  expect(rec.turn).toBe(turn);
  expect(rec.files.map((f) => f.path)).toEqual([path.join(work, "mix.wav")]);
  expect(changed()).toBe(1); // History is told
  // A long command is clipped; a tool that changed nothing, and the turn's end, add nothing.
  call(adapter, "b2", "Bash", "Run a command", `sox ${"in.wav ".repeat(40)}out.wav`, () => fs.writeFileSync(path.join(work, "out.wav"), "o"));
  const long = store.list().find((r) => r.files.some((f) => f.path.endsWith("out.wav")))!;
  expect(long.title).toHaveLength(120);
  expect(long.title.endsWith("…")).toBe(true);
  call(adapter, "r1", "Read", "Read a file", path.join(work, "loop.wav"));
  const ends: unknown[] = [];
  session.on("turn-end", (e) => ends.push(e));
  reply(adapter);
  expect(store.list()).toHaveLength(2);
  // The turn's end names the turn its records carry, so Undo this turn finds them.
  expect(ends).toEqual([{ stopped: false, turn }]);
  expect(session.state.items.flatMap((i) => i.parts).some((p) => p.kind === "error")).toBe(false);
});

test("an export Assist's tool already recorded isn't recorded twice", async () => {
  const { real, work, store, steps, adapter, session } = withFolder({ viaLink: true });
  await session.start(spec(null), {});
  session.send("export the mix", []);
  // Assist's tool writes the export and its own record, naming the file by its real place (Python's resolve: on
  // Windows the long names, not RUNNER~1).
  let assistId = "";
  call(adapter, "x1", "mcp__audial-live__export_audio", "Export audio", "{}", () => {
    const p = path.join(fs.realpathSync.native(real), "exports", "mix.wav");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "audio");
    assistId = store.newId();
    store.write({ v: 1, id: assistId, at: Date.now(), status: "done", source: "audial-live", tool: "export_audio", title: "Export audio",
      turn: null, call: 1, files: [{ path: p, before: { exists: false }, after: stateOf(p) }], live: [] });
  });
  expect(store.list().map((r) => r.id)).toEqual([assistId]); // Assist's own tool: nothing more recorded after it
  steps.absorbRecord(assistId); // its end event's undo id, from the hub
  call(adapter, "b1", "Bash", "Run a command", "ls exports; echo ok > notes.txt", () => fs.writeFileSync(path.join(work, "notes.txt"), "ok"));
  reply(adapter);
  expect(store.list()).toHaveLength(2);
  const own = store.list().filter((r) => r.source === "claude");
  expect(own.map((r) => r.files.map((f) => f.path))).toEqual([[path.join(work, "notes.txt")]]);
  // Once that step is recorded, the assistant's own later change to the export is an action of its own.
  session.send("make it louder", []);
  call(adapter, "b2", "Bash", "Run a command", "sox mix.wav", () => fs.writeFileSync(path.join(work, "exports", "mix.wav"), "louder"));
  expect(store.list().filter((r) => r.files.some((f) => f.path === path.join(work, "exports", "mix.wav"))).map((r) => r.source)).toEqual(["claude"]);
});

test("a step that can't be recorded says so in the chat once; the steps after it are still recorded", async () => {
  const { top, work, store, adapter, session, logs } = withFolder();
  const a = path.join(work, "a.txt");
  fs.writeFileSync(a, "1");
  await session.start(spec(null), {});
  session.send("go", []);
  const errors = () => session.state.items.flatMap((i) => i.parts).filter((p) => p.kind === "error");
  fs.rmSync(path.join(top, "undo", "baseline"), { recursive: true, force: true }); // the copy to compare with is gone
  expect(() => call(adapter, "b1", "Bash", "Run a command", "echo 22 > a.txt", () => fs.writeFileSync(a, "22"))).not.toThrow();
  expect(errors()).toEqual([expect.objectContaining({ kind: "error", text: NOT_RECORDED })]);
  expect(store.list()).toEqual([]);
  expect(logs.join("\n")).toMatch(/baseline copy/); // the full reason, for a problem report
  call(adapter, "b2", "Bash", "Run a command", "echo hi > b.txt", () => fs.writeFileSync(path.join(work, "b.txt"), "hi"));
  expect(store.list().map((r) => r.files.map((f) => path.basename(f.path)))).toEqual([["b.txt"]]);
  fs.rmSync(path.join(top, "undo", "baseline"), { recursive: true, force: true });
  call(adapter, "b3", "Bash", "Run a command", "echo 333 > a.txt", () => fs.writeFileSync(a, "333"));
  expect(errors()).toHaveLength(1); // said once in a reply
  reply(adapter);
  expect(errors()).toHaveLength(1);
});

test("an Assist tool that ends after a message read mid-reply is still Assist's", async () => {
  const { work, store, adapter, session } = withFolder({ adapter: new SteerAdapter() });
  await session.start(spec(null), {});
  session.send("export it", []);
  adapter.say({ type: "tool", id: "x1", name: "mcp__audial-live__export_audio", title: "Export audio", status: "running" });
  session.send("and the stems", []);
  adapter.emit("taken", session.state.queued[0].id); // read mid-reply: its message comes after the running row
  fs.writeFileSync(path.join(work, "mix.wav"), "audio"); // Assist's tool keeps its own record
  adapter.say({ type: "tool", id: "x1", status: "done", output: "" });
  expect(store.list()).toEqual([]);
  call(adapter, "b1", "Bash", "Run a command", "ls", () => fs.writeFileSync(path.join(work, "list.txt"), "mix.wav"));
  expect(store.list().map((r) => r.tool)).toEqual(["Bash"]);
});

test("an assistant that exits mid-reply has what it changed recorded", async () => {
  const { work, store, adapter, session } = withFolder();
  await session.start(spec(null), {});
  session.send("render it", []);
  fs.writeFileSync(path.join(work, "half.wav"), "x"); // its command was still running
  adapter.emit("exit", { code: 1 });
  expect(store.list().map((r) => [r.source, r.title, r.files.map((f) => path.basename(f.path))]))
    .toEqual([["claude", "Changes made during the reply", ["half.wav"]]]);
  expect(session.cutOff).toBe(store.list()[0].turn); // the reply it cut off, for its turn's Undo
});

test("the assistant's in-place edit of a file Assist's tool just wrote is recorded against Assist's bytes", async () => {
  const { work, store, steps, adapter, session } = withFolder();
  await session.start(spec(null), {});
  session.send("export it, then make it louder", []);
  const p = path.join(work, "mix.wav");
  let assistId = "";
  call(adapter, "x1", "mcp__audial-live__export_audio", "Export audio", "{}", () => {
    fs.writeFileSync(p, "assist's export");
    assistId = store.newId();
    store.write({ v: 1, id: assistId, at: Date.now(), status: "done", source: "audial-live", tool: "export_audio", title: "Export audio",
      turn: null, call: 1, files: [{ path: p, before: { exists: false }, after: stateOf(p) }], live: [] });
  });
  steps.absorbRecord(assistId);
  call(adapter, "b1", "Bash", "Run a command", "sox mix.wav --in-place", () => fs.writeFileSync(p, "louder"));
  const own = store.list().filter((r) => r.source === "claude");
  expect(own).toHaveLength(1);
  expect(own[0].files.map((f) => f.path)).toEqual([p]);
  expect(fs.readFileSync(store.copyPath(own[0].files[0].before.copy), "utf8")).toBe("assist's export");
  reply(adapter);
  expect(store.list()).toHaveLength(2);
});
