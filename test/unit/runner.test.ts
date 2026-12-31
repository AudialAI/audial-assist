import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AgentRunner, type RunnerDeps } from "../../src/main/runner";
import { ChatSession } from "../../src/main/chat/session";
import { ResumeFailedError, type ChatAdapter } from "../../src/main/chat/adapter";
import type { ChatEvent } from "../../src/shared/chat";
import { TerminalSession, type PtyLike } from "../../src/main/terminal/session";
import { chatFor, openWorkspace } from "../../src/main/workspace";
import { stateOf, UndoStore } from "../../src/main/undo/store";
import { FolderSteps } from "../../src/main/undo/steps";
import { AudialRuns, withResults } from "../../src/main/undo/results";
import type { AgentId, ChatStyle, LaunchSpec, Speed, Workspace } from "../../src/shared/types";
import { tmpdir, WIN } from "./helpers";

class FakePty extends EventEmitter implements PtyLike {
  pid = 4242; written: string[] = []; killed = false;
  constructor(public file: string, public args: string[] | string, public opts: any) { super(); }
  onData(cb: (d: string) => void) { this.on("data", cb); return { dispose: () => this.off("data", cb) }; }
  onExit(cb: (e: { exitCode: number }) => void) { this.on("exit", cb); return { dispose: () => this.off("exit", cb) }; }
  write(d: string) { this.written.push(d); }
  resize() {}
  kill() { this.killed = true; setImmediate(() => this.emit("exit", { exitCode: 0 })); }
}

class FakeChat extends EventEmitter implements ChatAdapter {
  static failWith: Error | null = null;
  /** Chat ids to announce from inside start(), one per start, like Codex and OpenCode do. */
  static ids: string[] = [];
  static gate: Promise<void> | null = null;
  /** What kill() returns: resolve it to say the process has exited. */
  static exit: Promise<void> | null = null;
  /** What setSpeed answers ("restart": the CLI takes the speed only at launch). */
  static speedAnswer: "applied" | "restart" = "applied";
  /** What reconnectTools answers ("restart": the CLI starts its tool servers only at launch). */
  static reconnectAnswer: "done" | "restart" = "done";
  reconnected: string[][] = [];
  async reconnectTools(names: string[]) { this.reconnected.push(names); return FakeChat.reconnectAnswer; }
  killed = false;
  speeds: Speed[] = [];
  picked: string[] = [];
  async setSpeed(s: Speed) { this.speeds.push(s); return FakeChat.speedAnswer; }
  async start() {
    const id = FakeChat.ids.shift();
    if (id) this.emit("chat-id", id);
    if (FakeChat.gate) await FakeChat.gate;
    if (FakeChat.failWith) throw FakeChat.failWith;
    this.emit("event", { type: "ready", model: null } satisfies ChatEvent);
  }
  send() {} interrupt() {} answer() {} async models() { return []; } async setModel(id: string) { this.picked.push(id); }
  kill() { this.killed = true; return FakeChat.exit ?? Promise.resolve(); }
}

let launches: { resume: string | null; style: ChatStyle }[];
let adapters: FakeChat[];
let style: ChatStyle;
let chats: ChatSession[];
let endTurns: [AgentId, string | null | undefined, string | null | undefined][];
/** The turn ids the reply's records carry, each time the runner said the assistant exited. */
let exitedWith: (string | null)[];
let ptys: FakePty[];
let setChats: [AgentId, string][];
let forgot: AgentId[];
let exits: number;
let runner: AgentRunner;
let deps: RunnerDeps;
let chatSets: string[];
let chatSpecs: LaunchSpec[];
let madeSpecs: LaunchSpec[] = [];
const live = { state: { set_id: "abc" as string | null }, saveChatInSet: async (a: AgentId, id: string) => { setChats.push([a, id]); }, chatsFromSet: async () => ({}) as Record<string, string>,
  forgetChatInSet: async (a: AgentId) => { forgot.push(a); } };

function spec(agent: AgentId, ws: Workspace, resume: string | null, newId: string | null): LaunchSpec {
  return { file: `/bin/${agent}`, args: resume ? ["--resume", resume] : newId ? ["--session-id", newId] : [], env: { AUDIAL_APP_SOCKET: "/tmp/s" },
    cwd: ws.dir, files: [{ path: path.join(ws.dir, ".audial", "x.json"), content: "{}", mode: 0o600 }] };
}

beforeEach(() => {
  process.env.AUDIAL_TEST_HOME = tmpdir();
  live.state.set_id = "abc"; ptys = []; setChats = []; forgot = []; live.chatsFromSet = async () => ({}); exits = 0; exitedWith = []; style = "terminal"; chats = []; endTurns = []; FakeChat.failWith = null; FakeChat.ids = []; FakeChat.gate = null; FakeChat.exit = null; FakeChat.speedAnswer = "applied"; FakeChat.reconnectAnswer = "done"; launches = []; adapters = []; chatSets = []; chatSpecs = []; madeSpecs = [];
  deps = {
    terminal: () => new TerminalSession((file, args, opts) => { const p = new FakePty(file, args, opts); ptys.push(p); return p; }),
    makeLaunch: async (agent, ws, resume, newId, st) => { launches.push({ resume, style: st }); const sp = spec(agent, ws, resume, newId); if (st === "chat") sp.chat = { resumeId: resume, title: "t" }; madeSpecs.push(sp); return sp; },
    env: async () => ({ PATH: "/usr/bin:/bin", HOME: "/x" }),
    live,
    turns: { agentExited: async (h) => { exits++; exitedWith.push(h ?? null); }, endTurn: async (a, payload, launch, o) => { endTurns.push([a, launch, o?.history]); } },
    agent: () => "claude",
    style: () => style,
    chat: (agent, _logFile, ws, sp) => { chatSets.push(ws.id); chatSpecs.push(sp); const c = new ChatSession({ agent, adapter: (adapters[adapters.push(new FakeChat()) - 1]), logFile: path.join(tmpdir(), "c.json") }); chats.push(c); return c; },
    configDir: (ws) => path.join(ws.dir, "cfg"),
  };
  runner = new AgentRunner(deps);
});
afterEach(() => { delete process.env.AUDIAL_TEST_HOME; });

