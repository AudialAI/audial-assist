import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { liveContextText } from "../../src/main/hub/context";
import { type Hub, startHub } from "../../src/main/hub/server";
import { editRoots, FENCE_MESSAGE, pluginEditReply, preEditReply } from "../../src/main/undo/fence";
import type { ToolEvent } from "../../src/shared/types";
import { hubTestAddress, tmpdir, WIN } from "./helpers";

let hub: Hub;
let sock: string;
let work: string;
const logs: ToolEvent[] = [];
const hooks: [string, string, unknown][] = [];

function post(url: string, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, path: url, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

beforeEach(async () => {
  sock = hubTestAddress(tmpdir());
  work = path.join(tmpdir(), "work");
  fs.mkdirSync(work);
  logs.length = 0;
  hooks.length = 0;
  hub = await startHub(sock, {
    onLog: (e) => logs.push(e),
    onHook: async (agent, event, payload, launch) => {
      hooks.push([agent, event, payload]);
      if (event === "pre-edit") {
        // As the app answers it (app.ts): the work folder of the running launch, L1; Claude Code's gate sends no launch here.
        const roots = agent === "claude" ? [work] : editRoots(launch, { launchId: "L1", dir: work });
        return agent === "claude" ? preEditReply(payload, roots) : pluginEditReply(payload, roots);
      }
      return event === "prompt" ? "Live set \"S\" · 124 BPM" : "";
    },
  });
});
afterEach(async () => { await hub.close(); });

test("log events reach the handler", async () => {
  const ev = { type: "tool", phase: "start", call: 1, tool: "get_set", title: "Read the whole set", kind: "read", ts: 1 };
  expect((await post("/log", JSON.stringify(ev))).status).toBe(204);
  expect(logs).toEqual([ev]);
});

test("claude prompt hook returns the context text", async () => {
  const r = await post("/hook/claude/prompt", '{"prompt":"hi","session_id":"u"}');
  expect(r).toEqual({ status: 200, text: 'Live set "S" · 124 BPM' });
  expect(hooks[0]).toEqual(["claude", "prompt", { prompt: "hi", session_id: "u" }]);
});

test("turn-end hooks from each agent; bad JSON becomes {}", async () => {
  await post("/hook/claude/stop", "{}");
  await post("/hook/codex/turn-end", '{"type":"agent-turn-complete","thread-id":"t1"}');
  await post("/hook/opencode/turn-end", "not json");
  expect(hooks.map((h) => h.slice(0, 2))).toEqual([["claude", "stop"], ["codex", "turn-end"], ["opencode", "turn-end"]]);
  expect(hooks[2][2]).toEqual({});
});

test("a turn end with an oversized body still ends the turn, keeping its chat id", async () => {
  const id = "01a20964-f077-7ec1-bf49-53b636356ba0";
  const big = JSON.stringify({ type: "agent-turn-complete", "thread-id": id, "last-assistant-message": "x".repeat(1_200_000) });
  const r = await post("/hook/codex/turn-end", big);
  expect(r.status).toBe(200);
  expect(hooks).toEqual([["codex", "turn-end", { "thread-id": id }]]);
  await post("/hook/opencode/turn-end", JSON.stringify({ sessionID: "ses_abcdef9", junk: "y".repeat(1_200_000) }));
  expect(hooks[1]).toEqual(["opencode", "turn-end", { sessionID: "ses_abcdef9" }]);
});

test("an oversized log line is refused", async () => {
  const r = await post("/log", JSON.stringify({ type: "tool", phase: "start", call: 1, tool: "x", summary: "z".repeat(1_200_000) }));
  expect(r.status).toBe(413);
  expect(logs).toEqual([]);
});

const DENIED = { status: 200, text: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: FENCE_MESSAGE } }) };
const preEdit = (body: unknown) => post("/hook/claude/pre-edit", typeof body === "string" ? body : JSON.stringify(body));
const write = (file_path: unknown, more: Record<string, unknown> = {}) => ({ tool_name: "Write", tool_input: { file_path, content: "x" }, ...more });

test("pre-edit allows a path inside the work folder", async () => {
  expect(await preEdit(write(path.join(work, "x.txt")))).toEqual({ status: 200, text: "" });
  expect(await preEdit(write(path.join(work, "new", "sub", "x.txt")))).toEqual({ status: 200, text: "" });
  expect(await preEdit({ tool_name: "MultiEdit", tool_input: { file_path: path.join(work, "x.txt"), edits: [] } })).toEqual({ status: 200, text: "" });
  expect(await preEdit({ tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(work, "n.ipynb"), new_source: "" } })).toEqual({ status: 200, text: "" });
  expect(await preEdit(write("x.txt", { cwd: work }))).toEqual({ status: 200, text: "" }); // relative: from the hook's cwd
  expect(hooks.at(-1)?.slice(0, 2)).toEqual(["claude", "pre-edit"]);
});

