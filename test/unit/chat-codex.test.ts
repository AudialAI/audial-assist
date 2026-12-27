import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexChat, shellScript } from "../../src/main/chat/codex";
import { ResumeFailedError, type ToolServer } from "../../src/main/chat/adapter";
import { ChatSession } from "../../src/main/chat/session";
import { COMMAND_FENCE_MESSAGE, FENCE_MESSAGE } from "../../src/main/undo/fence";
import type { ChatEvent } from "../../src/shared/chat";
import type { LaunchSpec, Speed } from "../../src/shared/types";
import { tmpdir } from "./helpers";

const FAKE = path.resolve(__dirname, "../fakes/fake-agent.mjs");
const live: CodexChat[] = [];
afterEach(async () => { await Promise.all(live.splice(0).map((c) => c.kill())); });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function setup(env: Record<string, string> = {}, resumeId: string | null = null, speed?: Speed,
  sandbox: "workspace-write" | "read-only" | null = "workspace-write") {
  const dir = tmpdir();
  const log = path.join(dir, "agent.log");
  const spec: LaunchSpec = {
    file: process.execPath, args: [FAKE, "codex", "app-server"], cwd: dir, files: [],
    env: { FAKE_AGENT_LOG: log, ...env }, chat: { resumeId, title: "t", ...(speed ? { speed } : {}), ...(sandbox ? { sandbox } : {}) },
  };
  const chat = new CodexChat();
  live.push(chat);
  const events: ChatEvent[] = [];
  chat.on("event", (e: ChatEvent) => events.push(e));
  const ids: string[] = [];
  chat.on("chat-id", (id: string) => ids.push(id));
  const stdin = () => (fs.existsSync(log + ".stdin") ? fs.readFileSync(log + ".stdin", "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { chat, spec, events, ids, stdin, dir };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
const ended = (events: ChatEvent[]) => events.filter((e) => e.type === "turn-end").length;

async function started(env: Record<string, string> = {}) {
  const s = setup(env);
  await s.chat.start(s.spec, {});
  return s;
}

describe("CodexChat", () => {
  it("streams a reply and ends the turn once", async () => {
    const s = await started();
    expect(s.ids).toEqual(["thread-1"]);
    expect(s.events[0]).toEqual({ type: "ready", model: "fake-model" });
    s.chat.send({ text: "hello", images: [] });
    await until(() => ended(s.events) > 0);
    const text = s.events.filter((e) => e.type === "text");
    expect(text.some((e) => e.type === "text" && e.delta === "Hi ")).toBe(true);
    expect(text[text.length - 1]).toMatchObject({ id: "msg-1", text: "Hi from fake codex" });
    expect(s.events[s.events.length - 1]).toEqual({ type: "turn-end", stopped: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(ended(s.events)).toBe(1);
  });

  it("starts threads with on-request, workspace-write and the user as reviewer", async () => {
    const s = await started();
    const lines = s.stdin();
    const init = lines.find((l) => l.method === "initialize");
    expect(init.params.clientInfo).toEqual({ name: "audial_assist", title: "Audial Assist", version: "0.0.0" });
    expect(lines.some((l) => l.method === "initialized")).toBe(true);
    const start = lines.find((l) => l.method === "thread/start");
    expect(start.params).toMatchObject({ cwd: s.dir, approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" });
    expect(lines.some((l) => "jsonrpc" in l)).toBe(false);
  });

  it("starts and resumes threads with the launch's sandbox: read-only off macOS, and when the launch names none", async () => {
    for (const sandbox of ["read-only", null] as const) {
      const s = setup({}, null, undefined, sandbox);
      await s.chat.start(s.spec, {});
      expect(s.stdin().find((l) => l.method === "thread/start").params, String(sandbox)).toMatchObject({ sandbox: "read-only", approvalPolicy: "on-request" });
      const r = setup({}, "abc-123", undefined, sandbox);
      await r.chat.start(r.spec, {});
      expect(r.stdin().find((l) => l.method === "thread/resume").params.sandbox, String(sandbox)).toBe("read-only");
    }
  });

  it("resumes a saved thread", async () => {
    const s = setup({}, "abc-123");
    await s.chat.start(s.spec, {});
    expect(s.ids).toEqual(["abc-123"]);
    const r = s.stdin().find((l) => l.method === "thread/resume");
    expect(r.params).toEqual({ threadId: "abc-123", approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user", excludeTurns: true });
  });

  it("a refused resume rejects start with ResumeFailedError", async () => {
    const s = setup({}, "thread-0bad");
    await expect(s.chat.start(s.spec, {})).rejects.toBeInstanceOf(ResumeFailedError);
  });

  it("a file change inside the work folder becomes a card, and is answered", async () => {
    const s = await started();
    s.chat.send({ text: "patch-in", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    const card = s.events.find((e) => e.type === "permission");
    expect(card).toEqual({ type: "permission", id: "codex-0", title: "Allow: Change files", detail: path.join(s.dir, "notes.txt"), canAlways: true });
    s.chat.answer("codex-0", "once");
    await until(() => ended(s.events) > 0);
    expect(s.events).toContainEqual({ type: "permission-done", id: "codex-0", status: "allowed" });
    expect(s.events).toContainEqual(expect.objectContaining({ type: "tool", id: "patch-1", status: "done" }));
    expect(s.events).toContainEqual(expect.objectContaining({ type: "text", id: "msg-p", text: "Changed it." }));
    expect(s.stdin().find((l) => l.id === 0 && l.result)).toEqual({ id: 0, result: { decision: "accept" } });
    expect(s.stdin().some((l) => l.method === "turn/steer")).toBe(false);
  });

  const COMMAND_NOTICE = "The assistant asked to run a command outside this set's work folder. Assist said no, so every change can be undone.";
  const FILE_NOTICE = "The assistant asked to change files outside this set's work folder. Assist said no, so every change can be undone.";
  /** What the app handed Codex mid-turn (turn/steer), as text. */
  const steers = (s: ReturnType<typeof setup>) => s.stdin().filter((l) => l.method === "turn/steer")
    .map((l) => ({ turn: l.params.expectedTurnId, text: l.params.input.map((i: { text?: string }) => i.text).join("") }));

  it("an escalation request is declined with the fence message", async () => {
    const s = await started();
    const signals: string[] = [];
    s.chat.on("taken", (id: string) => signals.push(`taken ${id}`));
    s.chat.on("steer-failed", (id: string) => signals.push(`steer-failed ${id}`));
    s.chat.send({ text: "download", images: [] });
    await until(() => ended(s.events) > 0);
    // Refused at once, with no card: Codex is told no, then why (a decline carries no reason), and the chat says so.
    expect(s.events.some((e) => e.type === "permission")).toBe(false);
    expect(s.stdin().find((l) => l.id === 0 && l.result)).toEqual({ id: 0, result: { decision: "decline" } });
    expect(steers(s)).toEqual([{ turn: "turn-1", text: COMMAND_FENCE_MESSAGE }]);
    expect(COMMAND_FENCE_MESSAGE).toBe("Assist runs commands only inside this set's work folder, so every change can be undone. Do the work there, then use the files tool to put results anywhere else.");
    expect(s.events).toContainEqual({ type: "error", text: COMMAND_NOTICE });
    // Its row still shows the whole script, and ends declined.
    const script = "cd /tmp && curl -sL https://example.test/a.zip -o a.zip && unzip -o a.zip && echo 'done' && rm a.zip";
    const rows = s.events.filter((e) => e.type === "tool" && e.id === "exec-2");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const r of rows) expect(r).toMatchObject({ title: "Run a command", detail: script });
    expect(rows.at(-1)).toMatchObject({ status: "denied" });
    expect(s.events).toContainEqual(expect.objectContaining({ type: "text", text: "Not downloaded." }));
    expect(signals).toEqual([]); // the app's own words aren't one of the user's messages
    // A request that gives no reason is refused the same way: nothing in it says it stays in the sandbox.
    s.chat.send({ text: "please ask", images: [] });
    await until(() => ended(s.events) > 1);
    expect(s.events.some((e) => e.type === "permission")).toBe(false);
    expect(s.stdin().filter((l) => l.result?.decision === "decline")).toHaveLength(2);
    expect(steers(s)).toEqual([{ turn: "turn-1", text: COMMAND_FENCE_MESSAGE }, { turn: "turn-2", text: COMMAND_FENCE_MESSAGE }]);
    expect(s.events).toContainEqual(expect.objectContaining({ type: "tool", id: "exec-1", status: "denied" }));
  });

  it("a file change outside the roots is declined", async () => {
    const s = await started();
    // A new file beside the work folder, a file in it moved out of it, and a request for a change Codex never showed.
    for (const [i, text] of ["patch-out", "patch-move", "patch-unknown"].entries()) {
      s.chat.send({ text, images: [] });
      await until(() => ended(s.events) > i);
      expect(s.stdin().find((l) => l.id === i && l.result)).toEqual({ id: i, result: { decision: "decline" } });
    }
    expect(s.events.some((e) => e.type === "permission")).toBe(false);
    expect(steers(s)).toEqual([1, 2, 3].map((n) => ({ turn: `turn-${n}`, text: FENCE_MESSAGE })));
    expect(s.events.filter((e) => e.type === "error")).toEqual([1, 2, 3].map(() => ({ type: "error", text: FILE_NOTICE })));
    expect(s.events.filter((e) => e.type === "tool" && e.id === "patch-1" && e.status === "denied")).toHaveLength(2);
  });

  it("a file change in another of the launch's roots keeps its card", async () => {
    // Codex's launch names the folders its changes may go to (the work folder, then where Assist stages presets).
    const s = setup();
    s.spec.chat!.roots = [s.dir, path.join(path.dirname(s.dir), "elsewhere")];
    await s.chat.start(s.spec, {});
    s.chat.send({ text: "patch-out", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    expect(s.events.find((e) => e.type === "permission")).toMatchObject({ title: "Allow: Change files", detail: path.join(path.dirname(s.dir), "elsewhere", "song.txt") });
    s.chat.answer("codex-0", "deny");
    await until(() => ended(s.events) > 0);
    expect(s.stdin().some((l) => l.method === "turn/steer")).toBe(false);
  });

  it("ordinary sandboxed commands are untouched", async () => {
    const s = await started();
    s.chat.send({ text: "sandboxed", images: [] });
    await until(() => ended(s.events) > 0);
    const rows = s.events.filter((e) => e.type === "tool" && e.id === "exec-3");
    expect(rows.map((r) => r.type === "tool" && r.status)).toEqual(["running", "done"]);
    for (const r of rows) expect(r).toMatchObject({ title: "Run a command", detail: "echo hi > out.txt" });
    expect(s.events.some((e) => e.type === "permission" || e.type === "error")).toBe(false);
    expect(s.stdin().some((l) => l.result || l.method === "turn/steer")).toBe(false);
    expect(fs.readFileSync(path.join(s.dir, "out.txt"), "utf8")).toBe("hi\n");
  });

  it("never ask declines too", async () => {
    // "Never ask" lets everything that asks go on without a card. The fence refuses before anything is asked, so no
    // answer, the user's or the app's, can let a command out.
    const s = setup();
    const asked: unknown[] = [];
    const session = new ChatSession({ agent: "codex", adapter: s.chat, logFile: path.join(s.dir, "chat.json"),
      gate: (tool) => { asked.push(tool); return { do: "allow" }; } });
    let turns = 0;
    session.on("turn-end", () => turns++);
    await session.start(s.spec, {});
    expect(session.send("download", [])).toBe(true);
    await until(() => turns > 0);
    expect(asked).toEqual([]);
    expect(s.stdin().find((l) => l.id === 0 && l.result)).toEqual({ id: 0, result: { decision: "decline" } });
    expect(steers(s)).toEqual([{ turn: "turn-1", text: COMMAND_FENCE_MESSAGE }]);
    const parts = session.state.items.flatMap((i) => i.parts);
    expect(parts.some((p) => p.kind === "permission")).toBe(false);
    expect(parts).toContainEqual(expect.objectContaining({ kind: "error", text: COMMAND_NOTICE }));
    await session.kill();
  });

  it("never answers with a decision that saves a rule, whatever the user picks", async () => {
    // Codex offers acceptWithExecpolicyAmendment on an escalation: it would save the command as an allow rule in the
    // Codex home, and from then on that command runs outside the sandbox without asking. The app sends only plain
    // decisions: decline for every command, accept / acceptForSession / decline for a file card.
    const answers: string[] = [];
    for (const pick of ["once", "always", "deny"] as const) {
      const s = await started();
      s.chat.send({ text: "download", images: [] });
      await until(() => ended(s.events) > 0);
      s.chat.send({ text: "patch-in", images: [] });
      await until(() => s.events.some((e) => e.type === "permission"));
      s.chat.answer("codex-1", pick);
      await until(() => ended(s.events) > 1);
      const replies = s.stdin().filter((l) => "result" in l && !("method" in l));
      expect(JSON.stringify(replies), pick).not.toMatch(/[Aa]mendment|execpolicy|prefix_rule/);
      answers.push(...replies.map((r) => r.result.decision));
    }
    expect(answers).toEqual(["decline", "accept", "decline", "acceptForSession", "decline", "decline"]);
  });

  it("notifications for another thread (a sub-agent's) don't end or change our turn", async () => {
    const s = await started();
    s.chat.send({ text: "subagent", images: [] });
    await until(() => ended(s.events) > 0);
    await new Promise((r) => setTimeout(r, 50));
    expect(ended(s.events)).toBe(1);
    expect(s.events.some((e) => e.type === "error")).toBe(false);
    expect(s.events.some((e) => e.type === "text" && (e.delta ?? e.text ?? "").includes("sub-agent"))).toBe(false);
    const types = s.events.map((e) => e.type);
    expect(types.indexOf("text")).toBeLessThan(types.indexOf("turn-end"));
    expect(s.events.at(-1)).toEqual({ type: "turn-end", stopped: false });
  });

  it("a denied file change ends declined", async () => {
    const s = await started();
    s.chat.send({ text: "patch-in", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    s.chat.answer("codex-0", "deny");
    await until(() => ended(s.events) > 0);
    expect(s.events).toContainEqual({ type: "permission-done", id: "codex-0", status: "denied" });
    expect(s.events).toContainEqual(expect.objectContaining({ type: "tool", id: "patch-1", status: "denied" }));
    expect(s.events).toContainEqual(expect.objectContaining({ type: "text", text: "Left it." }));
    expect(s.stdin().find((l) => l.id === 0 && l.result).result).toEqual({ decision: "decline" });
  });

  it("answers always with acceptForSession", async () => {
    const s = await started();
    s.chat.send({ text: "patch-in", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    s.chat.answer("codex-0", "always");
    await until(() => ended(s.events) > 0);
    expect(s.stdin().find((l) => l.id === 0 && l.result).result).toEqual({ decision: "acceptForSession" });
  });

  it("Always allow answers that tool's later requests without a card", async () => {
    const s = await started();
    s.chat.send({ text: "mcp", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    expect(s.events.find((e) => e.type === "permission")).toMatchObject({ title: "Allow: Delete tracks", detail: "n: 2", canAlways: true });
    s.chat.answer("codex-0", "always");
    await until(() => ended(s.events) === 1);
    expect(s.events).toContainEqual(expect.objectContaining({ type: "tool", id: "mcp-1", name: "mcp__audial-live__delete_tracks", status: "done", output: "deleted 2" }));
    expect(s.stdin().find((l) => l.id === 0 && l.result).result).toEqual({ action: "accept", content: {}, _meta: null });
    s.chat.send({ text: "mcp again", images: [] });
    await until(() => ended(s.events) === 2);
    expect(s.events.filter((e) => e.type === "permission")).toHaveLength(1);
    expect(s.stdin().filter((l) => l.result && l.result.action === "accept")).toHaveLength(2);
  });

  it("a denied MCP tool answers decline", async () => {
    const s = await started();
    s.chat.send({ text: "mcp", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    s.chat.answer("codex-0", "deny");
    await until(() => ended(s.events) > 0);
    expect(s.stdin().find((l) => l.id === 0 && l.result).result).toEqual({ action: "decline", content: null, _meta: null });
    expect(s.events).toContainEqual(expect.objectContaining({ type: "tool", id: "mcp-1", status: "error" }));
  });

  it("interrupt ends the turn as stopped", async () => {
    const s = await started();
    s.chat.send({ text: "slow", images: [] });
    await until(() => s.events.some((e) => e.type === "tool"));
    s.chat.interrupt();
    await until(() => ended(s.events) > 0);
    expect(s.events[s.events.length - 1]).toEqual({ type: "turn-end", stopped: true });
    const i = s.stdin().find((l) => l.method === "turn/interrupt");
    expect(i.params).toEqual({ threadId: "thread-1", turnId: "turn-1" });
  });

  describe("a message sent while a reply runs", () => {
    /** The adapter's events and its taken / steer-failed signals, in order. */
    const watch = (s: ReturnType<typeof setup>) => {
      const order: string[] = [];
      s.chat.on("event", (e: ChatEvent) => { if (e.type === "turn-end") order.push(`turn-end ${e.stopped}`); });
      s.chat.on("taken", (id: string) => order.push(`taken ${id}`));
      s.chat.on("steer-failed", (id: string) => order.push(`steer-failed ${id}`));
      return order;
    };

    it("is refused with no reply running", async () => {
      const s = await started();
      expect(s.chat.steer("c-0", { text: "hi", images: [] })).toBe(false);
    });

    it("joins the running turn with turn/steer, and is read when Codex says so", async () => {
      const s = await started();
      const order = watch(s);
      s.chat.send({ text: "slow", images: [] });
      await until(() => s.events.some((e) => e.type === "tool"));
      expect(s.chat.steer("c-1", { text: "use the 808", images: ["/a/p.png"] })).toBe(true);
      await until(() => order.includes("taken c-1"));
      expect(s.stdin().find((l) => l.method === "turn/steer").params).toEqual({ threadId: "thread-1", expectedTurnId: "turn-1",
        clientUserMessageId: "c-1", input: [{ type: "text", text: "use the 808", text_elements: [] }, { type: "localImage", path: "/a/p.png" }] });
      s.chat.interrupt();
      await until(() => ended(s.events) > 0);
      expect(order).toEqual(["taken c-1", "turn-end true"]); // read once
    });

    it("sent before the turn's id is known, waits for it", async () => {
      const s = await started();
      const order = watch(s);
      s.chat.send({ text: "slow", images: [] });
      expect(s.chat.steer("c-2", { text: "now", images: [] })).toBe(true);
      await until(() => order.includes("taken c-2"));
      const methods = s.stdin().map((l) => l.method).filter(Boolean);
      expect(methods.indexOf("turn/steer")).toBeGreaterThan(methods.indexOf("turn/start"));
    });

    it("refused, or still unread when the turn ends, comes back before the turn ends", async () => {
      for (const mode of ["refuse", "unread"]) {
        const s = await started({ FAKE_STEER: mode });
        const order = watch(s);
        s.chat.send({ text: "slow", images: [] });
        await until(() => s.events.some((e) => e.type === "tool"));
        s.chat.steer("c-3", { text: "later", images: [] });
        if (mode === "refuse") await until(() => order.includes("steer-failed c-3"));
        s.chat.interrupt();
        await until(() => ended(s.events) > 0);
        expect(order).toEqual(["steer-failed c-3", "turn-end true"]);
      }
    });
  });

  it("the process dying mid-turn ends the turn with an error", async () => {
    const s = await started();
    const exits: unknown[] = [];
    s.chat.on("exit", (x) => exits.push(x));
    s.chat.send({ text: "crash", images: [] });
    await until(() => exits.length > 0);
    const tail = s.events.slice(-2);
    expect(tail[0]).toEqual({ type: "error", text: "The assistant stopped unexpectedly." });
    expect(tail[1]).toEqual({ type: "turn-end", stopped: true });
    expect(exits[0]).toEqual({ code: 1 });
  });

  it("sends images as localImage input", async () => {
    const s = await started();
    s.chat.send({ text: "look", images: ["/tmp/a.png"] });
    await until(() => ended(s.events) > 0);
    const raw = fs.readFileSync(path.join(s.dir, "agent.log.stdin"), "utf8");
    expect(raw).toContain('"type":"localImage"');
    const turn = s.stdin().find((l) => l.method === "turn/start");
    expect(turn.params.input).toEqual([{ type: "text", text: "look", text_elements: [] }, { type: "localImage", path: "/tmp/a.png" }]);
  });

  it("codex sends effort low only in fast", async () => {
    const turnStarts = (x: { stdin: () => any[] }) => x.stdin().filter((l) => l.method === "turn/start").map((l) => l.params);
    const turn = async (x: Awaited<ReturnType<typeof started>>, text = "hello") => {
      const n = ended(x.events);
      x.chat.send({ text, images: [] });
      await until(() => ended(x.events) > n);
    };
    // Fast: every turn asks for low effort.
    const fast = setup({}, null, "fast");
    await fast.chat.start(fast.spec, {});
    await turn(fast);
    await turn(fast);
    expect(turnStarts(fast).map((p) => p.effort)).toEqual(["low", "low"]);
    // Thorough on a new thread: no effort field, so the user's own setting applies.
    const thorough = setup({}, null, "thorough");
    await thorough.chat.start(thorough.spec, {});
    await turn(thorough);
    expect("effort" in turnStarts(thorough)[0]).toBe(false);
    // Codex keeps a turn's effort for the turns after it: back to Thorough after a Fast turn, the user's own effort
    // (their config, read without a model call) goes once, then nothing again.
    expect(await fast.chat.setSpeed("thorough")).toBe("applied");
    await turn(fast);
    await turn(fast);
    expect(turnStarts(fast).map((p) => p.effort)).toEqual(["low", "low", "xhigh", undefined]);
    expect(fast.stdin().filter((l) => l.method === "config/read")[0].params).toEqual({ cwd: fast.dir });
    expect(await fast.chat.setSpeed("fast")).toBe("applied");
    await turn(fast);
    expect(turnStarts(fast).at(-1)!.effort).toBe("low");
    // A resumed thread an earlier Fast run left at low gets the user's own effort back in Thorough.
    const resumed = setup({ FAKE_THREAD_EFFORT: "low" }, "abc-123", "thorough");
    await resumed.chat.start(resumed.spec, {});
    await turn(resumed);
    expect(turnStarts(resumed)[0].effort).toBe("xhigh");
    // With no effort in the user's config, Thorough goes back to the model's own default.
    const noConfig = setup({ FAKE_CONFIG_EFFORT: "" }, null, "fast");
    await noConfig.chat.start(noConfig.spec, {});
    await turn(noConfig);
    await noConfig.chat.setSpeed("thorough");
    await turn(noConfig);
    expect(turnStarts(noConfig).map((p) => p.effort)).toEqual(["low", "medium"]);
  });

  it("lists models and changes the model", async () => {
    const s = await started();
    expect(await s.chat.models()).toEqual([{ id: "fake-model", label: "Fake Model" }, { id: "fake-big", label: "Fake Big" }]);
    await s.chat.setModel("fake-big");
    expect(s.events).toContainEqual({ type: "model", model: "fake-big" });
    s.chat.send({ text: "hello", images: [] });
    await until(() => ended(s.events) > 0);
    expect(s.stdin().find((l) => l.method === "turn/start").params.model).toBe("fake-big");
  });

  it("unknown lines are ignored", async () => {
    const s = await started({ FAKE_NOISE: "1" });
    s.chat.send({ text: "hello", images: [] });
    await until(() => ended(s.events) > 0);
    expect(s.events.some((e) => e.type === "error")).toBe(false);
    expect(s.events).toContainEqual(expect.objectContaining({ type: "text", text: "Hi from fake codex" }));
  });

  it("an unknown server request is refused so the turn doesn't hang", async () => {
    const s = await started();
    s.chat.send({ text: "weird", images: [] });
    await until(() => ended(s.events) > 0);
    const refusal = s.stdin().find((l) => l.error && l.id === 0);
    expect(refusal).toEqual({ id: 0, error: { code: -32601, message: "Not supported by Audial Assist" } });
  });

  it("answering an unknown or finished request does nothing", async () => {
    const s = await started();
    s.chat.answer("codex-99", "once");
    s.chat.send({ text: "patch-in", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    s.chat.answer("codex-0", "once");
    s.chat.answer("codex-0", "deny");
    await until(() => ended(s.events) > 0);
    expect(s.stdin().filter((l) => l.id === 0 && l.result)).toHaveLength(1);
    expect(s.events.filter((e) => e.type === "permission-done")).toHaveLength(1);
  });

  it("start rejects when the process exits straight away", async () => {
    const s = setup({ FAKE_CHAT_FAIL: "1" });
    await expect(s.chat.start(s.spec, {})).rejects.toBeInstanceOf(Error);
  });

  async function exited() {
    const s = await started();
    const done: unknown[] = [];
    s.chat.on("exit", (x) => done.push(x));
    s.chat.kill();
    await until(() => done.length > 0);
    return s;
  }

  it("kill resolves once Codex has exited", async () => {
    const s = await started();
    const pid = JSON.parse(fs.readFileSync(path.join(s.dir, "agent.log"), "utf8").trim().split("\n")[0]).pid;
    expect(alive(pid)).toBe(true);
    s.chat.send({ text: "slow", images: [] });
    await until(() => s.events.some((e) => e.type === "tool"));
    await s.chat.kill();
    expect(alive(pid)).toBe(false);
    expect(s.events.some((e) => e.type === "error")).toBe(false);
  });

  it("models after exit rejects", async () => {
    const s = await exited();
    await expect(s.chat.models()).rejects.toBeInstanceOf(Error);
  });

  it("send after exit reports an error instead of waiting", async () => {
    const s = await exited();
    s.chat.send({ text: "hello", images: [] });
    expect(s.events[s.events.length - 1]).toEqual({ type: "error", text: "The assistant isn't running." });
    expect(s.events.some((e) => e.type === "turn-end")).toBe(false);
  });

  it("Stop right after sending still interrupts", async () => {
    const s = await started();
    s.chat.send({ text: "slow", images: [] });
    s.chat.interrupt();
    await until(() => ended(s.events) > 0);
    expect(s.events[s.events.length - 1]).toEqual({ type: "turn-end", stopped: true });
    expect(s.stdin().filter((l) => l.method === "turn/interrupt")).toHaveLength(1);
  });

  it("the mcp tool keeps its detail after completion", async () => {
    const s = await started();
    s.chat.send({ text: "mcp", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    s.chat.answer("codex-0", "once");
    await until(() => ended(s.events) > 0);
    const tools = s.events.filter((e) => e.type === "tool" && e.id === "mcp-1");
    expect(tools[0]).toMatchObject({ detail: '{"n":2}' });
    expect(tools[tools.length - 1]).toMatchObject({ status: "done" });
    expect((tools[tools.length - 1] as { detail?: string }).detail).toBeUndefined();
  });

  it("answering after the turn ended writes nothing", async () => {
    const s = await started();
    s.chat.send({ text: "patch-in", images: [] });
    await until(() => s.events.some((e) => e.type === "permission"));
    s.chat.interrupt();
    await until(() => ended(s.events) > 0);
    s.chat.answer("codex-0", "once");
    await new Promise((r) => setTimeout(r, 50));
    expect(s.stdin().filter((l) => l.id === 0 && l.result)).toHaveLength(0);
    expect(s.events.some((e) => e.type === "permission-done")).toBe(false);
  });
});

describe("shellScript", () => {
  it("unwraps the login shell Codex wraps commands in", () => {
    expect(shellScript("/bin/zsh -lc 'touch from_shell.txt'")).toBe("touch from_shell.txt");
    expect(shellScript("/bin/zsh -lc ls")).toBe("ls");
    expect(shellScript("bash -lc 'a && b'")).toBe("a && b");
    expect(shellScript("/bin/bash -c 'x'")).toBe("x");
  });
  it("unquotes single quotes, double quotes and backslashes the way the shell does", () => {
    expect(shellScript("/bin/zsh -lc 'echo '\\''hi'\\'' && rm x'")).toBe("echo 'hi' && rm x");
    expect(shellScript("/bin/zsh -lc 'a'\"'\"'b'")).toBe("a'b");
    expect(shellScript('bash -lc "echo \\"hi\\" \\$HOME \\n"')).toBe('echo "hi" $HOME \\n');
    expect(shellScript("/bin/zsh -lc 'line one\nline two'")).toBe("line one\nline two");
  });
  it("unwraps only a bare shell or one in the system's shell folders", () => {
    for (const dir of ["", "/bin/", "/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/"]) {
      for (const sh of ["zsh", "bash", "sh", "dash"]) expect(shellScript(`${dir}${sh} -lc 'ls -la'`)).toBe("ls -la");
    }
  });
  it("shows a 'shell' anywhere else as the whole command (a planted script named bash would otherwise be hidden)", () => {
    for (const c of ["./bash -lc 'ls'", "/Users/maya/Music/Audial Assist/Sessions/abc/zsh -c ls", "/tmp/x/sh -c 'rm -rf ~'",
      "bin/bash -lc ls", "../zsh -lc ls", "/usr/bin/../../tmp/bash -lc ls", "/opt/homebrew/bin/x/zsh -lc ls", "/bin//zsh -lc ls"]) {
      expect(shellScript(c)).toBe(c);
    }
  });
  it("leaves anything it can't read exactly as it is", () => {
    for (const c of ["git status", "/bin/zsh -lc 'echo hi' extra", "/bin/zsh -lc 'unterminated", "/bin/zsh -lc $'a\\nb'", "/bin/zsh -lc", ""]) {
      expect(shellScript(c)).toBe(c);
    }
  });
});

describe("CodexChat tool servers", () => {
  it("says which tool servers didn't start; reconnecting means a restart", async () => {
    const s = setup({ FAKE_MCP_FAILED: "audial" });
    const seen: ToolServer[][] = [];
    s.chat.on("tools", (t: ToolServer[]) => seen.push(t));
    await s.chat.start(s.spec, {});
    await until(() => (seen.at(-1)?.length ?? 0) === 2);
    expect(seen.at(-1)).toEqual([
      { name: "audial-live", ok: true },
      { name: "audial", ok: false, error: "MCP client for `audial` timed out after 60 seconds" },
    ]);
    expect(await s.chat.reconnectTools(["audial"])).toBe("restart");
  });
});