const until = async (pred: () => boolean, ms = 2000) => {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 5)); }
};

test("starts the agent with its launch args in the workspace", async () => {
  const ws = openWorkspace("abc", "Sunrise");
  await runner.startFor(ws, "codex");
  expect(ptys).toHaveLength(1);
  expect(ptys[0].file).toBe("/bin/codex");
  expect(ptys[0].opts.cwd).toBe(ws.dir);
  expect(ptys[0].opts.env).toMatchObject({ PATH: "/usr/bin:/bin", AUDIAL_APP_SOCKET: "/tmp/s", TERM: "xterm-256color" });
  const f = path.join(ws.dir, ".audial", "x.json");
  expect(fs.readFileSync(f, "utf8")).toBe("{}");
  if (!WIN) expect(fs.statSync(f).mode & 0o777).toBe(0o600); // Windows has no POSIX modes
});

test("a new Claude chat saves its id in the workspace and the set before it starts", async () => {
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "claude");
  const id = chatFor(openWorkspace("abc", "S"), "claude");
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(ptys[0].args).toEqual(["--session-id", id]);
  expect(setChats).toEqual([["claude", id]]);
});

test("resume uses the saved chat id, or the one stored in the set", async () => {
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "claude");
  const id = ptys[0].args[1];
  await runner.startFor(ws, "claude");
  expect(ptys[1].args).toEqual(["--resume", id]);
  live.chatsFromSet = async () => ({ codex: "22222222-aaaa-4bbb-8ccc-000000000004" });
  await runner.startFor(openWorkspace("other", "O"), "codex");
  expect(ptys[2].args).toEqual(["--resume", "22222222-aaaa-4bbb-8ccc-000000000004"]);
});

test("set change switches workspace once", async () => {
  await runner.onSetChanged("aaa", "A");
  await until(() => ptys.length === 1);
  await Promise.all([runner.onSetChanged("bbb", "B"), runner.onSetChanged("bbb", "B")]);
  await until(() => ptys.length === 2);
  await new Promise((r) => setTimeout(r, 50));
  expect(ptys).toHaveLength(2);
  expect(ptys[0].killed).toBe(true);
  expect(runner.workspace?.id).toBe("bbb");
  await runner.onSetChanged("bbb", "B renamed");
  expect(ptys).toHaveLength(2);
  expect(runner.workspace?.state.name).toBe("B renamed");
});

test("an exit ends the turn and is reported; a switch is not", async () => {
  const exited: (number | null)[] = [];
  runner.on("exited", (e: { code: number | null }) => exited.push(e.code));
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "codex");
  await runner.startFor(ws, "opencode"); // switching kills the first one: not a crash
  await new Promise((r) => setTimeout(r, 20));
  expect(exited).toEqual([]);
  ptys[1].emit("exit", { exitCode: 3 });
  await until(() => exited.length === 1);
  expect(exited).toEqual([3]);
  expect(exits).toBe(2);
});

test("a resume that fails at once starts a fresh chat", async () => {
  const notices: string[] = [];
  runner.on("notice", (t: string) => notices.push(t));
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "claude");
  const first = ptys[0].args[1];
  await runner.startFor(ws, "claude");
  expect(ptys[1].args).toEqual(["--resume", first]);
  ptys[1].emit("exit", { exitCode: 1 });
  await until(() => ptys.length === 3);
  expect(ptys[2].args[0]).toBe("--session-id");
  expect(ptys[2].args[1]).not.toBe(first);
  expect(notices[0]).toMatch(/started a new one/);
});

test("chat ids reported by a turn end are saved", async () => {
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "codex");
  await runner.onChatId("codex", "01a20964-f077-7ec1-bf49-53b636356ba0");
  expect(chatFor(openWorkspace("abc", "S"), "codex")).toBe("01a20964-f077-7ec1-bf49-53b636356ba0");
  expect(setChats).toContainEqual(["codex", "01a20964-f077-7ec1-bf49-53b636356ba0"]);
});

test("paste is forwarded, never with Enter", () => {
  const got: string[] = [];
  runner.on("paste", (t: string) => got.push(t));
  runner.paste("Export a master\n");
  expect(got).toEqual(["Export a master"]);
});

