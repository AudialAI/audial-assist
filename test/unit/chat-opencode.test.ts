import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { OpenCodeChat, sweepStaleServers } from "../../src/main/chat/opencode";
import { ResumeFailedError, type ToolServer } from "../../src/main/chat/adapter";
import type { ChatEvent } from "../../src/shared/chat";
import type { LaunchSpec } from "../../src/shared/types";
import { tmpdir, WIN } from "./helpers";

const AGENT = path.resolve("test/fakes/fake-agent.mjs");
const live: OpenCodeChat[] = [];
const dirs: string[] = [];

function setup(extra: Record<string, string> = {}, cfgDir?: string) {
  const dir = tmpdir();
  dirs.push(dir);
  const cfg = cfgDir ?? path.join(dir, "cfg");
  fs.mkdirSync(cfg, { recursive: true });
  const logFile = path.join(dir, "log");
  const cwd = path.join(dir, "set");
  fs.mkdirSync(cwd);
  const spec: LaunchSpec = {
    file: process.execPath, args: [AGENT, "opencode", "serve", "--hostname", "127.0.0.1", "--port", "0"], cwd, files: [],
    env: { FAKE_AGENT_LOG: logFile, OPENCODE_CONFIG: path.join(cfg, "opencode.json"), ...extra },
    chat: { resumeId: null, title: "Set 1" },
  };
  return { spec, logFile, cwd, cfg };
}

