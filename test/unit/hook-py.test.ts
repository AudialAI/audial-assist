// The Windows hook (resources/hooks/audial_hook.py, run by the bundled uv): the same contract as the sh hook, against a
// named pipe on Windows and a Unix socket elsewhere (so it is checked on every machine).
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { resourcesDir } from "../../src/main/paths";
import { hubTestAddress, tmpdir, WIN } from "./helpers";

const PY = [WIN ? "python" : "python3"].find((p) => spawnSync(p, ["--version"]).status === 0);
const HOOK = path.join(resourcesDir(), "hooks", "audial_hook.py");
let server: http.Server;
let sock: string;
const got: { url: string; body: string }[] = [];
let slow = false;

beforeAll(async () => {
  sock = hubTestAddress(path.join(tmpdir("afl pyhook "), ""), "h.sock");
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push({ url: req.url!, body });
      if (slow) return; // never answers: the hook must give up by itself
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength("context: 124 BPM · ok") });
      res.end("context: 124 BPM · ok");
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
});
afterAll(() => { server.closeAllConnections(); server.close(); });

function hook(args: string[], input: string, env: Record<string, string>): Promise<{ status: number | null; stdout: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const p = spawn(PY!, ["-I", HOOK, ...args], { env: { ...(WIN ? { SystemRoot: process.env.SystemRoot ?? "" } : {}), ...env } });
    let stdout = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.on("close", (status) => resolve({ status, stdout, ms: Date.now() - t0 }));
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
