// The OpenCode 2 chat adapter, against a stand-in for OpenCode 2.7's server (test/fakes/fake-chat-opencode2.mjs).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { OpenCode2Chat, patternCovers } from "../../src/main/chat/opencode2";
import { ResumeFailedError, type ToolServer } from "../../src/main/chat/adapter";
import type { ChatEvent } from "../../src/shared/chat";
import type { LaunchSpec } from "../../src/shared/types";
import { tmpdir, WIN } from "./helpers";

const AGENT = path.resolve("test/fakes/fake-agent.mjs");
const live: OpenCode2Chat[] = [];
const dirs: string[] = [];

function setup(extra: Record<string, string> = {}) {
  const dir = tmpdir();
  dirs.push(dir);
  const cfg = path.join(dir, "cfg");
  fs.mkdirSync(cfg, { recursive: true });
  const logFile = path.join(dir, "log");
  const cwd = path.join(dir, "set");
  fs.mkdirSync(cwd);
  const spec: LaunchSpec = {
    file: process.execPath, args: [AGENT, "opencode", "serve", "--hostname", "127.0.0.1", "--port", "0"], cwd, files: [],
    env: { FAKE_AGENT_LOG: logFile, FAKE_OPENCODE_VERSION: "2.7.0", OPENCODE_CONFIG: path.join(cfg, "opencode.json"),
      OPENCODE_CONFIG_DIR: path.join(cfg, "opencode-chat"), ...extra },
    chat: { resumeId: null, title: "Set 1" },
  };
  return { spec, logFile, cwd, cfg };
}

function make() {
  const c = new OpenCode2Chat();
  live.push(c);
  const events: ChatEvent[] = [];
  const exits: unknown[] = [];
  c.on("event", (e: ChatEvent) => events.push(e));
  c.on("exit", (x) => exits.push(x));
  return { c, events, exits };
}

