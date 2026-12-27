// The real journey for one agent (the Phase 3 done test): the real CLI with the app's launch spec, the real MCP
// servers, the real Live (an unsaved set).
// - Terminal (default): the CLI in a pty. It asks for a tempo change, waits for the turn to end through the agent's own
//   hook, undoes the turn through the set's history (Undo this turn) and checks the tempo is back; then checks the chat
//   id was saved and is used to resume. Only this harness reads the terminal (to answer first-run prompts); the app
//   never does.
// - Chat (--chat): the chat view's path. The runner starts a ChatSession on the agent's structured mode (a fresh chat),
//   asks for 121 BPM, waits for the session's turn-end, checks Live, undoes the turn through the set's history, then
//   restarts (a new session resuming the saved chat id) and asks what tempo it set: the reply must say 121.
// Run: AUDIAL_ROOT=<dir> ELECTRON_RUN_AS_NODE=1 electron dist/journey.js <claude|codex|opencode> [--chat]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareCodexHome, userCodexHome } from "../../src/main/agents/codex";
import { detectAgent } from "../../src/main/agents/detect";
import { buildLaunch } from "../../src/main/agents/launch";
import { ClaudeChat } from "../../src/main/chat/claude";
import { CodexChat } from "../../src/main/chat/codex";
import { OpenCodeChat } from "../../src/main/chat/opencode";
import { ChatSession } from "../../src/main/chat/session";
import { chatContextFor, promptContext } from "../../src/main/hub/context";
import { startHub } from "../../src/main/hub/server";
import { TurnTracker } from "../../src/main/hub/turns";
import { LiveConnection } from "../../src/main/live/client";
import { LiveMirror } from "../../src/main/live/mirror";
import { gateCommand, hookCommand, loadManifest, mcpServers } from "../../src/main/mcp/servers";
import { paths, undoDir } from "../../src/main/paths";
import { AgentRunner } from "../../src/main/runner";
import { preEditReply } from "../../src/main/undo/fence";
import { UndoStore } from "../../src/main/undo/store";
import { agentNotes, Undoer } from "../../src/main/undo/undoer";
import { loginShellEnv } from "../../src/main/shellenv";
import { nodePtyFactory } from "../../src/main/terminal/nodepty";
import { TerminalSession } from "../../src/main/terminal/session";
import type { ChatEvent } from "../../src/shared/chat";
import { hasTerminalView, type AgentId, type LaunchSpec, type Speed, type Workspace } from "../../src/shared/types";
import { chatFor, openWorkspace } from "../../src/main/workspace";

const argv = process.argv.slice(2);
const chatMode = argv.includes("--chat");
const agent = argv.find((a) => !a.startsWith("--")) as AgentId;
const logFile = path.join(process.env.JOURNEY_LOG_DIR || os.tmpdir(), `journey-${agent}${chatMode ? "-chat" : ""}.log`);
const t0 = Date.now();
const say = (m: string) => { const line = `[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`; console.log(line); fs.appendFileSync(logFile, line + "\n"); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, pred: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(100); }
  say(`ok: ${what}`);
}
const flat = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "").replace(/\s+/g, "");
const clip = (s: string, n = 120) => { const one = s.replace(/\s+/g, " ").trim(); return one.length > n ? one.slice(0, n) + "…" : one; };
/** Chat ids are shortened in the log. */
const short = (id: string | null | undefined) => (id ? `${id.slice(0, 8)}…` : String(id));
/** The work folder of the set last launched in: the only place the fence's gate lets Claude Code edit files. */
let workDir: string | null = null;

/** The parts both journeys share: the login shell's env, Live, the turn tracker, the set's history (where the Live tool
 * server records each change, and Undo this turn takes it back, as in the app) and the app's hub on its own socket. */