test("agents never inherit a parent agent session's markers", async () => {
  const r = new AgentRunner({
    terminal: () => new TerminalSession((file, args, opts) => { const p = new FakePty(file, args, opts); ptys.push(p); return p; }),
    makeLaunch: async (agent, ws, resume, newId) => spec(agent, ws, resume, newId),
    env: async () => ({ PATH: "/usr/bin", CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1" }),
    live, turns: { agentExited: async () => {}, endTurn: async () => {} }, agent: () => "claude",
    style: () => "terminal", chat: () => { throw new Error("no chat"); }, configDir: (ws) => ws.dir,
  });
  await r.startFor(openWorkspace("abc", "S"), "codex");
  expect(ptys.at(-1)!.opts.env.CLAUDECODE).toBeUndefined();
  expect(ptys.at(-1)!.opts.env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
  expect(ptys.at(-1)!.opts.env.PATH).toBe("/usr/bin");
});

test("a failed start doesn't leave the runner stuck on that set", async () => {
  let fail = true;
  const notices: string[] = [];
  const r = new AgentRunner({
    terminal: () => new TerminalSession((file, args, opts) => { const p = new FakePty(file, args, opts); ptys.push(p); return p; }),
    makeLaunch: async (agent, ws, resume, newId) => { if (fail) throw new Error("claude isn't installed"); return spec(agent, ws, resume, newId); },
    env: async () => ({ PATH: "/usr/bin" }), live, turns: { agentExited: async () => {}, endTurn: async () => {} }, agent: () => "codex",
    style: () => "terminal", chat: () => { throw new Error("no chat"); }, configDir: (ws) => ws.dir,
  });
  r.on("notice", (t: string) => notices.push(t));
  await r.onSetChanged("aaa", "A").catch(() => {});
  expect(ptys).toHaveLength(0);
  expect(notices[0]).toMatch(/isn't installed/);
  fail = false;
  await r.onSetChanged("aaa", "A"); // Live re-announces the set after a reconnect
  expect(ptys).toHaveLength(1);
});

test("each start gets a launch id the agent's hooks carry", async () => {
  const ids: string[] = [];
  runner.on("launch", (id: string) => ids.push(id));
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "codex");
  await runner.startFor(ws, "codex");
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toBe(ids[1]);
  expect(ptys[1].opts.env.AUDIAL_LAUNCH_ID).toBe(ids[1]);
});

test("an invalid chat id in the workspace or the set is ignored", async () => {
  const ws = openWorkspace("abc", "S");
  ws.state.chats.codex = "--dangerously-bypass-approvals-and-sandbox";
  live.chatsFromSet = async () => ({ codex: "-c x" });
  await runner.startFor(ws, "codex");
  expect(ptys.at(-1)!.args).toEqual([]);
  await runner.onChatId("codex", "--yolo");
  expect(chatFor(openWorkspace("abc", "S"), "codex")).not.toBe("--yolo");
});

test("a replaced agent's last output isn't shown", async () => {
  const ws = openWorkspace("abc", "Sunrise");
  const out: string[] = [];
  runner.on("data", (d: string) => out.push(d));
  await runner.startFor(ws, "claude");
  ptys[0].emit("data", "first ");
  await runner.switchAgent("codex");
  ptys[0].emit("data", "goodbye from claude");
  ptys[1].emit("data", "hello from codex");
  expect(out).toEqual(["first ", "hello from codex"]);
});

test("chat style starts a chat session and forwards its events", async () => {
  style = "chat";
  const seen: [number, string][] = [];
  const styles: string[] = [];
  let resets = 0;
  runner.on("chat", (seq: number, e: ChatEvent) => seen.push([seq, e.type]));
  runner.on("style", (s: string) => styles.push(s));
  runner.on("chat-reset", () => resets++);
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  expect(ptys).toHaveLength(0);
  expect(runner.chat).toBe(chats[0]);
  expect(runner.style).toBe("chat");
  expect(seen).toEqual([[1, "ready"]]);
  expect(styles).toEqual(["chat"]);
  expect(resets).toBe(1);
  await runner.stop();
  expect(runner.chat).toBeNull();
  expect(exits).toBe(1);
});

test("a refused resume starts a fresh chat with a notice", async () => {
  style = "chat";
  const notices: string[] = [];
  runner.on("notice", (t: string) => notices.push(t));
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "claude");
  const first = chatFor(openWorkspace("abc", "S"), "claude");
  let starts = 0;
  const orig = FakeChat.prototype.start;
  FakeChat.prototype.start = async function (this: FakeChat) { if (starts++ === 0) throw new ResumeFailedError("no"); return orig.call(this); };
  try { await runner.startFor(ws, "claude"); } finally { FakeChat.prototype.start = orig; }
  expect(notices).toEqual(["Couldn't reopen this set's last chat, so the assistant started a new one."]);
  expect(starts).toBe(2);
  expect(runner.chat).toBe(chats.at(-1));
  expect(chatFor(openWorkspace("abc", "S"), "claude")).not.toBe(first);
});

test("a chat that can't start falls back to the terminal with a notice", async () => {
  style = "chat";
  FakeChat.failWith = new Error("spawn ENOENT");
  const notices: string[] = [];
  const styles: string[] = [];
  runner.on("notice", (t: string) => notices.push(t));
  runner.on("style", (s: string) => styles.push(s));
  await runner.startFor(openWorkspace("abc", "S"), "opencode");
  expect(notices).toEqual(["Couldn't open the chat view for OpenCode (spawn ENOENT). Showing the terminal instead."]);
  expect(ptys).toHaveLength(1);
  expect(runner.chat).toBeNull();
  expect(runner.style).toBe("terminal");
  expect(styles).toEqual(["terminal"]);
});

test("an assistant without a terminal view (Codex) never falls back to one: a chat that can't start says so", async () => {
  const asked: AgentId[] = [];
  runner = new AgentRunner({ ...deps, style: (agent) => { asked.push(agent); return "chat"; } });
  FakeChat.failWith = new Error("spawn ENOENT");
  const notices: string[] = [];
  runner.on("notice", (t: string) => notices.push(t));
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  expect(asked).toEqual(["codex"]); // the view is chosen for this assistant (app.ts: viewFor)
  expect(launches.map((l) => l.style)).toEqual(["chat"]);
  expect(ptys).toHaveLength(0);
  expect(runner.chat).toBeNull();
  expect(runner.session).toBeNull();
  expect(notices).toEqual(["Couldn't start codex: spawn ENOENT"]);
});

test("a launch that already said why it can't start (OpenCode 2) adds no second notice", async () => {
  runner = new AgentRunner({ ...deps, makeLaunch: async () => { throw Object.assign(new Error("OpenCode 2.6.7 isn't supported yet"), { shown: true }); } });
  const notices: string[] = [];
  const failed: string[] = [];
  runner.on("notice", (t: string) => notices.push(t));
  runner.on("failed", (k: string) => failed.push(k));
  await runner.startFor(openWorkspace("abc", "S"), "opencode");
  expect(notices).toEqual([]);
  expect(failed).toEqual(["assistant_start_failed"]);
  expect(ptys).toHaveLength(0);
});

test("the chat's turn end ends the Live turn", async () => {
  style = "chat";
  let launch = "";
  runner.on("launch", (id: string) => { launch = id; });
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  chats[0].emit("turn-end", { stopped: false, turn: "m1" });
  await until(() => endTurns.length === 1);
  // With the turn the reply's records carry in History, so Undo this turn finds them.
  expect(endTurns[0]).toEqual(["codex", launch, "m1"]);
});

test("the chat id from the session is saved", async () => {
  style = "chat";
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "codex");
  chats[0].emit("chat-id", "01a20964-f077-7ec1-bf49-53b636356ba0");
  await until(() => setChats.length === 1);
  expect(chatFor(openWorkspace("abc", "S"), "codex")).toBe("01a20964-f077-7ec1-bf49-53b636356ba0");
});

test("a chat that exits is reported once, and a replaced chat's exit is not", async () => {
  style = "chat";
  const exited: unknown[] = [];
  runner.on("exited", (e) => exited.push(e));
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "codex");
  await runner.startFor(ws, "codex");
  chats[0].emit("exit", { code: 0 });
  expect(exited).toEqual([]);
  chats[1].emit("exit", { code: 2 });
  expect(exited).toEqual([{ code: 2 }]);
});

