import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, expect, test as vtest } from "vitest";
import { hookScript } from "../../src/main/mcp/servers";
import { tmpdir, WIN } from "./helpers";

// The sh hook is macOS's; Windows runs the Python one (hook-py.test.ts).
const test = vtest.skipIf(WIN);

let server: http.Server;
let sock: string;
const got: { url: string; body: string }[] = [];

beforeAll(async () => {
  if (WIN) return;
  const dir = path.join(tmpdir("afl hook "), "a b");
  fs.mkdirSync(dir);
  sock = path.join(dir, "h.sock");
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => { got.push({ url: req.url!, body }); res.end("context: 124 BPM"); });
  });
  await new Promise<void>((r) => server.listen(sock, r));
});
afterAll(() => server?.close());

// Async: the test's own server must keep answering while the hook runs.
function hook(args: string[], input: string, socket: string | undefined): Promise<{ status: number | null; stdout: string }> {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
  if (socket) env.AUDIAL_APP_SOCKET = socket;
  return new Promise((resolve) => {
    const p = spawn(hookScript(), args, { env });
    let stdout = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.on("close", (status) => resolve({ status, stdout }));
    p.stdin.end(input);
  });
}

test("hook posts the body from stdin and prints the reply", async () => {
  const r = await hook(["claude", "prompt"], '{"prompt":"hi"}', sock);
  expect(r.status).toBe(0);
  expect(r.stdout).toBe("context: 124 BPM");
  expect(got.at(-1)).toEqual({ url: "/hook/claude/prompt?launch=", body: '{"prompt":"hi"}' });
});

test("hook takes the body from its third argument (Codex notify)", async () => {
  const r = await hook(["codex", "turn-end", '{"type":"agent-turn-complete","thread-id":"abc"}'], "", sock);
  expect(r.status).toBe(0);
  expect(got.at(-1)).toEqual({ url: "/hook/codex/turn-end?launch=", body: '{"type":"agent-turn-complete","thread-id":"abc"}' });
});

test("hook exits 0 quietly when the app isn't listening", async () => {
  expect(await hook(["claude", "stop"], "{}", "/tmp/afl-no-such.sock")).toMatchObject({ status: 0, stdout: "" });
  expect(await hook(["claude", "stop"], "{}", undefined)).toMatchObject({ status: 0, stdout: "" });
});

test("hook script is executable", () => {
  expect(fs.statSync(hookScript()).mode & 0o111).not.toBe(0);
});