async function until(fn: () => boolean, ms = 8000) {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

const ended = (events: ChatEvent[]) => events.filter((e) => e.type === "turn-end");
const lines = (logFile: string, ext: string) => (fs.existsSync(logFile + ext) ? fs.readFileSync(logFile + ext, "utf8").split("\n").filter(Boolean) : []);
const jsonLines = (logFile: string, ext: string) => lines(logFile, ext).map((l) => JSON.parse(l));
const requests = (logFile: string) => lines(logFile, ".stdin");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

afterEach(async () => {
  await Promise.all(live.splice(0).map((c) => c.kill()));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("OpenCode 2 chat adapter", () => {
  it("opens a titled session in the set's folder, streams a reply and ends the turn once", async () => {
    const { spec, logFile, cwd } = setup();
    const { c, events } = make();
    const ids: string[] = [];
    c.on("chat-id", (id) => ids.push(id));
    await c.start(spec, {});
    expect(ids).toEqual(["ses_fake0002"]);
    expect(events[0]).toEqual({ type: "ready", model: "zai/glm-4.6" });
    expect(jsonLines(logFile, ".sessions")).toEqual([{ location: { directory: cwd }, title: "Set 1" }]);
    c.send({ text: "hello", images: [] });
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "thinking", id: "r:msg_a0001:0", delta: "Think" });
    expect(events).toContainEqual({ type: "thinking", id: "r:msg_a0001:0", text: "Thinking" });
    expect(events).toContainEqual({ type: "text", id: "t:msg_a0001:1", delta: "Hi from " });
    expect(events).toContainEqual({ type: "text", id: "t:msg_a0001:1", text: "Hi from fake opencode 2" });
    expect(ended(events)).toEqual([{ type: "turn-end", stopped: false }]);
    // A message waits for a reply in progress rather than cutting into it; the session's own model applies.
    expect(jsonLines(logFile, ".prompts")).toEqual([{ text: "hello", delivery: "queue" }]);
  });

  it("no message goes to an OpenCode whose Assist plugin didn't start (it is the fence): the user is told why", async () => {
    for (const [plugin, also] of [["failed", {}], ["missing", {}], ["elsewhere", {}], ["twice", {}], ["pending", {}],
      ["active", { OPENCODE_CONFIG_DIR: "" }]] as const) {
      const { spec, logFile } = setup({ FAKE_PLUGIN: plugin, ...also });
      const { c, events } = make();
      (c as any).pluginWaitMs = 1500; // how long a plugin that hasn't started is waited for
      await c.start(spec, {});
      c.send({ text: "hello", images: [] });
      await until(() => ended(events).length === 1);
      expect(events.find((e) => e.type === "error"), plugin).toEqual({ type: "error", text: expect.stringContaining("Assist's OpenCode plugin didn't start") });
      expect(jsonLines(logFile, ".prompts"), plugin).toEqual([]);
      await c.kill();
    }
  }, 30_000);

  it("the plugin is waited for while the folder starts, then the message goes", async () => {
    const { spec, logFile } = setup({ FAKE_PLUGIN: "pending-then-active" });
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "hello", images: [] });
    await until(() => ended(events).length === 1);
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(jsonLines(logFile, ".prompts")).toEqual([{ text: "hello", delivery: "queue" }]);
  });

  it("a session title OpenCode refuses is set afterwards instead", async () => {
    const { spec, logFile } = setup({ FAKE_NO_TITLE: "1" });
    const { c } = make();
    await c.start(spec, {});
    await until(() => requests(logFile).some((l) => l.startsWith("title:")));
    expect(requests(logFile)).toContain("title: Set 1");
  });

  it("an MCP tool call: its name, its arguments as the detail, its output", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "mcp", images: [] });
    await until(() => ended(events).length === 1);
    const tools = events.filter((e) => e.type === "tool");
    expect(tools).toEqual([
      { type: "tool", id: "call_mcp", name: "audial-live_transport", title: "Transport", detail: "", status: "running" },
      { type: "tool", id: "call_mcp", name: "audial-live_transport", title: "Transport", detail: '{"tempo":121}', status: "running" },
      { type: "tool", id: "call_mcp", name: "audial-live_transport", title: "Transport", status: "done", output: "{\n  \"tempo\": 121.0\n}" },
    ]);
  });

  it("turns a permission request into a card and answers it once", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    expect(events).toContainEqual({ type: "tool", id: "call_per_1", name: "shell", title: "Run a command", detail: "ls", status: "running" });
    expect(events).toContainEqual({ type: "permission", id: "per_1", title: "Allow: Run a command", detail: "ls", canAlways: true, tool: "shell", toolId: "call_per_1" });
    c.answer("per_1", "once");
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "permission-done", id: "per_1", status: "allowed" });
    expect(events).toContainEqual({ type: "tool", id: "call_per_1", name: "shell", title: "Run a command", status: "done", output: "hello.txt\n" });
    expect(requests(logFile)).toContain("reply per_1 once");
  });

  it("a denial marks the tool denied and tells the assistant why", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.answer("per_1", "deny", "Not run: the user chose to do this without Audial.");
    await until(() => ended(events).length === 1);
    expect(events.filter((e) => e.type === "permission-done")).toEqual([{ type: "permission-done", id: "per_1", status: "denied" }]);
    expect(events.find((e) => e.type === "tool" && e.status === "denied")).toBeTruthy();
    expect(requests(logFile)).toContain("reply per_1 reject message: Not run: the user chose to do this without Audial.");
  });

  it("Deny turns down only its own card: it waits until the session's other open requests are answered", async () => {
    // OpenCode 2 turns down every open request of a session on one "reject".
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "two", images: [] });
    await until(() => events.filter((e) => e.type === "permission").length === 2);
    expect(events).toContainEqual({ type: "permission", id: "per_2", title: "Allow: Delete track", detail: '{"index":2}', canAlways: true,
      tool: "audial-live_delete_track", toolId: "call_per_2" });
    c.answer("per_1", "deny");
    await until(() => events.some((e) => e.type === "permission-done"));
    await new Promise((r) => setTimeout(r, 150));
    expect(requests(logFile).filter((l) => l.startsWith("reply"))).toEqual([]); // held: per_2 is still open
    c.answer("per_2", "once");
    await until(() => ended(events).length === 1);
    expect(requests(logFile).filter((l) => l.startsWith("reply"))).toEqual(["reply per_2 once", "reply per_1 reject message: The user clicked Deny."]);
    expect(events.filter((e) => e.type === "permission-done")).toEqual([
      { type: "permission-done", id: "per_1", status: "denied" },
      { type: "permission-done", id: "per_2", status: "allowed" },
    ]);
    expect(events.find((e) => e.type === "tool" && e.id === "call_per_2" && e.status === "done")).toBeTruthy();
    expect(events.find((e) => e.type === "tool" && e.id === "call_per_1" && e.status === "denied")).toBeTruthy();
  });

  it("two denials go as one", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "two", images: [] });
    await until(() => events.filter((e) => e.type === "permission").length === 2);
    c.answer("per_1", "deny");
    c.answer("per_2", "deny");
    await until(() => ended(events).length === 1);
    expect(requests(logFile).filter((l) => l.startsWith("reply"))).toEqual(["reply per_1 reject message: The user clicked Deny."]);
    expect(events.filter((e) => e.type === "permission-done").map((e) => e.type === "permission-done" && e.status)).toEqual(["denied", "denied"]);
  });

  it("an Audial job is never allowed for good: every one comes to its card (the app decides each by the user's plan)", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    for (const n of [1, 2]) {
      c.send({ text: "job", images: [] });
      await until(() => events.filter((e) => e.type === "permission").length === n);
      const card = events.filter((e) => e.type === "permission").at(-1) as any;
      expect(card).toMatchObject({ tool: "audial_stem_split", canAlways: false });
      c.answer(card.id, "always"); // as once
      await until(() => ended(events).length === n);
    }
  });

  it("Allow always lasts until the assistant restarts: later requests it covers are answered once, without a card", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.answer("per_1", "always");
    await until(() => ended(events).length === 1);
    c.send({ text: "ask", images: [] });
    await until(() => ended(events).length === 2);
    expect(events.filter((e) => e.type === "permission")).toHaveLength(1);
    expect(events.filter((e) => e.type === "permission-done")).toHaveLength(1);
    // OpenCode 2's own "always" would be saved in the user's OpenCode for good: never sent.
    expect(requests(logFile).filter((l) => l.startsWith("reply"))).toEqual(["reply per_1 once", "reply per_1 once"]);
    // A fresh assistant asks again.
    const second = make();
    const s2 = setup();
    await second.c.start(s2.spec, {});
    second.c.send({ text: "ask", images: [] });
    await until(() => second.events.some((e) => e.type === "permission"));
  });

  it("patterns as OpenCode 2 saves them", () => {
    expect(patternCovers("ls *", "ls -la")).toBe(true);
    expect(patternCovers("ls *", "ls")).toBe(true);
    expect(patternCovers("ls *", "lsof")).toBe(false);
    expect(patternCovers("*", "anything at all")).toBe(true);
    expect(patternCovers("echo (a).*", "echo (a).x")).toBe(true);
    expect(patternCovers("echo (a).*", "echo bx")).toBe(false);
  });

  it("interrupt ends the turn as stopped", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "slow", images: [] });
    await until(() => events.some((e) => e.type === "tool"));
    c.interrupt();
    await until(() => ended(events).length === 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(ended(events)).toEqual([{ type: "turn-end", stopped: true }]);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(requests(logFile)).toContain("POST /api/session/ses_fake0002/interrupt");
  });

  it("Stop right after sending still stops", async () => {
    const { spec } = setup({ FAKE_PROMPT_DELAY_MS: "300" });
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "slow", images: [] });
    c.interrupt();
    await until(() => ended(events).length >= 1);
    expect(ended(events)[0]).toEqual({ type: "turn-end", stopped: true });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("a failed turn says why; a retrying provider is said once", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "fail", images: [] });
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "error", text: "The provider refused the key." });
    expect(ended(events)).toEqual([{ type: "turn-end", stopped: false }]);
    c.send({ text: "retry", images: [] });
    await until(() => events.filter((e) => e.type === "error").length === 2);
    await new Promise((r) => setTimeout(r, 150));
    expect(events.filter((e) => e.type === "error").at(-1)).toEqual({ type: "error",
      text: "OpenCode couldn't reach the model (ECONNREFUSED). It keeps trying; press Stop to give up." });
    c.interrupt();
    await until(() => ended(events).length === 2);
    expect(ended(events)[1]).toEqual({ type: "turn-end", stopped: true });
  });

  it("a tool server's form is cancelled, so the reply doesn't hang", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "form", images: [] });
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "error", text: "The assistant asked for input this app can't show yet." });
    expect(requests(logFile).some((l) => l.startsWith("DELETE /api/session/ses_fake0002/form/frm_1"))).toBe(true);
  });

  it("a sub-agent's request (its own session) becomes a card, and its answer goes to that session", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "task", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    expect(events).toContainEqual(expect.objectContaining({ type: "permission", id: "per_3", title: "Allow: Run a command", detail: "pwd" }));
    c.answer("per_3", "once");
    await until(() => ended(events).length === 1);
    expect(requests(logFile)).toContain("POST /api/session/ses_child0002/permission/per_3/reply");
  });

  it("an answer that can't be sent says so", async () => {
    const { spec } = setup({ FAKE_REPLY_FAIL: "1" });
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.answer("per_1", "once");
    await until(() => events.some((e) => e.type === "error"));
    expect(events.filter((e) => e.type === "error")).toEqual([{ type: "error", text: "Couldn't send your answer." }]);
  });

  it("a refused resume rejects start with ResumeFailedError; a good one is reused", async () => {
    const bad = setup();
    bad.spec.chat = { resumeId: "ses_badbadbad", title: "x" };
    await expect(make().c.start(bad.spec, {})).rejects.toBeInstanceOf(ResumeFailedError);
    const good = setup();
    good.spec.chat = { resumeId: "ses_old00001", title: "x" };
    const { c } = make();
    const ids: string[] = [];
    c.on("chat-id", (id) => ids.push(id));
    await c.start(good.spec, {});
    expect(ids).toEqual(["ses_old00001"]);
  });

  it("start rejects with an Error when the server cannot start, or dies before connecting", async () => {
    for (const env of [{ FAKE_CHAT_FAIL: "1" }, { FAKE_DIE_BEFORE_CONNECT: "1" }] as Record<string, string>[]) {
      const err = await make().c.start(setup(env).spec, {}).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ResumeFailedError);
    }
  });

  it("the process dying mid-turn ends the turn with an error; send and models after that fail at once", async () => {
    const { spec } = setup();
    const { c, events, exits } = make();
    await c.start(spec, {});
    c.send({ text: "crash", images: [] });
    await until(() => ended(events).length === 1 && exits.length === 1);
    expect(events).toContainEqual({ type: "error", text: "The assistant stopped unexpectedly." });
    expect(ended(events)).toEqual([{ type: "turn-end", stopped: true }]);
    const before = events.length;
    c.send({ text: "hello", images: [] });
    await until(() => events.length > before);
    expect(events.slice(before)).toEqual([{ type: "error", text: "The assistant isn't running." }]);
    await expect(c.models()).rejects.toBeInstanceOf(Error);
    await expect(c.setModel("zai/glm-5v")).rejects.toBeInstanceOf(Error);
  });

  it("answering after the turn ended, or an unknown request, makes no request", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.answer("per_nope", "once");
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.interrupt();
    await until(() => ended(events).length === 1);
    c.answer("per_1", "once");
    await new Promise((r) => setTimeout(r, 150));
    expect(requests(logFile).some((l) => l.includes("/reply"))).toBe(false);
  });

  it("a dropped event stream reconnects and the pending permission is still answerable", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "drop", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    await until(() => requests(logFile).filter((l) => l.startsWith("GET /api/event")).length >= 2, 10000);
    await until(() => requests(logFile).some((l) => l.startsWith("GET /api/session/ses_fake0002/permission")));
    c.answer("per_1", "once");
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "permission-done", id: "per_1", status: "allowed" });
  }, 15000);

  it("unknown lines and events are ignored", async () => {
    const { spec } = setup({ FAKE_NOISE: "1" });
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "hello", images: [] });
    await until(() => ended(events).length === 1);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events).toContainEqual({ type: "text", id: "t:msg_a0001:1", text: "Hi from fake opencode 2" });
  });

  it("duplicate turn ends end the turn once", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "dup", images: [] });
    await until(() => ended(events).length >= 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(ended(events)).toHaveLength(1);
  });

  it("every request carries the password; the folder's own calls name the set's folder", async () => {
    const { spec, logFile, cwd } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    await c.models();
    c.send({ text: "hello", images: [] });
    await until(() => ended(events).length === 1);
    const all = requests(logFile);
    expect(all.length).toBeGreaterThanOrEqual(5);
    for (const l of all) expect(l.startsWith("401")).toBe(false);
    const located = all.filter((l) => /GET \/api\/(mcp|model|provider)/.test(l));
    expect(located.length).toBeGreaterThanOrEqual(3);
    for (const l of located) expect(l).toContain("location%5Bdirectory%5D=" + encodeURIComponent(cwd));
  });

  it("models: enabled ones, named with their provider, never with keys", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    const models = await c.models();
    expect(models).toEqual([
      { id: "zai/glm-4.6", label: "GLM-4.6 (Z.AI)" },
      { id: "zai/glm-5v", label: "GLM-5V (Z.AI)" },
      { id: "zai/glm-5.3", label: "GLM-5.3 (Z.AI)" },
    ]);
    expect(JSON.stringify(models) + JSON.stringify(events)).not.toContain("SECRET-KEY-123");
  });

  it("the model and Fast's variant are the session's: set with POST /model, Thorough sends none", async () => {
    const { spec, logFile } = setup();
    spec.chat = { resumeId: null, title: "Set 1", speed: "fast" };
    const { c, events } = make();
    await c.start(spec, {});
    // The default model has no variants: chosen with none.
    await c.setModel("zai/glm-5.3");
    expect(events).toContainEqual({ type: "model", model: "zai/glm-5.3" });
    expect(await c.setSpeed("thorough")).toBe("applied");
    expect(await c.setSpeed("fast")).toBe("applied");
    expect(jsonLines(logFile, ".models")).toEqual([
      { model: { providerID: "zai", id: "glm-4.6" } },
      { model: { providerID: "zai", id: "glm-5.3", variant: "low" } },
      { model: { providerID: "zai", id: "glm-5.3" } },
      { model: { providerID: "zai", id: "glm-5.3", variant: "low" } },
    ]);
    expect(JSON.stringify(jsonLines(logFile, ".models"))).not.toContain("SECRET-KEY-123");
  });

  it("a resumed chat shows the session's own model; Thorough clears the variant it kept", async () => {
    const { spec, logFile } = setup();
    spec.chat = { resumeId: "ses_glm53", title: "x", speed: "thorough" };
    const { c, events } = make();
    await c.start(spec, {});
    expect(events[0]).toEqual({ type: "ready", model: "zai/glm-5.3" });
    expect(jsonLines(logFile, ".models")).toEqual([{ model: { providerID: "zai", id: "glm-5.3" } }]);
  });

  it("images go as file URLs only when the model takes images", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "hello", images: ["/tmp/shot one.png"] });
    await until(() => ended(events).length === 1);
    expect(jsonLines(logFile, ".prompts")[0]).toEqual({ text: 'hello\n"/tmp/shot one.png"', delivery: "queue" });
    await c.setModel("zai/glm-5v");
    c.send({ text: "hello", images: ["/tmp/shot one.png"] });
    await until(() => ended(events).length === 2);
    expect(jsonLines(logFile, ".prompts")[1]).toEqual({ text: "hello", files: [{ uri: pathToFileURL("/tmp/shot one.png").href, name: "shot one.png" }],
      delivery: "queue" });
  });

  it("kill resolves once the server has exited, even one that ignores SIGTERM, and removes its pid file", async () => {
    for (const env of [{}, { FAKE_IGNORE_TERM: "1" }] as Record<string, string>[]) {
      const { spec, cfg } = setup(env);
      const { c } = make();
      await c.start(spec, {});
      const pid = Number(fs.readFileSync(path.join(cfg, "opencode-serve.pid"), "utf8").trim());
      const t0 = Date.now();
      await c.kill();
      expect(alive(pid)).toBe(false);
      expect(Date.now() - t0).toBeLessThan(3200);
      expect(fs.existsSync(path.join(cfg, "opencode-serve.pid"))).toBe(false);
    }
  }, 10000);

  it.skipIf(WIN)("a stale server is stopped on the next start", async () => {
    const first = setup();
    const a = make();
    await a.c.start(first.spec, {});
    const pidFile = path.join(first.cfg, "opencode-serve.pid");
    const stale = Number(fs.readFileSync(pidFile, "utf8").trim());
    const b = make();
    await b.c.start({ ...setup().spec, env: { ...first.spec.env } }, {});
    await until(() => !alive(stale));
    expect(Number(fs.readFileSync(pidFile, "utf8").trim())).not.toBe(stale);
  });
});