const ID_A = "01a20964-f077-7ec1-bf49-53b636356ba0";
const ID_B = "01a20964-f077-7ec1-bf49-53b636356ba1";

test("a new chat's id is saved on the first start", async () => {
  style = "chat";
  FakeChat.ids = [ID_A];
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  await until(() => setChats.length === 1);
  expect(chatFor(openWorkspace("abc", "S"), "codex")).toBe(ID_A);
  expect(setChats).toEqual([["codex", ID_A]]);
});

test("switching sets keeps each set's own chat id", async () => {
  style = "chat";
  FakeChat.ids = [ID_A, ID_B];
  live.state.set_id = "setA";
  await runner.startFor(openWorkspace("setA", "A"), "codex");
  live.state.set_id = "setB";
  await runner.startFor(openWorkspace("setB", "B"), "codex");
  await until(() => setChats.length === 2);
  expect(chatFor(openWorkspace("setA", "A"), "codex")).toBe(ID_A);
  expect(chatFor(openWorkspace("setB", "B"), "codex")).toBe(ID_B);
});

test("a failed new Claude chat falls back to a fresh terminal", async () => {
  style = "chat";
  FakeChat.failWith = new Error("boom");
  await runner.startFor(openWorkspace("abc", "S"), "claude");
  expect(launches.map((l) => [l.resume, l.style])).toEqual([[null, "chat"], [null, "terminal"]]);
  expect(ptys[0].args[0]).toBe("--session-id");
});

test("a fallback terminal that fails fast retries as a terminal", async () => {
  style = "chat";
  FakeChat.failWith = new Error("boom");
  const ws = openWorkspace("abc", "S");
  ws.state.chats.claude = ID_A;
  await runner.startFor(ws, "claude");
  expect(launches.map((l) => l.style)).toEqual(["chat", "terminal"]);
  FakeChat.failWith = null;
  ptys[0].emit("exit", { exitCode: 1 });
  await until(() => ptys.length === 2);
  expect(launches.map((l) => l.style)).toEqual(["chat", "terminal", "terminal"]);
  expect(chats).toHaveLength(1);
});

test("stop during a chat start kills the starting session", async () => {
  style = "chat";
  let open!: () => void;
  FakeChat.gate = new Promise<void>((r) => { open = r; });
  const started = runner.startFor(openWorkspace("abc", "S"), "codex");
  await until(() => adapters.length === 1);
  await runner.stop();
  expect(adapters[0].killed).toBe(true);
  open();
  await started;
  expect(runner.chat).toBeNull();
  expect(ptys).toHaveLength(0);
});

test("a chat id is written into Live's set only while that set is open", async () => {
  style = "chat";
  FakeChat.ids = [ID_A];
  live.state.set_id = "setB"; // Live has already moved on
  const ws = openWorkspace("setA", "A");
  await runner.startFor(ws, "codex");
  await new Promise((r) => setTimeout(r, 20));
  expect(setChats).toEqual([]);
  expect(chatFor(openWorkspace("setA", "A"), "codex")).toBe(ID_A);
  live.state.set_id = "setA";
  chats[0].emit("chat-id", ID_B);
  await until(() => setChats.length === 1);
  expect(setChats).toEqual([["codex", ID_B]]);
});

test("stop waits for the chat's assistant to exit, and clears the chat from the window", async () => {
  style = "chat";
  let resets = 0;
  runner.on("chat-reset", () => resets++);
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  expect(resets).toBe(1);
  let exitNow!: () => void;
  FakeChat.exit = new Promise<void>((r) => { exitNow = r; });
  let stopped = false;
  const stopping = runner.stop().then(() => { stopped = true; });
  await new Promise((r) => setTimeout(r, 30));
  expect(adapters[0].killed).toBe(true);
  expect(resets).toBe(2); // at once: the old set's chat doesn't stay on screen while the next one starts
  expect(stopped).toBe(false);
  exitNow();
  await stopping;
  expect(stopped).toBe(true);
});

test("stop gives up waiting after about 3 s", async () => {
  style = "chat";
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  FakeChat.exit = new Promise<void>(() => {}); // never exits
  const t0 = Date.now();
  await runner.stop();
  expect(Date.now() - t0).toBeGreaterThanOrEqual(2900);
  expect(Date.now() - t0).toBeLessThan(4000);
}, 8000);

test("a chat that exited stays readable until the next start, which clears it", async () => {
  style = "chat";
  let resets = 0;
  runner.on("chat-reset", () => resets++);
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  adapters[0].emit("exit", { code: 1 });
  expect(runner.chat).toBeNull();
  expect(runner.exitedChat).toBe(chats[0]);
  expect(runner.exitedChat!.state.exited).toBe(true);
  await runner.restart();
  expect(runner.exitedChat).toBeNull();
  expect(runner.chat).toBe(chats[1]);
  expect(resets).toBe(3); // the start, the stop that cleared the exited chat, the restart
});


test("a speed the chat takes from its next message doesn't restart it", async () => {
  style = "chat";
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  await runner.setSpeed("thorough");
  expect(adapters[0].speeds).toEqual(["thorough"]);
  expect(launches).toHaveLength(1);
  expect(runner.chat).toBe(chats[0]);
});

