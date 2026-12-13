import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeChat } from "../../src/main/chat/claude";
import { ResumeFailedError, type ToolServer } from "../../src/main/chat/adapter";
import type { ChatEvent } from "../../src/shared/chat";
import type { LaunchSpec } from "../../src/shared/types";
import { tmpdir } from "./helpers";

const FAKE = path.resolve(__dirname, "../fakes/fake-chat-claude.mjs");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");

const live: ClaudeChat[] = [];
afterEach(async () => { await Promise.all(live.splice(0).map((c) => c.kill())); });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

interface Rig { chat: ClaudeChat; events: ChatEvent[]; ids: string[]; exits: unknown[]; log: string }

function spec(dir: string, extra: string[] = [], env: Record<string, string> = {}): LaunchSpec {
  return {
    file: process.execPath, cwd: dir, files: [], chat: { resumeId: null, title: "t" },
    args: [FAKE, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", ...extra],
    env: { FAKE_AGENT_LOG: path.join(dir, "log"), ...env },
  };
}

async function rig(extra: string[] = ["--session-id", "11111111-1111-4111-8111-111111111111"], env: Record<string, string> = {}): Promise<Rig> {
  const dir = tmpdir();
  const chat = new ClaudeChat();
  live.push(chat);
  const r: Rig = { chat, events: [], ids: [], exits: [], log: path.join(dir, "log.stdin") };
  chat.on("event", (e: ChatEvent) => r.events.push(e));
  chat.on("chat-id", (id: string) => r.ids.push(id));
  chat.on("exit", (x: unknown) => r.exits.push(x));
  await chat.start(spec(dir, extra, env), {});
  return r;
}

async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}
const types = (r: Rig, type: string) => r.events.filter((e) => e.type === type);
const turnEnds = (r: Rig) => types(r, "turn-end").length;
const text = (r: Rig) => r.events.flatMap((e) => (e.type === "text" ? [e.delta ?? e.text ?? ""] : [])).join("");
const permission = (r: Rig) => r.events.filter((e) => e.type === "permission").at(-1) as Extract<ChatEvent, { type: "permission" }>;