async function connect(onChatId: (a: AgentId, chatId: string) => void) {
  fs.writeFileSync(logFile, "");
  const env = await loginShellEnv();
  const p = paths();
  const sock = path.join("/tmp", `afl-journey-${process.pid}.sock`);
  const live = new LiveConnection({ sessionFile: p.liveSession });
  const mirror = new LiveMirror(live);
  const turns = new TurnTracker({ live, agent: () => agent, onTurnEnded: (_t, o) => { if (!o.late) return mirror.turnEnd(); } });
  const hub = await startHub(sock, {
    onLog: (e) => { turns.onToolEvent(e); if (e.phase === "end") say(`tool ${e.tool} ${e.ok ? "ok" : "error: " + e.error} (${e.ms} ms)`); },
    onHook: async (a, ev, payload, launch) => {
      say(`hook ${a}/${ev}`);
      if (ev === "pre-edit") return preEditReply(payload, workDir ? [workDir] : []); // as the app answers it
      // What the app's hook returns: the Live line (and, once, the undo note).
      if (ev === "prompt") {
        const interrupted = await turns.endTurn(a, {}, launch, { late: true });
        const note = turns.takeUndoNote(a);
        return promptContext(live.state, note, await mirror.changes({ interrupted: !!interrupted }));
      }
      await turns.endTurn(a, payload, launch);
      return "";
    },
  });
  turns.on("chat-id", ({ agent: a, chatId }: { agent: AgentId; chatId: string }) => { say(`chat id ${a} ${chatMode ? short(chatId) : chatId}`); onChatId(a, chatId); });
  live.start();
  await until("Live connected with a set id", () => live.state.connected && !!live.state.set_id, 10_000);
  if (live.state.file_path) throw new Error("open an unsaved set in Live for this test");
  const dir = undoDir(live.state.set_id!);
  const store = new UndoStore(dir);
  const history = new Undoer(store, live, agentNotes(store, turns), { log: say, liveChanging: () => mirror.hold(), liveChanged: () => mirror.keep() });
  /** The newest ended turn with an action in the history: what Undo this turn takes back. */
  const undoable = () => [...turns.turns].reverse().find((t) => t.endedAt && t.cards.some((c) => c.undoId));
  const undoTurn = async () => {
    const t = undoable();
    return t ? turns.undoTurn(t.id, history) : { ok: false as const, message: "no turn to undo" };
  };
  return { env, p, sock, live, mirror, turns, hub, undoable, undoTurn, manifest: loadManifest(),
    servers: mcpServers(sock, "journey", undefined, undefined, dir),
    freedom: (process.env.JOURNEY_FREEDOM as "ask" | "free" | "never") || "free",
    // The app's default speed is Fast; JOURNEY_SPEED=thorough runs with the user's own CLI settings.
    speed: (process.env.JOURNEY_SPEED === "thorough" ? "thorough" : "fast") as Speed };
}

/** Forget this set's chat for this agent, in the workspace (its state is in the app's folder) and in the set. */
async function forgetChat(ws: Workspace, live: LiveConnection): Promise<void> {
  delete ws.state.chats[agent];
  const state = path.join(paths().agentConfig, ws.id, "state.json");
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(state, JSON.stringify(ws.state, null, 2));
  const chats = await live.chatsFromSet();
  delete chats[agent];
  await live.call("lom.call", { target: "song", method: "set_data", args: ["audial.chats", JSON.stringify(chats)] });
  say("starting a fresh chat");
}

