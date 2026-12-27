import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, expect, test as vtest } from "vitest";
import { gateCommand } from "../../src/main/mcp/servers";
import { FENCE_MESSAGE } from "../../src/main/undo/fence";
import { tmpdir, WIN } from "./helpers";

// The gate is sh (macOS); the fence it belongs to is macOS's.
const test = vtest.skipIf(WIN);

const DENY = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: FENCE_MESSAGE } });
let server: http.Server;
let sock: string;
let reply: (res: http.ServerResponse) => void = (res) => res.end("");
const got: { url: string; body: string }[] = [];

beforeAll(async () => {
  if (WIN) return;
  const dir = path.join(tmpdir("afl gate "), "a b");
  fs.mkdirSync(dir);
  sock = path.join(dir, "h.sock");
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => { got.push({ url: req.url!, body }); reply(res); });
  });
  await new Promise<void>((r) => server.listen(sock, r));
});
afterAll(() => { server?.closeAllConnections(); server?.close(); });

// Async: the test's own server must keep answering while the gate runs.
function gate(input: string, socket: string | undefined, launch?: string): Promise<{ status: number | null; stdout: string; stderr: string; ms: number }> {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
  if (socket) env.AUDIAL_APP_SOCKET = socket;
  if (launch) env.AUDIAL_LAUNCH_ID = launch;
  const t0 = Date.now();
  return new Promise((resolve) => {
    const p = spawn(gateCommand()[0], ["claude", "pre-edit"], { env });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", (e) => resolve({ status: null, stdout, stderr: String(e), ms: Date.now() - t0 }));
    p.on("close", (status) => resolve({ status, stdout, stderr, ms: Date.now() - t0 }));
    p.stdin.end(input);
  });
}

const edit = '{"tool_name":"Write","tool_input":{"file_path":"/x/y.txt","content":"it\'s"}}';

test("the gate exits 2 when the app isn't there", async () => {
  for (const socket of ["/tmp/afl-no-such.sock", undefined]) {
    const r = await gate(edit, socket);
    expect(r).toMatchObject({ status: 2, stdout: "" });
    expect(r.stderr.trim()).toBe(FENCE_MESSAGE);
  }
});

test("the gate passes the app's deny through", async () => {
  reply = (res) => res.end(DENY);
  const r = await gate(edit, sock, "L1");
  expect(r).toMatchObject({ status: 0, stdout: DENY, stderr: "" });
  expect(got.at(-1)).toEqual({ url: "/hook/claude/pre-edit?launch=L1", body: edit });
});

test("an empty reply lets the edit go on", async () => {
  reply = (res) => res.end("");
  expect(await gate(edit, sock)).toMatchObject({ status: 0, stdout: "", stderr: "" });
});

test("an error from the app refuses the edit", async () => {
  reply = (res) => { res.writeHead(500); res.end(""); };
  const r = await gate(edit, sock);
  expect(r).toMatchObject({ status: 2, stdout: "" });
  expect(r.stderr.trim()).toBe(FENCE_MESSAGE);
});

test("an app that doesn't answer in 5 s refuses the edit", async () => {
  reply = () => { /* never answers */ };
  const r = await gate(edit, sock);
  expect(r).toMatchObject({ status: 2, stdout: "" });
  expect(r.stderr.trim()).toBe(FENCE_MESSAGE);
  expect(r.ms).toBeLessThan(9000);
}, 15_000);

test("gate script is executable", () => {
  expect(fs.statSync(gateCommand()[0]).mode & 0o111).not.toBe(0);
});
