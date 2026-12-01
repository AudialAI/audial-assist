import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { expect, test } from "vitest";
import { ChatSession } from "../../src/main/chat/session";
import type { ChatAdapter } from "../../src/main/chat/adapter";
import { applyChatEvent, type ChatEvent, type ChatInput } from "../../src/shared/chat";
import type { AgentId, LaunchSpec, LiveState } from "../../src/shared/types";
import { chatContextFor, liveContextText } from "../../src/main/hub/context";
import { UNDO_NOTE } from "../../src/main/hub/turns";
import { tmpdir, WIN } from "./helpers";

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

test("send is refused while a reply runs and before ready", async () => {
  const adapter = new FakeAdapter();
  adapter.start = async () => {};
  const s = new ChatSession({ agent: "claude", adapter, logFile: path.join(tmpdir(), "l.json") });
  await s.start(spec(null), {});
  expect(s.send("early", [])).toBe(false);
  adapter.say({ type: "ready", model: null });
  expect(s.send("one", [])).toBe(true);
  expect(s.send("two", [])).toBe(false);
  reply(adapter);
  expect(s.send("two", [])).toBe(true);
  expect(adapter.sent.map((i) => i.text)).toEqual(["one", "two"]);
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
  expect(got).toEqual([{ id: "p1", title: "Delete it" }, { stopped: true }, { code: 1 }]);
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
    let note: string | null = UNDO_NOTE; // what TurnTracker hands out once after Undo this turn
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