test("a speed the CLI takes only at launch restarts it on the same chat, with the model the user picked", async () => {
  style = "chat";
  const ws = openWorkspace("abc", "S");
  await runner.startFor(ws, "claude");
  const id = chatFor(openWorkspace("abc", "S"), "claude");
  chats[0].send("hello", []); // something said: the chat is worth resuming
  await chats[0].setModel("sonnet");
  FakeChat.speedAnswer = "restart";
  await runner.setSpeed("thorough");
  expect(adapters[0].killed).toBe(true);
  expect(launches.map((l) => [l.resume, l.style])).toEqual([[null, "chat"], [id, "chat"]]);
  expect(runner.chat).toBe(chats[1]);
  expect(adapters[1].picked).toEqual(["sonnet"]);
});

test("a restart for the speed starts afresh when nothing was said yet (Claude Code hasn't kept that chat)", async () => {
  style = "chat";
  const notices: string[] = [];
  runner.on("notice", (t: string) => notices.push(t));
  await runner.startFor(openWorkspace("abc", "S"), "claude");
  const first = chatFor(openWorkspace("abc", "S"), "claude");
  FakeChat.speedAnswer = "restart";
  await runner.setSpeed("thorough");
  expect(launches.map((l) => l.resume)).toEqual([null, null]);
  expect(chatFor(openWorkspace("abc", "S"), "claude")).not.toBe(first);
  expect(notices).toEqual([]);
  expect(runner.chat).toBe(chats[1]);
});

test("a speed change with no chat running (the terminal) waits for the next start", async () => {
  await runner.startFor(openWorkspace("abc", "S"), "claude");
  await runner.setSpeed("thorough");
  expect(launches).toHaveLength(1);
  expect(ptys[0].killed).toBe(false);
});

test("Quit while a failed chat start is being cleaned up doesn't start the fallback", async () => {
  style = "chat";
  FakeChat.failWith = new Error("boom");
  let exitNow!: () => void;
  FakeChat.exit = new Promise<void>((r) => { exitNow = r; }); // the failed CLI takes a moment to exit
  const started = runner.startFor(openWorkspace("abc", "S"), "codex");
  await until(() => adapters.length === 1 && adapters[0].killed);
  const stopping = runner.stop(); // Quit
  exitNow();
  await Promise.all([started, stopping]);
  await new Promise((r) => setTimeout(r, 20));
  expect(launches).toHaveLength(1); // no terminal fallback, no fresh chat
  expect(ptys).toHaveLength(0);
  expect(runner.session).toBeNull();
  expect(runner.chat).toBeNull();
});

test("Quit while a refused resume is being cleaned up doesn't start a fresh chat", async () => {
  style = "chat";
  const ws = openWorkspace("abc", "S");
  ws.state.chats.codex = ID_A;
  FakeChat.failWith = new ResumeFailedError("gone");
  let exitNow!: () => void;
  FakeChat.exit = new Promise<void>((r) => { exitNow = r; });
  const started = runner.startFor(ws, "codex");
  await until(() => adapters.length === 1 && adapters[0].killed);
  const stopping = runner.stop();
  exitNow();
  await Promise.all([started, stopping]);
  expect(launches).toHaveLength(1);
  expect(adapters).toHaveLength(1);
});

test("after a stop, a new start (another set, Restart) still works", async () => {
  style = "chat";
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  await runner.stop();
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  expect(runner.chat).toBe(chats[1]);
  await runner.stop();
  await runner.onSetChanged("other", "O");
  expect(runner.chat).toBe(chats[2]);
});

test("New chat stops the assistant and waits for its process to exit before a new chat starts", async () => {
  style = "chat";
  await runner.startFor(openWorkspace("abc", "S"), "claude");
  const old = chatFor(openWorkspace("abc", "S"), "claude")!;
  let exitNow!: () => void;
  FakeChat.exit = new Promise<void>((r) => { exitNow = r; });
  const going = runner.newChat();
  await new Promise((r) => setTimeout(r, 30));
  expect(adapters[0].killed).toBe(true);
  expect(adapters).toHaveLength(1); // nothing new starts while the old process is still exiting
  exitNow();
  await going;
  expect(adapters).toHaveLength(2);
  const fresh = chatFor(openWorkspace("abc", "S"), "claude")!;
  expect(fresh).toMatch(/^[0-9a-f-]{36}$/);
  expect(fresh).not.toBe(old);
  expect(launches.at(-1)).toEqual({ resume: null, style: "chat" });
  expect(setChats.at(-1)).toEqual(["claude", fresh]);
  expect(runner.chat).toBe(chats[1]);
});

test("New chat forgets the old chat in the app and in the Live set, so no later launch reopens it", async () => {
  style = "chat";
  FakeChat.ids = ["22222222-aaaa-4bbb-8ccc-000000000001"];
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  expect(chatFor(openWorkspace("abc", "S"), "codex")).toBe("22222222-aaaa-4bbb-8ccc-000000000001");
  await runner.newChat();
  expect(chatFor(openWorkspace("abc", "S"), "codex")).toBeNull();
  expect(forgot).toEqual(["codex"]);
  expect(launches.at(-1)).toEqual({ resume: null, style: "chat" });
  await runner.stop(); // Quit before the new chat says anything
  await runner.startFor(openWorkspace("abc", "S"), "codex");
  expect(launches.at(-1)!.resume).toBeNull();
});

test("New chat in the terminal stops the old terminal before a new chat starts", async () => {
  await runner.startFor(openWorkspace("abc", "S"), "claude");
  await runner.newChat();
  expect(ptys[0].killed).toBe(true);
  expect(ptys).toHaveLength(2);
  expect(ptys[1].args[0]).toBe("--session-id");
  expect(ptys[1].args[1]).not.toBe(ptys[0].args[1]);
});