describe("OpenCode 2 tool servers", () => {
  it("asks until the folder's servers have started, says which didn't, and reconnects them in place", async () => {
    const { spec, logFile } = setup({ FAKE_MCP_FAILED: "audial-live" });
    const { c } = make();
    const seen: ToolServer[][] = [];
    c.on("tools", (t: ToolServer[]) => seen.push(t));
    await c.start(spec, {});
    await until(() => seen.length > 0);
    expect(seen[0]).toEqual([
      { name: "audial-live", ok: false, error: "MCP error -32001: Request timed out" },
      { name: "audial", ok: true },
    ]);
    // Nothing listed, then pending: asked again each time.
    expect(requests(logFile).filter((l) => l.startsWith("GET /api/mcp")).length).toBeGreaterThanOrEqual(3);
    expect(await c.reconnectTools(["audial-live"])).toBe("done");
    expect(seen.at(-1)).toEqual([{ name: "audial-live", ok: true }, { name: "audial", ok: true }]);
    expect(requests(logFile).some((l) => l.startsWith("POST /api/experimental/mcp/audial-live/connect"))).toBe(true);
  });

  it("without OpenCode's reconnect route, the runner restarts the assistant", async () => {
    const { spec } = setup({ FAKE_MCP_FAILED: "audial-live", FAKE_MCP_RECONNECT: "noroute" });
    const { c } = make();
    await c.start(spec, {});
    expect(await c.reconnectTools(["audial-live"])).toBe("restart");
  });
});