async function main() {
  if (!hasTerminalView(agent)) throw new Error(`${agent} runs only in the chat view in the app: run the journey with --chat`);
  let runner!: AgentRunner;
  const { env, p, sock, live, mirror, turns, hub, undoable, undoTurn, manifest, servers, freedom, speed } = await connect((a, id) => { void runner.onChatId(a, id); });
  const tempo0 = live.state.tempo!;
  const launches: LaunchSpec[] = [];
  let out = "";
  runner = new AgentRunner({
    terminal: () => new TerminalSession(nodePtyFactory),
    makeLaunch: async (a, ws, resumeId, newSessionId) => {
      const info = await detectAgent(a, env);
      if (!info.path) throw new Error(`${a} isn't installed`);
      workDir = ws.dir;
      const spec = buildLaunch({ agent: a, agentPath: info.path, agentVersion: info.version, workspace: ws, freedom, resumeId, newSessionId, speed,
        servers, manifest, hook: hookCommand(), gate: gateCommand(), appSocket: sock, presetsDir: p.presetsDir, configDir: path.join(p.agentConfig, ws.id) });
      // The test may pick OpenCode's model (the app uses the user's default); OpenCode takes -m provider/model.
      if (a === "opencode" && process.env.JOURNEY_OPENCODE_MODEL) spec.args.unshift("-m", process.env.JOURNEY_OPENCODE_MODEL);
      launches.push(spec);
      say(`launch ${a} ${spec.args.slice(0, 3).join(" ")} … in ${ws.dir}`);
      return spec;
    },
    env: async () => env, live, turns, agent: () => agent,
    style: () => "terminal", chat: () => { throw new Error("the journey runs the terminal"); }, configDir: (ws) => path.join(p.agentConfig, ws.id),
  });
  const answered = new Set<string>();
  let approvals = 0;
  runner.on("data", (d: string) => {
    out += d;
    fs.appendFileSync(logFile + ".pty", d);
    const f = flat(out.slice(-6000));
    const answer = (key: string, keys: string) => { if (!answered.has(key)) { answered.add(key); say(`answering ${key}`); setTimeout(() => runner.write(keys), 600); } };
    if (f.includes("Itrustthisfolder")) answer("claude trust", "\x1b[B\r");
    if (agent === "codex" && /Doyoutrust|trustthecontents|Allowcodextoworkinthisfolder/i.test(f)) answer("codex trust", "\r");
    if (/Doyouwanttoproceed|Allowthisaction|approvethis|Allowonce/i.test(f.slice(-800))) {
      approvals++;
      say(freedom === "ask" ? "approval prompt (expected in ask mode)" : "FINDING: an approval prompt appeared for a Live tool in free mode");
      answered.delete("approval"); answer("approval", "\r");
    }
  });
  runner.on("exited", (e) => say(`agent exited ${JSON.stringify(e)}`));
  runner.on("launch", (id: string) => turns.setLaunch(id));
  const ws0 = openWorkspace(live.state.set_id!, live.state.name ?? "");
  if (process.env.JOURNEY_FRESH === "1") await forgetChat(ws0, live);
  await runner.startFor(ws0, agent);
  const ws = runner.workspace!;
  if (path.basename(launches[0].file) !== agent) throw new Error(`started ${launches[0].file}, not ${agent}`);
  // let the CLI start and load its MCP servers
  let last = out.length;
  await sleep(8000);
  for (let i = 0; i < 20 && out.length !== last; i++) { last = out.length; await sleep(1000); }
  const prompt = "Use the audial-live tools to set the Live tempo to 123 BPM. Do nothing else.";
  say("typing the prompt");
  runner.write(prompt);
  await sleep(800);
  runner.write("\r");
  await until("Live tempo 123", () => live.state.tempo === 123, 240_000);
  await until("the turn ended through the agent's hook, its change in the history", () => !!undoable(), 120_000);
  const turn = undoable()!;
  const writes = turn.cards.filter((c) => c.kind !== "read");
  say(`cards: ${turn.cards.map((c) => `${c.tool}:${c.status}`).join(", ")}`);
  if (!writes.length) throw new Error("no card for the tempo change");
  const u = await undoTurn();
  if (!u.ok) throw new Error("undo failed: " + ("message" in u ? u.message : `${u.conflicts.length} changed since`));
  await until(`tempo back to ${tempo0}`, () => live.state.tempo === tempo0, 5000);
  await until("chat id saved", () => !!chatFor(ws, agent), agent === "claude" ? 1000 : 30_000);
  const chat = chatFor(ws, agent)!;
  await runner.restart();
  const resumed = launches.at(-1)!.args.join(" ");
  if (!resumed.includes(chat)) throw new Error(`restart didn't resume ${chat}: ${resumed}`);
  say(`resumed with ${chat}`);
  await sleep(4000);
  await runner.stop();
  live.stop();
  await hub.close();
  if (freedom === "ask" && !approvals) throw new Error("ask mode: the agent changed Live without asking");
  say(`PASS ${agent} (${freedom} mode, ${approvals} approval prompt(s))`);
  process.exit(0);
}