test("pre-edit denies a path outside with the fence message", async () => {
  const out = tmpdir();
  expect(await preEdit(write(path.join(out, "x.txt")))).toEqual(DENIED);
  expect(await preEdit(write(path.join(work, "..", "x.txt")))).toEqual(DENIED);
  fs.symlinkSync(out, path.join(work, "link"));
  expect(await preEdit(write(path.join(work, "link", "x.txt")))).toEqual(DENIED);
  expect(await preEdit({ tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(out, "n.ipynb") } })).toEqual(DENIED);
  expect(await preEdit(write("../x.txt", { cwd: work }))).toEqual(DENIED);
  expect(await preEdit(write("~/x.txt", { cwd: work }))).toEqual(DENIED); // the home folder, if the tool expands ~
});

test("pre-edit fails closed: no path, a path it can't read or a body it can't parse is denied", async () => {
  for (const body of [write(undefined), write(42), write(""), write("x.txt"), { tool_name: "Write" }, {}, "not json", "[]",
    { tool_input: { file_path: path.join(work, "x.txt"), notebook_path: "/elsewhere/n.ipynb" } }]) {
    expect(await preEdit(body), JSON.stringify(body)).toEqual(DENIED);
  }
});

test("a pre-edit with a body over the hook limit is still judged by its path", async () => {
  const big = "y".repeat(1_200_000);
  expect(await preEdit({ tool_name: "Write", tool_input: { file_path: path.join(work, "big.txt"), content: big } })).toEqual({ status: 200, text: "" });
  expect(await preEdit({ tool_name: "Write", tool_input: { file_path: path.join(tmpdir(), "big.txt"), content: big } })).toEqual(DENIED);
});