function make() {
  const c = new OpenCodeChat();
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
const prompts = (logFile: string) => fs.readFileSync(logFile + ".prompts", "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

afterEach(async () => {
  await Promise.all(live.splice(0).map((c) => c.kill()));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("OpenCode chat adapter", () => {
  it("streams a reply and ends the turn once", async () => {
    const { spec } = setup();
    const { c, events } = make();
    const ids: string[] = [];
    c.on("chat-id", (id) => ids.push(id));
    await c.start(spec, {});
    expect(ids).toEqual(["ses_fake0001"]);
    expect(events[0]).toEqual({ type: "ready", model: "zai/glm-4.6" });
    c.send({ text: "hello", images: [] });
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "thinking", id: "prt_r", delta: "Think" });
    expect(events).toContainEqual({ type: "thinking", id: "prt_r", text: "Thinking" });
    expect(events).toContainEqual({ type: "text", id: "prt_t", delta: "Hi from " });
    expect(events).toContainEqual({ type: "text", id: "prt_t", text: "Hi from fake opencode" });
    expect(events.some((e) => e.type === "text" && (e.text ?? e.delta ?? "").includes("hello"))).toBe(false);
    expect(ended(events)).toEqual([{ type: "turn-end", stopped: false }]);
  });

  it("an MCP tool's arguments are its detail (its real part has no command and an empty title)", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "mcp", images: [] });
    await until(() => ended(events).length === 1);
    const tools = events.filter((e) => e.type === "tool");
    expect(tools.map((e) => [e.type === "tool" && e.status, e.type === "tool" && e.detail])).toEqual([
      ["running", ""], ["running", '{"tempo":121}'], ["done", '{"tempo":121}'],
    ]);
    expect(tools[0]).toMatchObject({ id: "call_mcp", name: "audial-live_transport", title: "Transport" });
  });

  it("turns a permission request into a card and answers it", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    expect(events).toContainEqual({ type: "tool", id: "call_1", name: "bash", title: "Run a command", detail: "ls", status: "running", output: undefined });
    expect(events).toContainEqual({ type: "permission", id: "per_1", title: "Allow: Run a command", detail: "ls", canAlways: true, tool: "bash" });
    c.answer("per_1", "once");
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "permission-done", id: "per_1", status: "allowed" });
    expect(events).toContainEqual({ type: "tool", id: "call_1", name: "bash", title: "Run a command", detail: "ls", status: "done", output: "hello.txt\n" });
    expect(fs.readFileSync(logFile + ".stdin", "utf8")).toContain("POST /permission/per_1/reply");
  });

  it("a denied permission marks the tool denied", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.answer("per_1", "deny");
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "permission-done", id: "per_1", status: "denied" });
    expect(events.find((e) => e.type === "tool" && e.status === "denied")).toBeTruthy();
    expect(fs.readFileSync(logFile + ".stdin", "utf8")).toContain("reply message: The user clicked Deny.");
  });

  it("a refusal with a reason tells the assistant the reason", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.answer("per_1", "deny", "Not run: the user chose to do this without Audial.");
    await until(() => ended(events).length === 1);
    expect(fs.readFileSync(logFile + ".stdin", "utf8")).toContain("reply message: Not run: the user chose to do this without Audial.");
  });

  it("interrupt ends the turn as stopped", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "slow", images: [] });
    await until(() => events.some((e) => e.type === "tool"));
    c.interrupt();
    await until(() => ended(events).length === 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(ended(events)).toEqual([{ type: "turn-end", stopped: true }]);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("a question from the assistant is turned down, so the reply doesn't hang", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "question", images: [] });
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "error", text: "The assistant asked for input this app can't show yet." });
    expect(fs.readFileSync(logFile + ".stdin", "utf8")).toContain("POST /question/que_1/reject");
    expect(events).toContainEqual(expect.objectContaining({ type: "text", text: "Going with C." }));
  });

  it("a sub-agent's permission question (its own session) becomes a card, and its answer goes through", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "task", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    expect(events).toContainEqual({ type: "permission", id: "per_2", title: "Allow: Run a command", detail: "pwd", canAlways: true, tool: "bash" });
    c.answer("per_2", "once");
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "permission-done", id: "per_2", status: "allowed" });
    expect(fs.readFileSync(logFile + ".stdin", "utf8")).toContain("POST /permission/per_2/reply");
  });

  it("a sub-agent's question is turned down too", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "taskq", images: [] });
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "error", text: "The assistant asked for input this app can't show yet." });
    expect(fs.readFileSync(logFile + ".stdin", "utf8")).toContain("POST /question/que_2/reject");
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

  it("a refused resume rejects start with ResumeFailedError", async () => {
    const { spec } = setup();
    spec.chat = { resumeId: "ses_badbadbad", title: "x" };
    const { c } = make();
    await expect(c.start(spec, {})).rejects.toBeInstanceOf(ResumeFailedError);
  });

  it("a good resume id is reused", async () => {
    const { spec } = setup();
    spec.chat = { resumeId: "ses_old00001", title: "x" };
    const { c } = make();
    const ids: string[] = [];
    c.on("chat-id", (id) => ids.push(id));
    await c.start(spec, {});
    expect(ids).toEqual(["ses_old00001"]);
  });

  it("start rejects with an Error when the server cannot start", async () => {
    const { spec } = setup({ FAKE_CHAT_FAIL: "1" });
    const { c } = make();
    const err = await c.start(spec, {}).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ResumeFailedError);
  });

  it("the process dying mid-turn ends the turn with an error", async () => {
    const { spec } = setup();
    const { c, events, exits } = make();
    await c.start(spec, {});
    c.send({ text: "crash", images: [] });
    await until(() => ended(events).length === 1 && exits.length === 1);
    expect(events).toContainEqual({ type: "error", text: "The assistant stopped unexpectedly." });
    expect(ended(events)).toEqual([{ type: "turn-end", stopped: true }]);
    const types = events.map((e) => e.type);
    expect(types.lastIndexOf("error")).toBeLessThan(types.lastIndexOf("turn-end"));
  });

  it("send after exit reports an error instead of waiting", async () => {
    const { spec } = setup();
    const { c, events, exits } = make();
    await c.start(spec, {});
    c.send({ text: "crash", images: [] });
    await until(() => exits.length === 1);
    const before = events.length;
    c.send({ text: "hello", images: [] });
    await until(() => events.length > before);
    await new Promise((r) => setTimeout(r, 100));
    expect(events.slice(before)).toEqual([{ type: "error", text: "The assistant isn't running." }]);
  });

  it("models after exit rejects", async () => {
    const { spec } = setup();
    const { c, exits } = make();
    await c.start(spec, {});
    c.send({ text: "crash", images: [] });
    await until(() => exits.length === 1);
    await expect(c.models()).rejects.toBeInstanceOf(Error);
    await expect(c.setModel("zai/glm-5v")).rejects.toBeInstanceOf(Error);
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

  it("answering after the turn ended makes no request", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.interrupt();
    await until(() => ended(events).length === 1);
    c.answer("per_1", "once");
    await new Promise((r) => setTimeout(r, 150));
    expect(fs.readFileSync(logFile + ".stdin", "utf8")).not.toContain("/reply");
  });

  it("start rejects when the server dies before connecting", async () => {
    const { spec } = setup({ FAKE_DIE_BEFORE_CONNECT: "1" });
    const { c } = make();
    const err = await c.start(spec, {}).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ResumeFailedError);
  });

  // Windows has no SIGTERM to ignore: taskkill ends the server (and its children) at once.
  it.skipIf(WIN)("kill escalates when the server ignores SIGTERM", async () => {
    const { spec, cfg } = setup({ FAKE_IGNORE_TERM: "1" });
    const { c } = make();
    await c.start(spec, {});
    const pid = Number(fs.readFileSync(path.join(cfg, "opencode-serve.pid"), "utf8").trim());
    c.kill();
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(pid)).toBe(true);
    await until(() => !alive(pid), 4000);
  }, 10000);

  it("kill resolves once the server has exited, even one that ignores SIGTERM", async () => {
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

  it.skipIf(WIN)("a kill while an old server is being stopped means no new server starts", async () => {
    const { spec, cfg, logFile } = setup();
    // A server from an earlier run that ignores SIGTERM: start() waits for it to stop.
    const old = spawn(process.execPath, [AGENT, "opencode", "serve"], { env: { ...process.env, FAKE_IGNORE_TERM: "1" }, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((r) => old.stdout!.on("data", (d) => { if (String(d).includes("listening")) r(); }));
    fs.writeFileSync(path.join(cfg, "opencode-serve.pid"), String(old.pid));
    const { c } = make();
    const starting = c.start(spec, {}).catch((e) => e);
    await new Promise((r) => setTimeout(r, 200));
    await c.kill();
    const err = await starting;
    expect(err).toBeInstanceOf(Error);
    expect(fs.existsSync(logFile)).toBe(false); // the fake agent never started
    await until(() => !alive(old.pid!), 4000);
  }, 10000);

  it("no event or error carries a provider key", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    await c.models();
    c.send({ text: "hello", images: [] });
    await until(() => ended(events).length === 1);
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.answer("per_1", "once");
    await until(() => ended(events).length === 2);
    expect(JSON.stringify(events)).not.toContain("SECRET-KEY-123");
  });

  it("a dropped event stream reconnects and the pending permission is still answerable", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "drop", images: [] });
    await until(() => events.filter((e) => e.type === "permission").length >= 2, 10000);
    c.answer("per_1", "once");
    await until(() => ended(events).length === 1);
    expect(events).toContainEqual({ type: "permission-done", id: "per_1", status: "allowed" });
    const log = fs.readFileSync(logFile + ".stdin", "utf8");
    expect(log.split("\n").filter((l) => l.startsWith("GET /event")).length).toBeGreaterThanOrEqual(2);
    expect(log).toContain("GET /permission");
  }, 15000);

  it("unknown lines are ignored", async () => {
    const { spec } = setup({ FAKE_NOISE: "1" });
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "hello", images: [] });
    await until(() => ended(events).length === 1);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events).toContainEqual({ type: "text", id: "prt_t", text: "Hi from fake opencode" });
  });

  it("answering an unknown or finished request does nothing", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.answer("per_nope", "once");
    c.send({ text: "ask", images: [] });
    await until(() => events.some((e) => e.type === "permission"));
    c.answer("per_1", "always");
    await until(() => ended(events).length === 1);
    c.answer("per_1", "once");
    await new Promise((r) => setTimeout(r, 100));
    const replies = fs.readFileSync(logFile + ".stdin", "utf8").split("\n").filter((l) => l.includes("/permission/") && l.includes("/reply"));
    expect(replies).toHaveLength(1);
  });

  it("every request carries the password and the set's folder", async () => {
    const { spec, logFile, cwd } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "hello", images: [] });
    await until(() => ended(events).length === 1);
    const lines = fs.readFileSync(logFile + ".stdin", "utf8").split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const l of lines) {
      expect(l.startsWith("401")).toBe(false);
      expect(l).toContain("directory=" + encodeURIComponent(cwd));
    }
  });

  it("models never include provider keys", async () => {
    const { spec } = setup();
    const { c } = make();
    await c.start(spec, {});
    const models = await c.models();
    expect(models.slice(0, 2)).toEqual([
      { id: "zai/glm-4.6", label: "GLM-4.6 (Z.AI)" },
      { id: "zai/glm-5v", label: "GLM-5V (Z.AI)" },
    ]);
    expect(JSON.stringify(models)).not.toContain("SECRET-KEY-123");
  });

  it("opencode sends the lightest variant only in fast, when the model has variants", async () => {
    const turn = async (c: OpenCodeChat, events: ChatEvent[]) => {
      const n = ended(events).length;
      c.send({ text: "hello", images: [] });
      await until(() => ended(events).length > n);
    };
    const { spec, logFile } = setup();
    spec.chat = { resumeId: null, title: "Set 1", speed: "fast" };
    const { c, events } = make();
    await c.start(spec, {});
    // The default model (zai/glm-4.6) has no variants: nothing extra goes.
    await turn(c, events);
    // One with variants gets its lightest, sent with that model so the variant is that model's.
    await c.setModel("zai/glm-5.3");
    await turn(c, events);
    // "none" turns reasoning off (not a reasoning level), a disabled variant isn't offered, and unknown names are skipped.
    await c.setModel("zai/glm-z");
    await turn(c, events);
    await c.setModel("zai/glm-off");
    await turn(c, events);
    await c.setModel("zai/glm-5.2");
    await turn(c, events);
    // Thorough sends none: the user's own setting (their agent's variant, or the model's default) applies.
    expect(await c.setSpeed("thorough")).toBe("applied");
    await c.setModel("zai/glm-5.3");
    await turn(c, events);
    const sent = prompts(logFile);
    expect(sent.map((p) => p.variant)).toEqual([undefined, "low", "minimal", "low", "high", undefined]);
    expect(sent[0].model).toBeUndefined();
    expect(sent[1].model).toEqual({ providerID: "zai", modelID: "glm-5.3" });
    expect(await c.setSpeed("fast")).toBe("applied");
    await turn(c, events);
    expect(prompts(logFile).at(-1).variant).toBe("low");
    // Only variant names leave the server's provider list: never its keys.
    expect(JSON.stringify(prompts(logFile))).not.toContain("SECRET-KEY-123");
    expect(JSON.stringify(events)).not.toContain("SECRET-KEY-123");
  });

  it("a resumed chat uses (and shows) the session's own model, and Fast picks that model's variant", async () => {
    const { spec, logFile } = setup();
    spec.chat = { resumeId: "ses_glm53", title: "x", speed: "fast" };
    const { c, events } = make();
    await c.start(spec, {});
    expect(events[0]).toEqual({ type: "ready", model: "zai/glm-5.3" });
    c.send({ text: "hello", images: [] });
    await until(() => fs.existsSync(logFile + ".prompts")); // (the fake replies as its own session, so no turn end here)
    expect(prompts(logFile)[0]).toMatchObject({ variant: "low", model: { providerID: "zai", modelID: "glm-5.3" } });
  });

  it("images go as files only when the model takes images", async () => {
    const { spec, logFile } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "hello", images: ["/tmp/shot one.png"] });
    await until(() => ended(events).length === 1);
    const sent = prompts(logFile)[0];
    expect(sent.parts).toHaveLength(1);
    expect(sent.parts[0].text).toContain('"/tmp/shot one.png"');
    expect(sent.model).toBeUndefined();
    await c.setModel("zai/glm-5v");
    expect(events).toContainEqual({ type: "model", model: "zai/glm-5v" });
    c.send({ text: "hello", images: ["/tmp/shot one.png"] });
    await until(() => ended(events).length === 2);
    const next = prompts(logFile)[1];
    expect(next.model).toEqual({ providerID: "zai", modelID: "glm-5v" });
    expect(next.parts[1]).toEqual({ type: "file", mime: "image/png", filename: "shot one.png", url: pathToFileURL("/tmp/shot one.png").href });
  });

  it("duplicate idle events end the turn once", async () => {
    const { spec } = setup();
    const { c, events } = make();
    await c.start(spec, {});
    c.send({ text: "dup", images: [] });
    await until(() => ended(events).length >= 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(ended(events)).toHaveLength(1);
  });

  it("kill stops the server and a stale one is stopped on the next start", async () => {
    const first = setup();
    const a = make();
    await a.c.start(first.spec, {});
    const pidFile = path.join(first.cfg, "opencode-serve.pid");
    const stale = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(alive(stale)).toBe(true);

    const second = setup({}, first.cfg);
    const b = make();
    await b.c.start(second.spec, {});
    await until(() => !alive(stale));
    const fresh = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(fresh).not.toBe(stale);
    expect(alive(fresh)).toBe(true);

    await b.c.kill();
    expect(alive(fresh)).toBe(false);
    expect(fs.existsSync(pidFile)).toBe(false);
  });
});

