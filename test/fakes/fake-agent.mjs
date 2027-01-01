// A stand-in for claude / codex / opencode in the app's terminal: answers the status commands the app runs, and
// otherwise records how it was started and what was typed, and echoes input.
import fs from "node:fs";
import http from "node:http";

const [name, ...args] = process.argv.slice(2);
const log = process.env.FAKE_AGENT_LOG;
const out = (s) => process.stdout.write(s);
const ocVersion = process.env.FAKE_OPENCODE_VERSION || "1.19.3";
// OpenCode 2 (and later) prints its version as "opencode v2.7.0", and has its own API (fake-chat-opencode2.mjs).
const oc2 = Number(ocVersion.split(".")[0]) >= 2;
const versions = { claude: "2.1.330 (Claude Code)", codex: "codex-cli 0.153.4", opencode: oc2 ? `opencode v${ocVersion}` : ocVersion };
if (args[0] === "--version") { out(versions[name] + "\n"); process.exit(0); }
if (name === "claude" && args[0] === "auth") { out(`{"loggedIn": ${process.env.FAKE_CLAUDE_LOGGED_OUT ? "false" : "true"}}\n`); process.exit(0); }
if (name === "codex" && args[0] === "login" && args[1] === "status") {
  if (process.env.FAKE_CODEX_LOGGED_OUT) { out("Not logged in\n"); process.exit(1); }
  out("Logged in using ChatGPT\n"); process.exit(0);
}
if (name === "opencode" && args[0] === "providers") { out("└  1 credentials\n"); process.exit(0); }
if (name === "opencode" && args[0] === "auth" && args[1] === "list") {
  out(JSON.stringify([{ id: "zai", name: "Z.AI", connections: [{ type: "credential", id: "cred_1", label: "API key", method: "key" }] }]) + "\n");
  process.exit(0);
}
if (log) {
  fs.appendFileSync(log, JSON.stringify({ name, args, cwd: process.cwd(), pid: process.pid,
    env: { AUDIAL_APP_SOCKET: process.env.AUDIAL_APP_SOCKET, AUDIAL_HOOK: process.env.AUDIAL_HOOK, TERM: process.env.TERM,
      CODEX_HOME: process.env.CODEX_HOME } }) + "\n");
}
// Codex's own sign-in (`codex login`): recorded above, then done, as the real one is once the browser sign-in ends.
if (name === "codex" && args[0] === "login") { out("Successfully logged in\n"); process.exit(0); }
const structured = (name === "claude" && args.includes("--input-format")) || (name === "codex" && args[0] === "app-server")
  || (name === "opencode" && args[0] === "serve");
if (structured) {
  const { run } = await import(`./fake-chat-${name}${name === "opencode" && oc2 ? "2" : ""}.mjs`);
  await run(args);
} else {
  // OpenCode 2's terminal app: Assist's plugin tells the app it started (FAKE_NO_PLUGIN: it didn't), after
  // FAKE_PLUGIN_DELAY_MS, or once the file FAKE_PLUGIN_READY_FILE exists.
  const whenReady = (go) => {
    const file = process.env.FAKE_PLUGIN_READY_FILE;
    if (!file) return setTimeout(go, Number(process.env.FAKE_PLUGIN_DELAY_MS || 0));
    const t = setInterval(() => { if (fs.existsSync(file)) { clearInterval(t); go(); } }, 50);
  };
  if (name === "opencode" && oc2 && !process.env.FAKE_NO_PLUGIN && process.env.AUDIAL_APP_SOCKET) whenReady(() => {
    const req = http.request({ socketPath: process.env.AUDIAL_APP_SOCKET, method: "POST",
      path: `/hook/opencode/plugin-ready?launch=${encodeURIComponent(process.env.AUDIAL_LAUNCH_ID || "")}`,
      headers: { "content-type": "application/json", "content-length": 2 } }, (res) => res.resume());
    req.on("error", () => {});
    req.end("{}");
  });
  out(`fake ${name} ready\r\n> `);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on("data", (d) => {
    const s = d.toString("utf8");
    if (log) fs.appendFileSync(log + ".input", s);
    out(s);
    if (s.includes("\x04")) process.exit(0);
  });
}