test("a pre-edit path with a character split between two reads is read whole", async () => {
  const name = "é".repeat(3);
  fs.symlinkSync(tmpdir(), path.join(work, name)); // a link out, under a name that isn't plain ASCII
  const body = Buffer.from(JSON.stringify(write(path.join(work, name, "x.txt"))));
  const cut = body.indexOf(Buffer.from("é")) + 1; // between the two bytes of the first é
  const reply = await new Promise<string>((resolve, reject) => {
    const c = net.connect(sock);
    let out = "";
    c.on("data", (d) => (out += d));
    c.on("end", () => resolve(out));
    c.on("error", reject);
    c.write(`POST /hook/claude/pre-edit HTTP/1.1\r\nHost: hub\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
    c.write(body.subarray(0, cut));
    setTimeout(() => c.end(body.subarray(cut)), 50);
  });
  expect(reply.split("\r\n\r\n")[1]).toBe(DENIED.text);
});

test("a pre-edit the app fails to answer is an error, never an empty allow", async () => {
  await hub.close();
  hub = await startHub(sock, { onLog: () => {}, onHook: () => { throw new Error("boom"); } });
  expect((await preEdit(write(path.join(work, "x.txt")))).status).toBe(500);
  expect(await post("/hook/claude/stop", "{}")).toEqual({ status: 200, text: "" }); // other hooks stay fail-open
});

const ocEdit = (body: unknown, launch = "L1") =>
  post(`/hook/opencode/pre-edit?launch=${launch}`, typeof body === "string" ? body : JSON.stringify(body));
const ocAllowed = { status: 200, text: "allow" };
const ocDenied = { status: 200, text: "deny" };

test("OpenCode's pre-edit allows paths inside the work folder of the running launch", async () => {
  expect(await ocEdit({ tool: "write", cwd: work, paths: [path.join(work, "x.txt")] })).toEqual(ocAllowed);
  expect(await ocEdit({ tool: "apply_patch", cwd: work, paths: ["a.txt", "new/sub/b.txt", path.join(work, "c.txt")] })).toEqual(ocAllowed);
  expect(hooks.at(-1)?.slice(0, 2)).toEqual(["opencode", "pre-edit"]);
});

test("OpenCode's pre-edit denies a path outside, and every path from a launch the app isn't running", async () => {
  const out = tmpdir();
  expect(await ocEdit({ tool: "write", cwd: work, paths: [path.join(out, "x.txt")] })).toEqual(ocDenied);
  expect(await ocEdit({ tool: "apply_patch", cwd: work, paths: ["a.txt", "../x.txt"] })).toEqual(ocDenied); // one out is enough
  fs.symlinkSync(out, path.join(work, "link"));
  expect(await ocEdit({ tool: "write", cwd: work, paths: [path.join(work, "link", "x.txt")] })).toEqual(ocDenied);
  expect(await ocEdit({ tool: "write", cwd: work, paths: ["~/x.txt"] })).toEqual(ocDenied);
  for (const launch of ["L0", ""]) {
    expect(await ocEdit({ tool: "write", cwd: work, paths: [path.join(work, "x.txt")] }, launch), launch).toEqual(ocDenied);
  }
});

test("OpenCode's pre-edit fails closed: no paths, a path it can't read, no folder for a relative one, or a body it can't parse", async () => {
  for (const body of [{}, { paths: [] }, { paths: "x" }, { paths: [42] }, { paths: [""] }, { cwd: work, paths: [path.join(work, "x.txt"), null] },
    { paths: ["x.txt"] }, { cwd: "relative", paths: ["x.txt"] }, "not json", "[]"]) {
    expect(await ocEdit(body), JSON.stringify(body)).toEqual(ocDenied);
  }
});

test("OpenCode's pre-edit takes a body over the hook limit", async () => {
  const big = "y".repeat(1_200_000);
  expect(await ocEdit({ tool: "write", cwd: work, paths: [path.join(work, "x.txt")], pad: big })).toEqual(ocAllowed);
  expect(await ocEdit({ tool: "write", cwd: work, paths: [path.join(tmpdir(), "x.txt")], pad: big })).toEqual(ocDenied);
});

test("an OpenCode pre-edit the app fails to answer is an error", async () => {
  await hub.close();
  hub = await startHub(sock, { onLog: () => {}, onHook: () => { throw new Error("boom"); } });
  expect((await ocEdit({ tool: "write", cwd: work, paths: [path.join(work, "x.txt")] })).status).toBe(500);
  expect(await post("/hook/opencode/turn-end", "{}")).toEqual({ status: 200, text: "" }); // its turn end stays fail-open
});

test("404 on unknown routes and agents", async () => {
  expect((await post("/hook/claude/turn-end", "{}")).status).toBe(404);
  expect((await post("/hook/gemini/stop", "{}")).status).toBe(404);
  expect((await post("/hook/codex/pre-edit", "{}")).status).toBe(404);
  expect((await post("/other", "{}")).status).toBe(404);
});

test.skipIf(WIN)("a stale socket file is replaced and the socket is private", async () => {
  await hub.close();
  fs.writeFileSync(sock, "stale");
  hub = await startHub(sock, { onLog: () => {}, onHook: () => "" });
  expect(fs.statSync(sock).isSocket()).toBe(true);
  expect(fs.statSync(sock).mode & 0o077).toBe(0);
  expect((await post("/hook/claude/stop", "{}")).status).toBe(200);
});

test.runIf(WIN)("Windows: the hub is a named pipe; a second hub on the same name is refused, the first keeps answering", async () => {
  expect(sock).toMatch(/^\\\\\.\\pipe\\/);
  await expect(startHub(sock, { onLog: () => {}, onHook: () => "" })).rejects.toThrow();
  expect((await post("/hook/claude/stop", "{}")).status).toBe(200);
});

test("live context text", () => {
  expect(liveContextText({ connected: false })).toMatch(/isn't connected/);
  expect(liveContextText({
    connected: true, name: "Sunrise", tempo: 124, playing: false, signature: [4, 4],
    selected_track: { index: 1, ref: 9002, name: "Bass", kind: "midi" },
    detail_clip: { track: 2, track_ref: 9003, track_name: "Chords", slot: 0, start: null, name: "Chords", length: 16, is_midi: true },
  })).toBe('[Live] Set "Sunrise" · 124 BPM · stopped · selected track: Bass (MIDI, #9002) · selected clip: "Chords" on Chords (#9003, slot index 0, 4 bars)');
  // A control surface from before ids: positions, said as the tools count them (from 0), never as "#".
  expect(liveContextText({
    connected: true, name: "Sunrise", tempo: 124, playing: false, signature: [4, 4],
    selected_track: { index: 1, name: "Bass", kind: "midi" },
    detail_clip: { track: 2, track_name: "Chords", slot: null, start: 16, name: "Chords", length: 8, is_midi: true },
  })).toBe('[Live] Set "Sunrise" · 124 BPM · stopped · selected track: Bass (MIDI, index 1) · selected clip: "Chords" on Chords (track index 2, at bar 5, 2 bars)');
  expect(liveContextText({ connected: true, name: "", tempo: 90.5, playing: true, position: 32, signature: [3, 4] }))
    .toBe('[Live] Set "Untitled set" · 90.5 BPM · playing at bar 11.67');
});