test("New chat with no assistant running starts nothing", async () => {
  await runner.newChat();
  expect(launches).toHaveLength(0);
});

test("a start says whether it resumed the set's chat (only a new chat marks Live's baseline)", async () => {
  const resumed: boolean[] = [];
  runner.on("started", (e: { resumed: boolean }) => resumed.push(e.resumed));
  await runner.startFor(openWorkspace("abc", "S"), "claude");
  await runner.startFor(openWorkspace("abc", "S"), "claude");
  style = "chat";
  await runner.startFor(openWorkspace("abc", "S"), "claude");
  await runner.newChat();
  expect(resumed).toEqual([false, true, true, false]);
});

test("the running chat's tool servers are reported; Reconnect tries them in place", async () => {
  style = "chat";
  const seen: unknown[] = [];
  runner.on("tools", (t) => seen.push(t));
  await runner.startFor(openWorkspace("abc", "A"), "claude");
  adapters[0].emit("tools", [{ name: "audial-live", ok: false }]);
  expect(seen).toEqual([[{ name: "audial-live", ok: false }]]);
  await runner.reconnectTools(["audial-live"]);
  expect(adapters[0].reconnected).toEqual([["audial-live"]]);
  expect(launches).toHaveLength(1); // no restart
});

test("Reconnect restarts the assistant (same chat) when its CLI can't reconnect in place", async () => {
  style = "chat";
  FakeChat.reconnectAnswer = "restart";
  await runner.startFor(openWorkspace("abc", "A"), "codex");
  await runner.reconnectTools(["audial"]);
  expect(adapters[0].killed).toBe(true);
  expect(launches).toHaveLength(2);
});

test("a chat that is no longer running reports nothing", async () => {
  style = "chat";
  const seen: unknown[] = [];
  runner.on("tools", (t) => seen.push(t));
  await runner.startFor(openWorkspace("abc", "A"), "claude");
  const old = adapters[0];
  await runner.startFor(openWorkspace("other", "O"), "claude");
  old.emit("tools", [{ name: "audial", ok: false }]);
  expect(seen).toEqual([]);
});

test("a Reconnect that needs a restart waits for the reply in progress, then keeps the chat", async () => {
  style = "chat";
  FakeChat.reconnectAnswer = "restart";
  FakeChat.ids = ["11111111-1111-4111-8111-111111111111"];
  await runner.startFor(openWorkspace("abc", "A"), "codex");
  expect(chats[0].send("make a beat", [])).toBe(true); // a reply is running
  const done = runner.reconnectTools(["audial"]);
  await new Promise((r) => setTimeout(r, 30));
  expect(launches).toHaveLength(1); // not while it replies
  adapters[0].emit("event", { type: "turn-end", stopped: false });
  await done;
  expect(launches).toHaveLength(2);
  expect(launches[1].resume).toBe("11111111-1111-4111-8111-111111111111");
});

test("a Reconnect restart of a chat with nothing in it starts afresh", async () => {
  style = "chat";
  FakeChat.reconnectAnswer = "restart";
  FakeChat.ids = ["11111111-1111-4111-8111-111111111111"];
  await runner.startFor(openWorkspace("abc", "A"), "codex");
  await runner.reconnectTools(["audial"]);
  expect(launches).toHaveLength(2);
  expect(launches[1].resume).toBeNull();
});

test("Reconnect can ask for a restart even when the CLI could reconnect in place", async () => {
  style = "chat";
  await runner.startFor(openWorkspace("abc", "A"), "claude");
  await runner.reconnectTools(["audial-live"], { restart: true });
  expect(adapters[0].reconnected).toEqual([]);
  expect(launches).toHaveLength(2);
});

/** The runner, recording each set's work folder with one FolderSteps per set (as app.ts keeps them). */
function recording() {
  const top = tmpdir();
  const store = new UndoStore(path.join(top, "undo"));
  const folders = new Map<string, FolderSteps>();
  const steps = (ws: Workspace) => {
    if (!folders.has(ws.id)) folders.set(ws.id, new FolderSteps({ dir: ws.dir, store, baseDir: path.join(top, "undo", "baseline") }));
    return folders.get(ws.id)!;
  };
  runner = new AgentRunner({ ...deps, steps });
  const notices: string[] = [];
  runner.on("notice", (t: string) => notices.push(t));
  const ws = openWorkspace("abc", "S");
  const put = (name: string) => fs.writeFileSync(path.join(ws.dir, name), name);
  // Each record's files, the records in order of their first file (two can share a millisecond).
  const files = () => store.list().map((r) => r.files.map((f) => path.basename(f.path)).sort()).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const recOf = (name: string) => store.list().find((r) => r.files.some((f) => path.basename(f.path) === name))!;
  // Assist's own tool writes a file and its own record; its end event's undo id reaches the set's steps (app.ts).
  const assistWrites = (name: string, bytes: string) => {
    const p = path.join(ws.dir, name);
    fs.writeFileSync(p, bytes);
    const id = store.newId();
    store.write({ v: 1, id, at: Date.now(), status: "done", source: "audial-live", tool: "export_audio", title: "Export audio", turn: null,
      call: 1, files: [{ path: p, before: { exists: false }, after: stateOf(p) }], live: [] });
    steps(ws).absorbRecord(id);
    return id;
  };
  return { store, ws, put, files, recOf, notices, assistWrites };
}