describe("sweepStaleServers", () => {
  const procs: { pid?: number; kill: (s?: NodeJS.Signals) => boolean }[] = [];
  afterEach(() => { for (const p of procs.splice(0)) { try { p.kill("SIGKILL"); } catch { /* gone */ } } });

  /** A process left running from an earlier run, with its pid in <root>/<name>/opencode-serve.pid. */
  async function leftOver(root: string, name: string, args: string[], env: Record<string, string> = {}): Promise<number> {
    const p = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "ignore"], detached: false });
    procs.push(p);
    if (args.includes("serve")) await new Promise<void>((r) => p.stdout!.on("data", (d) => { if (String(d).includes("listening")) r(); }));
    else await new Promise((r) => setTimeout(r, 100));
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, "opencode-serve.pid"), String(p.pid));
    return p.pid!;
  }

  it("stops every left-over opencode server, and nothing else", async () => {
    const root = tmpdir();
    dirs.push(root);
    const a = await leftOver(root, "setA", [AGENT, "opencode", "serve", "--port", "0"]);
    const b = await leftOver(root, "setB", [AGENT, "opencode", "serve", "--port", "0"], { FAKE_IGNORE_TERM: "1" });
    const other = await leftOver(root, "setC", ["-e", "setInterval(() => {}, 1000)"]);
    fs.mkdirSync(path.join(root, "setD"));
    fs.writeFileSync(path.join(root, "setD", "opencode-serve.pid"), "999999");
    fs.mkdirSync(path.join(root, "setE"));
    fs.writeFileSync(path.join(root, "setE", "opencode-serve.pid"), "not a pid");
    const t0 = Date.now();
    await sweepStaleServers(root);
    expect(Date.now() - t0).toBeLessThan(3500);
    await until(() => !alive(a) && !alive(b), 1000);
    expect(alive(other)).toBe(true);
    expect(fs.existsSync(path.join(root, "setA", "opencode-serve.pid"))).toBe(false);
    expect(fs.existsSync(path.join(root, "setB", "opencode-serve.pid"))).toBe(false);
    expect(fs.existsSync(path.join(root, "setC", "opencode-serve.pid"))).toBe(true);
    await sweepStaleServers(path.join(root, "missing")); // no folder yet: nothing to do
  }, 15000);
});

describe("OpenCode tool servers", () => {
  it("says which tool servers didn't start, and reconnects them in place", async () => {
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
    expect(await c.reconnectTools(["audial-live"])).toBe("done");
    expect(seen.at(-1)).toEqual([{ name: "audial-live", ok: true }, { name: "audial", ok: true }]);
    expect(fs.readFileSync(logFile + ".stdin", "utf8")).toMatch(/POST \/mcp\/audial-live\/connect/);
  });
});