/** The processes this one started that are still running (the CLI, its MCP servers, OpenCode's server). */
function leftovers(): string[] {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
  const mine = new Set([process.pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) if (!mine.has(r.pid) && mine.has(r.ppid)) { mine.add(r.pid); grew = true; }
  }
  return rows.filter((r) => r.pid !== process.pid && mine.has(r.pid) && !r.cmd.startsWith("ps ")).map((r) => `${r.pid} ${clip(r.cmd, 60)}`);
}

async function mainChat() {
  let runner!: AgentRunner;
  const { env, p, sock, live, mirror, turns, hub, undoable, undoTurn, manifest, servers, freedom, speed } = await connect((a, id) => { void runner.onChatId(a, id); });
  const tempo0 = live.state.tempo!;
  const playing0 = !!live.state.playing;
  const target = 121;
  if (tempo0 === target) throw new Error(`Live is at ${target} BPM already: set another tempo first`);
  // OpenCode's default model is the user's; the journey picks one through the chat's model menu (as a producer would).
  const model = agent === "opencode" ? process.env.JOURNEY_OPENCODE_MODEL || null : null;
  const launches: LaunchSpec[] = [];
  const notices: string[] = [];
  const events = fs.createWriteStream(logFile + ".events.jsonl");
  let approvals = 0;
  const toolSeen = new Set<string>();
  runner = new AgentRunner({
    terminal: () => { throw new Error("the chat journey must not fall back to the terminal"); },
    makeLaunch: async (a, ws, resumeId, newSessionId, style) => {
      // As the app does: Codex in the app's own Codex home, signed in through a link to the user's.
      if (a === "codex") prepareCodexHome(p.codexHome, userCodexHome(env, os.homedir()));
      const info = await detectAgent(a, a === "codex" ? { ...env, CODEX_HOME: p.codexHome } : env);
      if (!info.path) throw new Error(`${a} isn't installed`);
      workDir = ws.dir;
      const spec = buildLaunch({ agent: a, agentPath: info.path, agentVersion: info.version, workspace: ws, freedom, resumeId, newSessionId, style, speed,
        servers, manifest, hook: hookCommand(), gate: gateCommand(), appSocket: sock, presetsDir: p.presetsDir, configDir: path.join(p.agentConfig, ws.id),
        codexHome: p.codexHome });
      launches.push(spec);
      say(`launch ${a} (${style}, ${speed}) ${path.basename(spec.file)} ${spec.args.slice(0, 2).join(" ")} … resume ${short(resumeId)}, new ${short(newSessionId)}`);
      return spec;
    },
    env: async () => env, live, turns, agent: () => agent,
    style: () => "chat",
    chat: (a, file) => new ChatSession({
      agent: a, logFile: file, context: chatContextFor(a, live, turns, mirror), // as the app does
      adapter: a === "claude" ? new ClaudeChat() : a === "codex" ? new CodexChat("journey") : new OpenCodeChat(),
    }),
    configDir: (ws) => path.join(p.agentConfig, ws.id),
  });
  runner.on("notice", (m: string) => { notices.push(m); say(`notice: ${m}`); });
  runner.on("exited", (e) => say(`agent exited ${JSON.stringify(e)}`));
  runner.on("launch", (id: string) => turns.setLaunch(id));
  runner.on("chat", (_seq: number, e: ChatEvent) => {
    events.write(JSON.stringify(e) + "\n");
    if (e.type === "ready") say(`chat ready (model ${e.model ?? "default"})`);
    else if (e.type === "model") say(`model ${e.model}`);
    else if (e.type === "error") say(`chat error: ${clip(e.text, 300)}`);
    else if (e.type === "tool") {
      const id = e.id.slice(0, 12);
      if (!toolSeen.has(e.id)) { toolSeen.add(e.id); say(`chat tool ${id} "${e.title ?? e.name}" started`); }
      if (e.detail && !toolSeen.has(e.id + ":detail")) { toolSeen.add(e.id + ":detail"); say(`chat tool ${id} detail: ${clip(e.detail, 100)}`); }
      if (e.status && e.status !== "running") say(`chat tool ${id} ${e.status}${e.output ? ": " + clip(e.output, 100) : ""}`);
    }
    else if (e.type === "turn-end") say(`chat turn-end (stopped ${e.stopped})`);
    else if (e.type === "permission") {
      // Shell commands and file changes keep the CLI's own questions in every mode: the journey didn't ask for one, so
      // it denies them. A Live or Audial tool asks only in "ask" mode, and the journey answers "once".
      const own = /Run a command|Change (a )?files?/.test(e.title);
      if (!own) approvals++;
      const why = own ? "the CLI's own question" : freedom === "ask" ? "expected in ask mode" : "FINDING: a Live tool asked in free mode";
      say(`approval asked (${why}): ${e.title} (${clip(e.detail, 80)}) -> ${own ? "deny" : "once"}`);
      const allow = !own;
      setTimeout(() => runner.chat?.answer(e.id, allow ? "once" : "deny"), 300);
    }
  });

  /** Sends one message and waits for the session's turn-end; returns the reply's text and timings. */
  const ask = async (text: string, ms: number) => {
    const chat = runner.chat;
    if (!chat) throw new Error("no chat session");
    const sent = Date.now();
    let tempoAt: number | null = null;
    const watch = setInterval(() => { if (tempoAt === null && live.state.tempo === target) tempoAt = Date.now() - sent; }, 50);
    let timer: NodeJS.Timeout | undefined;
    try {
      const ended = new Promise<{ stopped: boolean }>((resolve) => chat.once("turn-end", resolve));
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no turn-end within ${ms / 1000} s`)), ms); });
      if (!chat.send(text, [])) throw new Error("the chat refused the message (not ready, or a reply is running)");
      say(`sent: ${text}`);
      const { stopped } = await Promise.race([ended, timeout]);
      const item = chat.state.items.at(-1);
      const parts = item?.role === "assistant" ? item.parts : [];
      const reply = parts.filter((x) => x.kind === "text").map((x) => (x as { text: string }).text).join("\n");
      const errors = parts.filter((x) => x.kind === "error").map((x) => (x as { text: string }).text);
      const tools = parts.filter((x) => x.kind === "tool").map((x) => { const t = x as { title: string; status: string }; return `${t.title}:${t.status}`; });
      const took = Date.now() - sent;
      say(`reply after ${(took / 1000).toFixed(1)} s${tempoAt !== null ? `, Live at ${target} after ${(tempoAt / 1000).toFixed(1)} s` : ""}: "${clip(reply, 200)}"`);
      say(`tools: ${tools.join(", ") || "none"}${errors.length ? `; errors: ${errors.map((x) => clip(x, 200)).join(" | ")}` : ""}`);
      if (stopped) throw new Error("the turn was stopped");
      return { reply, took, tempoAt };
    } finally {
      clearInterval(watch);
      clearTimeout(timer);
    }
  };

  let r1: Awaited<ReturnType<typeof ask>> | null = null;
  let r2: Awaited<ReturnType<typeof ask>> | null = null;
  try {
    const ws0 = openWorkspace(live.state.set_id!, live.state.name ?? "");
    await forgetChat(ws0, live);
    await runner.startFor(ws0, agent);
    if (runner.style !== "chat" || !runner.chat) throw new Error(`the chat didn't start: ${notices.join(" / ") || "no notice"}`);
    if (path.basename(launches[0].file) !== agent) throw new Error(`started ${launches[0].file}, not ${agent}`);
    const ws = runner.workspace!;
    if (model) await runner.chat.setModel(model);

    // 1. A change in Live, and its undo through the tracker.
    r1 = await ask(`Set the tempo to ${target} BPM.`, 240_000);
    await until(`Live tempo ${target}`, () => live.state.tempo === target, 5000);
    await until("the turn ended in the tracker, its change in the history", () => !!undoable(), 30_000);
    const turn = undoable()!;
    say(`cards: ${turn.cards.map((c) => `${c.tool}:${c.status}`).join(", ")}`);
    if (!turn.cards.some((c) => c.kind !== "read")) throw new Error("no card for the tempo change");
    const u = await undoTurn();
    if (!u.ok) throw new Error("undo failed: " + ("message" in u ? u.message : `${u.conflicts.length} changed since`));
    await until(`tempo back to ${tempo0}`, () => live.state.tempo === tempo0, 5000);

    // 2. The chat id is saved for the set (in the workspace and in Live's set).
    await until("chat id saved in the workspace", () => !!chatFor(ws, agent), 30_000);
    const chatId = chatFor(ws, agent)!;
    const inSet = (await live.chatsFromSet())[agent];
    if (inSet !== chatId) throw new Error(`the set holds ${short(inSet)}, not ${short(chatId)}`);
    say(`chat id ${short(chatId)} saved in the workspace and the set`);

    // 3. A new session resumes it and remembers the change.
    const before = launches.length;
    const shown = runner.chat.state.items.length;
    await runner.restart();
    if (launches.length !== before + 1) throw new Error("restart didn't launch again");
    const spec = launches.at(-1)!;
    if (spec.chat?.resumeId !== chatId) throw new Error(`restart resumed ${short(spec.chat?.resumeId)}, not ${short(chatId)}`);
    if (runner.style !== "chat" || !runner.chat || notices.length) throw new Error(`the resumed chat didn't start: ${notices.join(" / ") || "no notice"}`);
    say(`resumed ${short(chatId)}; the transcript reopened with ${runner.chat.state.items.length} of ${shown} items`);
    if (model) await runner.chat.setModel(model);
    r2 = await ask("What tempo did you set before? Reply with just the number.", 240_000);
    if (!new RegExp(`\\b${target}\\b`).test(r2.reply)) throw new Error(`the resumed chat answered "${clip(r2.reply)}", not ${target}`);
    if (live.state.tempo !== tempo0) throw new Error(`the question changed Live's tempo to ${live.state.tempo}`);
  } finally {
    await runner.stop();
    // Leave Live as it was: no open turn, the tempo it had.
    try { await live.call("turn.end", {}, 10_000); } catch { /* none open */ }
    if (live.state.tempo !== tempo0) {
      const u = await undoTurn().catch(() => ({ ok: false }));
      await sleep(1500);
      if (live.state.tempo !== tempo0) await live.call("lom.set", { target: "song", props: { tempo: tempo0 } }).catch(() => {});
      await sleep(1500);
      say(`restored the tempo (${u.ok ? "undo" : "set"}): now ${live.state.tempo}`);
    }
    // Starting playback isn't an undo step in Live, so the undo leaves it running.
    if (!playing0 && live.state.playing) {
      await live.call("lom.call", { target: "song", method: "stop_playing" }).catch(() => {});
      await sleep(1000);
      say(`FINDING: the agent started playback; stopped it (playing now ${!!live.state.playing})`);
    }
    await sleep(3000); // the adapters' kill timers (SIGTERM / SIGKILL after 2 s)
    const left = leftovers();
    say(left.length ? `FINDING: processes still running: ${left.join(" | ")}` : "no processes left running");
    events.end();
    live.stop();
    await hub.close();
  }
  if (freedom === "ask" && !approvals) throw new Error("ask mode: the agent changed Live without asking");
  say(`PASS ${agent} chat (${freedom} mode, ${speed}, ${approvals} approval(s)): change in ${((r1!.tempoAt ?? r1!.took) / 1000).toFixed(1)} s, ` +
    `turn ${(r1!.took / 1000).toFixed(1)} s, resumed reply ${(r2!.took / 1000).toFixed(1)} s`);
  process.exit(0);
}

(chatMode ? mainChat() : main()).catch(async (e) => { say(`FAIL ${agent}${chatMode ? " chat" : ""}: ${e?.message ?? e}`); process.exit(1); });