test("the terminal view records one action per turn", async () => {
  const { store, ws, put, files, recOf } = recording();
  // Codex has no prompt hook: a turn runs from the launch, then from each turn's end.
  await runner.startFor(ws, "codex");
  put("1-one.txt");
  const ended1 = runner.terminalTurnEnd(runner.launchId);
  put("2-two.txt");
  put("2-three.txt");
  expect(runner.terminalTurnEnd("an-earlier-launch")).toBeNull(); // a late hook from an assistant the app replaced
  expect(files()).toEqual([["1-one.txt"]]);
  const ended2 = runner.terminalTurnEnd(runner.launchId);
  expect(files()).toEqual([["1-one.txt"], ["2-three.txt", "2-two.txt"]]);
  const [r1, r2] = [recOf("1-one.txt"), recOf("2-two.txt")];
  expect([r1, r2].map((r) => [r.source, r.title])).toEqual([["codex", "Changes made in the terminal"], ["codex", "Changes made in the terminal"]]);
  expect(r1.turn).toBeTruthy();
  expect(r1.turn).not.toBe(r2.turn);
  // Each turn's end says the turn its record carries (for Undo this turn).
  expect([ended1, ended2]).toEqual([r1.turn, r2.turn]);
  // Claude Code: from its prompt hook to its turn's end. Codex's turn ended at the switch; what the producer changed
  // before Claude's prompt isn't the assistant's.
  await runner.startFor(ws, "claude");
  put("2z-between.txt");
  expect(runner.terminalPrompt(runner.launchId)).toBeNull(); // no turn left open
  put("3-four.txt");
  expect(runner.terminalTurnEnd(runner.launchId)).toBe(recOf("3-four.txt").turn);
  put("after.txt"); // the producer's, after Claude's turn ended: not the assistant's
  expect(runner.terminalTurnEnd(runner.launchId)).toBeNull(); // no turn open: nothing
  expect(files()).toEqual([["1-one.txt"], ["2-three.txt", "2-two.txt"], ["3-four.txt"]]);
  expect(recOf("3-four.txt").source).toBe("claude");
  // A turn stopped with Esc never sends its end: the next prompt records it first, and says which turn it closed.
  runner.terminalPrompt(runner.launchId);
  put("4-five.txt");
  const closed = runner.terminalPrompt(runner.launchId);
  put("5-six.txt");
  runner.terminalTurnEnd(runner.launchId);
  expect(files().slice(3)).toEqual([["4-five.txt"], ["5-six.txt"]]);
  expect(closed).toBe(recOf("4-five.txt").turn);
  expect(recOf("after.txt")).toBeUndefined();
  expect(recOf("2z-between.txt")).toBeUndefined();
  // The chat view records its own steps (chat/session.ts): the terminal's hooks record nothing there.
  style = "chat";
  await runner.startFor(ws, "claude");
  runner.terminalPrompt(runner.launchId);
  put("6-seven.txt");
  runner.terminalTurnEnd(runner.launchId);
  expect(store.list()).toHaveLength(5);
  expect(chatSets).toEqual(["abc"]); // the chat is made for its set (its work folder)
  // ...and for the launch it runs (OpenCode's adapter is picked by it, not by the version the app last saw).
  expect(chatSpecs).toEqual([madeSpecs.at(-1)]);
});

test("a terminal turn the app stops mid-turn is recorded as one action when it stops", async () => {
  const { ws, put, files, recOf, notices } = recording();
  await runner.startFor(ws, "claude");
  runner.terminalPrompt(runner.launchId); // the first baseline: nothing before it to record
  put("1-mid.txt");
  await runner.restart(); // stopped mid-turn: its end never comes
  expect(files()).toEqual([["1-mid.txt"]]);
  expect(recOf("1-mid.txt")).toMatchObject({ source: "claude", title: "Changes made in the terminal" });
  put("mine.txt"); // the producer's, before the relaunched assistant's first prompt
  runner.terminalPrompt(runner.launchId);
  put("2-next.txt");
  runner.terminalTurnEnd(runner.launchId);
  expect(files()).toEqual([["1-mid.txt"], ["2-next.txt"]]);
  // Codex and OpenCode too: Switch AI ends the turn.
  await runner.startFor(ws, "codex");
  put("3-codex.txt");
  await runner.switchAgent("opencode");
  expect(files()).toEqual([["1-mid.txt"], ["2-next.txt"], ["3-codex.txt"]]);
  expect(recOf("3-codex.txt").source).toBe("codex");
  expect(notices).toEqual([]);
});

test("Quit mid-turn records the terminal turn", async () => {
  const { ws, put, files, recOf, notices } = recording();
  await runner.startFor(ws, "claude");
  runner.terminalPrompt(runner.launchId);
  put("1-half.wav");
  await runner.stop();
  expect(files()).toEqual([["1-half.wav"]]);
  expect(recOf("1-half.wav").source).toBe("claude");
  expect(notices).toEqual([]);
});

test("the terminal view: the assistant's own edit of a file Assist's tool wrote in the same turn is recorded against Assist's bytes", async () => {
  const { store, ws, files, recOf, assistWrites } = recording();
  await runner.startFor(ws, "claude");
  runner.terminalPrompt(runner.launchId);
  const exportId = assistWrites("mix.wav", "assist's export");
  fs.writeFileSync(path.join(ws.dir, "mix.wav"), "louder, in place"); // then its own command edits it
  runner.terminalTurnEnd(runner.launchId);
  expect(files()).toEqual([["mix.wav"], ["mix.wav"]]); // Assist's record and the assistant's
  const own = store.list().find((r) => r.id !== exportId)!;
  expect(own).toMatchObject({ source: "claude", title: "Changes made in the terminal" });
  expect(fs.readFileSync(store.copyPath(own.files[0].before.copy), "utf8")).toBe("assist's export");
  expect(recOf("mix.wav")).toBeTruthy();
});

test("an assistant that exits by itself has what it changed since its last turn's end recorded", async () => {
  const { ws, put, files, recOf, notices } = recording();
  await runner.startFor(ws, "codex");
  put("1-codex.txt");
  ptys.at(-1)!.emit("exit", { exitCode: 0 });
  expect(files()).toEqual([["1-codex.txt"]]);
  expect(recOf("1-codex.txt").source).toBe("codex");
  expect(exitedWith.at(-1)).toBe(recOf("1-codex.txt").turn); // the turn it cut off keeps its record
  await runner.startFor(ws, "claude");
  runner.terminalPrompt(runner.launchId);
  put("2-claude.txt");
  ptys.at(-1)!.emit("exit", { exitCode: 0 });
  expect(files()).toEqual([["1-codex.txt"], ["2-claude.txt"]]);
  expect(exitedWith.at(-1)).toBe(recOf("2-claude.txt").turn);
  expect(notices).toEqual([]);
});