describe("ClaudeChat", () => {
  it("streams a reply and ends the turn once", async () => {
    const r = await rig();
    expect(r.events[0]).toEqual({ type: "ready", model: "claude-opus-5-5" });
    r.chat.send({ text: "hello", images: [] });
    await until(() => turnEnds(r) > 0);
    await new Promise((x) => setTimeout(x, 50));
    expect(text(r)).toBe("Hi from fake claude");
    expect(types(r, "turn-end")).toEqual([{ type: "turn-end", stopped: false }]);
    expect(r.ids).toEqual(["11111111-1111-4111-8111-111111111111"]);
  });

  it("turns a permission request into a card and answers it", async () => {
    const r = await rig();
    r.chat.send({ text: "ask", images: [] });
    await until(() => types(r, "permission").length === 1);
    const p = permission(r);
    expect(p.title).toContain("Run a command");
    expect(p.title).toContain("Allow:");
    expect(p.detail).toBe("ls");
    expect(p.canAlways).toBe(true);
    r.chat.answer(p.id, "once");
    await until(() => turnEnds(r) === 1);
    expect(r.events).toContainEqual({ type: "permission-done", id: p.id, status: "allowed" });
    expect(r.events.find((e) => e.type === "tool" && e.status === "done")).toMatchObject({ output: "file.txt" });
    expect(text(r)).toContain("Ran it.");

    r.chat.send({ text: "ask", images: [] });
    await until(() => types(r, "permission").length === 2);
    const p2 = permission(r);
    r.chat.answer(p2.id, "deny");
    await until(() => turnEnds(r) === 2);
    expect(r.events).toContainEqual({ type: "permission-done", id: p2.id, status: "denied" });
    expect(text(r)).toContain("Skipped.");
  });

  it("never sends permission suggestions back", async () => {
    const r = await rig();
    r.chat.send({ text: "ask", images: [] });
    await until(() => types(r, "permission").length === 1);
    r.chat.answer(permission(r).id, "always");
    await until(() => turnEnds(r) === 1);
    const lines = fs.readFileSync(r.log, "utf8");
    expect(lines).toContain('"behavior":"allow"');
    expect(lines).not.toContain("updatedPermissions");
  });

  it("Always allow answers that tool's later requests without a card", async () => {
    const r = await rig();
    r.chat.send({ text: "mcp", images: [] });
    await until(() => types(r, "permission").length === 1);
    r.chat.answer(permission(r).id, "always");
    await until(() => turnEnds(r) === 1);
    r.chat.send({ text: "mcp", images: [] });
    await until(() => turnEnds(r) === 2);
    expect(types(r, "permission")).toHaveLength(1);
    expect(r.events.filter((e) => e.type === "tool" && e.status === "done")).toHaveLength(2);
  });

  it("interrupt ends the turn as stopped", async () => {
    const r = await rig();
    r.chat.send({ text: "slow", images: [] });
    await until(() => r.events.some((e) => e.type === "tool" && e.detail === "sleep"));
    r.chat.interrupt();
    await until(() => turnEnds(r) === 1);
    expect(types(r, "turn-end")).toEqual([{ type: "turn-end", stopped: true }]);
  });

  describe("a message sent while a reply runs", () => {
    const replaying = async () => {
      const r = await rig(["--session-id", "11111111-1111-4111-8111-111111111111", "--replay-user-messages"]);
      const taken: string[] = [];
      r.chat.on("taken", (id: string) => taken.push(id));
      const lines = () => fs.readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      return { ...r, taken, lines };
    };

    it("is refused with no reply running", async () => {
      const r = await replaying();
      expect(r.chat.steer("q-0", { text: "hi", images: [] })).toBe(false);
    });

    it("goes to Claude Code at once and is read after the current step", async () => {
      const r = await replaying();
      r.chat.send({ text: "steps slow", images: [] });
      await until(() => r.events.some((e) => e.type === "tool"));
      expect(r.chat.steer("q-1", { text: "use the 808", images: [] })).toBe(true);
      await until(() => r.lines().some((m) => m.uuid === "q-1"));
      expect(r.lines().find((m) => m.uuid === "q-1")).toMatchObject({ type: "user", message: { role: "user", content: "use the 808" } });
      await until(() => r.taken.length > 0);
      expect(r.taken).toEqual(["q-1"]);
      expect(turnEnds(r)).toBe(0); // read mid-reply
      await until(() => turnEnds(r) === 1);
      expect(text(r)).toContain("Noted: use the 808.");
    });

    it("can be taken back until Claude Code reads it", async () => {
      const r = await replaying();
      r.chat.send({ text: "slow", images: [] });
      await until(() => r.events.some((e) => e.type === "tool" && e.detail === "sleep"));
      expect(r.chat.steer("q-2", { text: "never mind", images: [] })).toBe(true);
      expect(await r.chat.unsteer("q-2")).toBe(true);
      expect(await r.chat.unsteer("q-2")).toBe(false); // gone already
      r.chat.interrupt();
      await until(() => turnEnds(r) === 1);
      await new Promise((x) => setTimeout(x, 100));
      expect(turnEnds(r)).toBe(1); // nothing ran after the stop
      expect(r.taken).toEqual([]);
    });

    it("read without an echo (no --replay-user-messages): a take-back that fails says it was read", async () => {
      const r = await rig();
      const taken: string[] = [];
      r.chat.on("taken", (id: string) => taken.push(id));
      r.chat.send({ text: "steps slow", images: [] });
      await until(() => r.events.some((e) => e.type === "tool"));
      r.chat.steer("q-4", { text: "use the 808", images: [] });
      await until(() => text(r).includes("Noted: use the 808."), 8000);
      expect(taken).toEqual([]);
      expect(await r.chat.unsteer("q-4")).toBe(false);
      expect(taken).toEqual(["q-4"]);
    });

    it("left after the reply ends, starts the next reply", async () => {
      const r = await replaying();
      r.chat.send({ text: "slow", images: [] });
      await until(() => r.events.some((e) => e.type === "tool" && e.detail === "sleep"));
      r.chat.steer("q-3", { text: "hello", images: [] });
      r.chat.interrupt(); // Claude Code keeps it queued and runs it after the stopped reply
      await until(() => turnEnds(r) === 2);
      const order = r.events.filter((e) => e.type === "turn-end").map((e) => (e as { stopped: boolean }).stopped);
      expect(order).toEqual([true, false]);
      expect(r.taken).toEqual(["q-3"]);
    });
  });

  it("a refused resume rejects start with ResumeFailedError", async () => {
    const dir = tmpdir();
    const chat = new ClaudeChat();
    live.push(chat);
    await expect(chat.start(spec(dir, ["--resume", "00000000-0000-4000-8000-000000000bad"]), {})).rejects.toBeInstanceOf(ResumeFailedError);
  });

  it("a refused resume ends start without a turn end (no Stopped line, no Live turn end)", async () => {
    const dir = tmpdir();
    const chat = new ClaudeChat();
    live.push(chat);
    const events: ChatEvent[] = [];
    chat.on("event", (e: ChatEvent) => events.push(e));
    const err = await chat.start(spec(dir, ["--resume", "00000000-0000-4000-8000-000000000bad"]), {}).catch((e) => e);
    expect(err).toBeInstanceOf(ResumeFailedError);
    expect(err.message).toContain("No conversation found");
    expect(events).toEqual([]);
  });

  it("any other early exit while resuming is a plain Error, so the set keeps its chat", async () => {
    const dir = tmpdir();
    const chat = new ClaudeChat();
    live.push(chat);
    const err = await chat.start(spec(dir, ["--resume", "00000000-0000-4000-8000-000000000001"], { FAKE_CHAT_FAIL: "1" }), {}).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ResumeFailedError);
    expect(String(err.message)).toContain("fake failure");
  });

  it("kill during a turn interrupts it, and Claude Code is gone when kill resolves", async () => {
    const r = await rig();
    const pid = Number(fs.readFileSync(path.join(path.dirname(r.log), "log.pid"), "utf8"));
    r.chat.send({ text: "slow", images: [] });
    await until(() => r.events.some((e) => e.type === "tool" && e.detail === "sleep"));
    await r.chat.kill();
    expect(alive(pid)).toBe(false);
    expect(fs.readFileSync(r.log, "utf8")).toContain('"subtype":"interrupt"');
    expect(types(r, "error")).toEqual([]);
  });

  it("kill ends a Claude Code that ignores everything, within about 3 s", async () => {
    const r = await rig(undefined, { FAKE_STUBBORN: "1" });
    const pid = Number(fs.readFileSync(path.join(path.dirname(r.log), "log.pid"), "utf8"));
    r.chat.send({ text: "slow", images: [] });
    await until(() => r.events.some((e) => e.type === "tool" && e.detail === "sleep"));
    const t0 = Date.now();
    await r.chat.kill();
    expect(alive(pid)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(3200);
  }, 10000);

  it("another early exit rejects start with a plain Error", async () => {
    const dir = tmpdir();
    const chat = new ClaudeChat();
    live.push(chat);
    const err = await chat.start(spec(dir, [], { FAKE_CHAT_FAIL: "1" }), {}).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ResumeFailedError);
    expect(String(err.message)).toContain("fake failure");
  });

  it("the process dying mid-turn ends the turn with an error", async () => {
    const r = await rig();
    r.chat.send({ text: "crash", images: [] });
    await until(() => r.exits.length === 1);
    const tail = r.events.slice(-2);
    expect(tail[0]).toEqual({ type: "error", text: "The assistant stopped unexpectedly." });
    expect(tail[1]).toEqual({ type: "turn-end", stopped: true });
    expect(r.exits[0]).toEqual({ code: 1 });
  });

  it("sends images as image blocks", async () => {
    const r = await rig();
    const img = path.join(tmpdir(), "dot.png");
    fs.writeFileSync(img, PNG);
    r.chat.send({ text: "look", images: [img] });
    await until(() => turnEnds(r) === 1);
    expect(text(r)).toBe("Got 1 image(s).");
    expect(fs.readFileSync(r.log, "utf8")).toContain('"type":"image"');
  });

  it("lists models and changes the model", async () => {
    const r = await rig();
    expect(await r.chat.models()).toEqual([
      { id: "default", label: "Default (recommended)" },
      { id: "sonnet", label: "Sonnet" },
    ]);
    await r.chat.setModel("sonnet");
    expect(r.events).toContainEqual({ type: "model", model: "claude-sonnet-5-5" });
  });

  it("Fast mid-chat goes as a control request (no model call); Thorough needs a restart to get the user's own effort back", async () => {
    const dir = tmpdir();
    const chat = new ClaudeChat();
    live.push(chat);
    const sp = spec(dir, ["--session-id", "11111111-1111-4111-8111-111111111111"]);
    sp.chat = { resumeId: null, title: "t", speed: "thorough" };
    await chat.start(sp, {});
    const lines = () => fs.readFileSync(path.join(dir, "log.stdin"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(await chat.setSpeed("thorough")).toBe("applied"); // already: nothing to do
    expect(await chat.setSpeed("fast")).toBe("applied");
    const req = lines().filter((l) => l.request?.subtype === "apply_flag_settings");
    expect(req).toHaveLength(1);
    expect(req[0].request.settings).toEqual({ effortLevel: "low" });
    expect(lines().some((l) => l.type === "user")).toBe(false); // no message, so no model call
    expect(await chat.setSpeed("fast")).toBe("applied");
    expect(lines().filter((l) => l.request?.subtype === "apply_flag_settings")).toHaveLength(1);
    // Claude Code can't go back to the user's own level mid-session (null and "auto" both give its default): restart.
    expect(await chat.setSpeed("thorough")).toBe("restart");
    expect(lines().filter((l) => l.request?.subtype === "apply_flag_settings")).toHaveLength(1);
    // Started Fast (--effort low), Thorough is a restart too.
    const fast = new ClaudeChat();
    live.push(fast);
    const sp2 = spec(tmpdir(), ["--session-id", "11111111-1111-4111-8111-111111111112", "--effort", "low"]);
    sp2.chat = { resumeId: null, title: "t", speed: "fast" };
    await fast.start(sp2, {});
    expect(await fast.setSpeed("thorough")).toBe("restart");
  });

  it("unknown lines are ignored", async () => {
    const r = await rig(undefined, { FAKE_NOISE: "1" });
    r.chat.send({ text: "hello", images: [] });
    await until(() => turnEnds(r) === 1);
    expect(text(r)).toBe("Hi from fake claude");
    expect(types(r, "error")).toHaveLength(0);
  });

  it("a sub-agent's own messages are not drawn as the reply", async () => {
    const r = await rig();
    r.chat.send({ text: "agent", images: [] });
    await until(() => turnEnds(r) === 1);
    expect(text(r)).toBe("Agent done.");
    const toolIds = new Set(r.events.flatMap((e) => (e.type === "tool" ? [e.id] : [])));
    expect([...toolIds]).toEqual(["toolu_1"]);
    expect(r.events.filter((e) => e.type === "tool" && e.status === "done")).toHaveLength(1);
  });

  it("setModel after exit rejects", async () => {
    const r = await rig();
    r.chat.send({ text: "crash", images: [] });
    await until(() => r.exits.length === 1);
    await expect(r.chat.setModel("sonnet")).rejects.toThrow();
  });

  it("send after exit reports an error instead of waiting", async () => {
    const r = await rig();
    r.chat.send({ text: "crash", images: [] });
    await until(() => r.exits.length === 1);
    const before = r.events.length;
    r.chat.send({ text: "hello", images: [] });
    expect(r.events.slice(before)).toEqual([{ type: "error", text: "The assistant isn't running." }]);
  });

  it("answering an unknown or finished request does nothing", async () => {
    const r = await rig();
    r.chat.answer("nope", "once");
    r.chat.send({ text: "ask", images: [] });
    await until(() => types(r, "permission").length === 1);
    const id = permission(r).id;
    r.chat.answer(id, "once");
    r.chat.answer(id, "once");
    await until(() => turnEnds(r) === 1);
    const lines = fs.readFileSync(r.log, "utf8").split("\n").filter(Boolean);
    expect(lines.filter((l) => l.includes("control_response"))).toHaveLength(1);
    expect(lines.some((l) => l.includes("nope"))).toBe(false);
  });
});

describe("ClaudeChat tool servers", () => {
  const toolsRig = async (env: Record<string, string>) => {
    const seen: ToolServer[][] = [];
    const dir = tmpdir();
    const chat = new ClaudeChat();
    live.push(chat);
    chat.on("tools", (s: ToolServer[]) => seen.push(s));
    await chat.start(spec(dir, ["--session-id", "11111111-1111-4111-8111-111111111111"], env), {});
    return { chat, seen, log: path.join(dir, "log.stdin") };
  };

  it("says which tool servers didn't start, once it's ready", async () => {
    const r = await toolsRig({ FAKE_MCP_FAILED: "audial-live" });
    await until(() => r.seen.length > 0);
    expect(r.seen[0]).toEqual([
      { name: "audial-live", ok: false, error: 'MCP server "audial-live" connection timed out after 30000ms' },
      { name: "audial", ok: true },
    ]);
  });

  it("servers still connecting when it's ready are reported once they finish (Claude Code doesn't wait for them)", async () => {
    const r = await toolsRig({ FAKE_MCP_FAILED: "audial-live", FAKE_MCP_PENDING_MS: "1200" });
    await new Promise((x) => setTimeout(x, 300));
    expect(r.seen).toEqual([]); // pending says nothing yet
    await until(() => r.seen.length > 0, 8000);
    expect(r.seen[0]).toEqual([
      { name: "audial-live", ok: false, error: 'MCP server "audial-live" connection timed out after 30000ms' },
      { name: "audial", ok: true },
    ]);
  });

  it("reconnects the failed ones in place and says how they are now", async () => {
    const r = await toolsRig({ FAKE_MCP_FAILED: "audial-live,audial" });
    await until(() => r.seen.length > 0);
    expect(await r.chat.reconnectTools(["audial-live", "audial"])).toBe("done");
    expect(r.seen.at(-1)).toEqual([{ name: "audial-live", ok: true }, { name: "audial", ok: true }]);
    const sent = fs.readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(sent.filter((m) => m.request?.subtype === "mcp_reconnect").map((m) => m.request.serverName)).toEqual(["audial-live", "audial"]);
  });

  it("a reconnect that fails still reports the server as failed", async () => {
    const r = await toolsRig({ FAKE_MCP_FAILED: "audial-live", FAKE_MCP_RECONNECT: "fail" });
    await until(() => r.seen.length > 0);
    expect(await r.chat.reconnectTools(["audial-live"])).toBe("done");
    expect(r.seen.at(-1)?.find((s) => s.name === "audial-live")?.ok).toBe(false);
  });

  it("each turn's start line updates the servers' state too", async () => {
    const r = await toolsRig({ FAKE_MCP_FAILED: "audial" });
    await until(() => r.seen.length > 0);
    const before = r.seen.length;
    r.chat.send({ text: "hello", images: [] });
    await until(() => r.seen.length > before);
    expect(r.seen.at(-1)).toEqual([{ name: "audial-live", ok: true }, { name: "audial", ok: false }]);
  });
});
