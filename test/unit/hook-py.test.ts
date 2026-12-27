// The Windows hook (resources/hooks/audial_hook.py, run by the bundled uv): the same contract as the sh hook, against a
// named pipe on Windows and a Unix socket elsewhere (so it is checked on every machine).
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { resourcesDir } from "../../src/main/paths";
import { FENCE_MESSAGE } from "../../src/main/undo/fence";
import { hubTestAddress, tmpdir, WIN } from "./helpers";

const PY = [WIN ? "python" : "python3"].find((p) => spawnSync(p, ["--version"]).status === 0);
const HOOK = path.join(resourcesDir(), "hooks", "audial_hook.py");
let server: http.Server;
let sock: string;
const got: { url: string; body: string }[] = [];
let slow = false;
/** What the test app answers (status and body); the gate is checked against each. `raw`: these bytes on the socket
 * instead, then it closes (a reply cut off, or one without its length). */
let answer: { status: number; body: string } | { raw: string } | null = null;

beforeAll(async () => {
  sock = hubTestAddress(path.join(tmpdir("afl pyhook "), ""), "h.sock");
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push({ url: req.url!, body });
      if (slow) return; // never answers: the hook must give up by itself
      const a = answer ?? { status: 200, body: "context: 124 BPM · ok" };
      if ("raw" in a) { req.socket.end(a.raw); return; }
      res.writeHead(a.status, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(a.body) });
      res.end(a.body);
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
});
afterAll(() => { server.closeAllConnections(); server.close(); });

function hook(args: string[], input: string, env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const p = spawn(PY!, ["-I", HOOK, ...args], { env: { ...(WIN ? { SystemRoot: process.env.SystemRoot ?? "" } : {}), ...env } });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr, ms: Date.now() - t0 }));
    p.stdin.end(input);
  });
}

test.skipIf(!PY)("posts the body from stdin with the launch id and prints the reply", async () => {
  const r = await hook(["claude", "prompt"], '{"prompt":"héllo"}', { AUDIAL_APP_SOCKET: sock, AUDIAL_LAUNCH_ID: "L1" });
  expect(r.status).toBe(0);
  expect(r.stdout).toBe("context: 124 BPM · ok");
  expect(got.at(-1)).toEqual({ url: "/hook/claude/prompt?launch=L1", body: '{"prompt":"héllo"}' });
});

test.skipIf(!PY)("takes the body from its third argument (Codex notify)", async () => {
  const body = '{"type":"agent-turn-complete","thread-id":"abc","last-assistant-message":"a & b | \\"c\\" 100%"}';
  const r = await hook(["codex", "turn-end", body], "", { AUDIAL_APP_SOCKET: sock });
  expect(r.status).toBe(0);
  expect(got.at(-1)).toEqual({ url: "/hook/codex/turn-end?launch=", body });
});

test.skipIf(!PY)("exits 0 quietly when the app isn't there, and gives up on an app that doesn't answer", async () => {
  const missing = WIN ? "\\\\.\\pipe\\afl-no-such-pipe" : "/tmp/afl-no-such.sock";
  expect(await hook(["claude", "stop"], "{}", { AUDIAL_APP_SOCKET: missing })).toMatchObject({ status: 0, stdout: "" });
  expect(await hook(["claude", "stop"], "{}", {})).toMatchObject({ status: 0, stdout: "" });
  slow = true;
  try {
    const r = await hook(["claude", "stop"], "{}", { AUDIAL_APP_SOCKET: sock });
    expect(r).toMatchObject({ status: 0, stdout: "" });
    expect(r.ms).toBeLessThan(8000);
  } finally { slow = false; }
});

// --gate: Claude Code's gate before a file edit on Windows, where the sh gate can't run. The same contract as
// hooks/audial-gate: the app's reply is printed (empty: the edit goes on), and with no app to ask it fails closed.
const refused = { status: 2, stdout: "", stderr: expect.stringMatching(new RegExp(`^${FENCE_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\r?\n$`)) };
const edit = '{"tool_name":"Write","tool_input":{"file_path":"x"}}';

test.skipIf(!PY)("--gate prints the app's reply and posts the edit with the launch id", async () => {
  const deny = '{"hookSpecificOutput":{"permissionDecision":"deny"}}';
  for (const body of ["", deny]) {
    answer = { status: 200, body };
    try {
      expect(await hook(["--gate", "claude", "pre-edit"], edit, { AUDIAL_APP_SOCKET: sock, AUDIAL_LAUNCH_ID: "L1" }))
        .toMatchObject({ status: 0, stdout: body, stderr: "" });
      expect(got.at(-1)).toEqual({ url: "/hook/claude/pre-edit?launch=L1", body: edit });
    } finally { answer = null; }
  }
});

test.skipIf(!PY)("--gate refuses the edit when the app isn't there, answers with an error, or doesn't answer", async () => {
  const missing = WIN ? "\\\\.\\pipe\\afl-no-such-pipe" : "/tmp/afl-no-such.sock";
  expect(await hook(["--gate", "claude", "pre-edit"], edit, { AUDIAL_APP_SOCKET: missing })).toMatchObject(refused);
  expect(await hook(["--gate", "claude", "pre-edit"], edit, {})).toMatchObject(refused);
  answer = { status: 500, body: "" };
  try {
    expect(await hook(["--gate", "claude", "pre-edit"], edit, { AUDIAL_APP_SOCKET: sock })).toMatchObject(refused);
  } finally { answer = null; }
  slow = true;
  try {
    const r = await hook(["--gate", "claude", "pre-edit"], edit, { AUDIAL_APP_SOCKET: sock });
    expect(r).toMatchObject(refused);
    expect(r.ms).toBeLessThan(8000);
  } finally { slow = false; }
});

test.skipIf(!PY)("--gate refuses the edit when the app's answer is cut off or doesn't say how long it is", async () => {
  const deny = '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"outside the work folder"}}';
  const head = (more: string) => `HTTP/1.1 200 OK\r\ncontent-type: text/plain; charset=utf-8\r\n${more}connection: close\r\n\r\n`;
  for (const raw of [
    head(`content-length: ${deny.length}\r\n`) + deny.slice(0, 20), // the app went before the deny was all there
    head("content-length: 0\r\n").replace("content-length: 0", `content-length: ${deny.length}`), // no body at all
    head("") + deny, // no length: the gate can't tell an allow from a deny that was cut off
  ]) {
    answer = { raw };
    try {
      expect(await hook(["--gate", "claude", "pre-edit"], edit, { AUDIAL_APP_SOCKET: sock })).toMatchObject(refused);
    } finally { answer = null; }
  }
  // The hook itself still passes on what came: its reply is only context for the agent.
  answer = { raw: head(`content-length: ${deny.length}\r\n`) + deny.slice(0, 20) };
  try {
    expect(await hook(["claude", "prompt"], "{}", { AUDIAL_APP_SOCKET: sock })).toMatchObject({ status: 0 });
  } finally { answer = null; }
});