test("a stop the app makes ends the open turn with the turn its records carry", async () => {
  const { ws, put, recOf } = recording();
  await runner.startFor(ws, "codex");
  put("1-codex.txt");
  await runner.startFor(ws, "claude"); // Switch AI: the app stops Codex mid-turn
  expect(exitedWith).toEqual([recOf("1-codex.txt").turn]);
});

test("the terminal view records what a turn's Audial runs downloaded as one action, beside the work folder's", async () => {
  const { store, ws, put, notices } = recording();
  const results = path.join(process.env.AUDIAL_TEST_HOME!, "Audial");
  const runs = new AudialRuns({ root: () => results, store });
  const folders = new Map<string, FolderSteps>();
  runner = new AgentRunner({ ...deps, steps: (w) => {
    if (!folders.has(w.id)) folders.set(w.id, new FolderSteps({ dir: w.dir, store, baseDir: path.join(path.dirname(store.dir), "baseline") }));
    return withResults(folders.get(w.id)!, runs, (n) => notices.push(n));
  } });
  const runFolder = (tool: string, name: string) => {
    const d = path.join(results, tool, name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "out.wav"), "audio");
    return d;
  };
  runFolder("stem_split", "2026-12-01_120000_Before"); // already there
  await runner.startFor(ws, "claude");
  runner.terminalPrompt(runner.launchId);
  const split = runFolder("stem_split", "2026-12-26_150000_Song");
  put("notes.txt");
  runner.terminalTurnEnd(runner.launchId);
  const audial = store.list().filter((r) => r.irreversible?.includes("credits"));
  expect(audial.map((r) => [r.source, r.title, r.files.map((f) => f.path)])).toEqual([["claude", "AI Stem Splitter results: Song", [split]]]);
  expect(store.list().filter((r) => r.title === "Changes made in the terminal")).toHaveLength(1);
  // OpenCode has no prompt hook: its turn runs from the launch.
  await runner.startFor(ws, "opencode");
  const mash = runFolder("mashup", "2026-12-26_160000_A_-_B");
  runner.terminalTurnEnd(runner.launchId);
  expect(store.list().find((r) => r.files.some((f) => f.path === mash))).toMatchObject({ source: "opencode", title: "Mashup Maker results: A – B" });
  expect(notices).toEqual([]);
});

test("a terminal launch that must report it started (OpenCode 2's plugin, the fence) is stopped if it doesn't, and says why", async () => {
  const ws = openWorkspace("abc", "S");
  const notices: string[] = [];
  const exited: unknown[] = [];
  runner.on("notice", (t: string) => notices.push(t));
  runner.on("exited", (e: unknown) => exited.push(e));
  const make = deps.makeLaunch;
  deps.makeLaunch = async (...a) => ({ ...(await make(...a)), readyWithinMs: 80 });
  // Reported in time: it runs on.
  await runner.startFor(ws, "opencode");
  runner.pluginReady(runner.launchId);
  await new Promise((r) => setTimeout(r, 200));
  expect(ptys[0].killed).toBe(false);
  expect(runner.session).not.toBeNull();
  // A late report from another launch counts for nothing.
  const first = runner.launchId;
  await runner.startFor(ws, "opencode");
  runner.pluginReady(first);
  await until(() => exited.length === 1, 2000);
  expect(ptys[1].killed).toBe(true);
  expect(runner.session).toBeNull();
  expect(notices).toEqual([expect.stringContaining("Assist's OpenCode plugin")]);
  // Launches that needn't report run on.
  deps.makeLaunch = make;
  await runner.startFor(ws, "opencode");
  await new Promise((r) => setTimeout(r, 200));
  expect(ptys[2].killed).toBe(false);
});

test("until such a launch's plugin reports it started, nothing typed or pasted reaches it; then it all goes", async () => {
  const ws = openWorkspace("abc", "S");
  const holding: (string | null)[] = [];
  const pasted: string[] = [];
  runner.on("holding", (t: string | null) => holding.push(t));
  runner.on("paste", (t: string) => pasted.push(t));
  const make = deps.makeLaunch;
  deps.makeLaunch = async (...a) => ({ ...(await make(...a)), readyWithinMs: 5000 });
  await runner.startFor(ws, "opencode");
  expect(holding).toEqual([expect.stringContaining("Starting OpenCode's undo protection")]);
  runner.write("rm -rf");
  runner.paste("Make the drums louder\n"); // a quick action
  runner.write("\r");
  expect(ptys[0].written).toEqual([]);
  expect(pasted).toEqual([]);
  runner.resize(120, 40); // the window still sizes it
  runner.pluginReady(runner.launchId);
  expect(ptys[0].written).toEqual(["rm -rf", "\r"]);
  expect(pasted).toEqual(["Make the drums louder"]);
  expect(holding.at(-1)).toBeNull();
  runner.write("x");
  expect(ptys[0].written.at(-1)).toBe("x");
});

test("input held for a launch that never reports is dropped when it is stopped; the next launch starts clean", async () => {
  const ws = openWorkspace("abc", "S");
  const holding: (string | null)[] = [];
  const exited: unknown[] = [];
  runner.on("holding", (t: string | null) => holding.push(t));
  runner.on("exited", (e: unknown) => exited.push(e));
  const make = deps.makeLaunch;
  deps.makeLaunch = async (...a) => ({ ...(await make(...a)), readyWithinMs: 60 });
  await runner.startFor(ws, "opencode");
  runner.write("hello\r");
  await until(() => exited.length === 1, 2000);
  expect(ptys[0].written).toEqual([]);
  expect(holding.at(-1)).toBeNull();
  deps.makeLaunch = make;
  await runner.startFor(ws, "opencode");
  runner.write("hi");
  expect(ptys[1].written).toEqual(["hi"]);
});
