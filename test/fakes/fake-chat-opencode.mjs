// A stand-in for `opencode serve`: a local HTTP + SSE server that speaks the slice of OpenCode's protocol the chat
// adapter uses. Scripted by the user's text: "ask", "slow", "crash", "dup", "mcp", "question", "task" (a sub-agent
// whose own session asks for a permission), "taskq" (one that asks a question); anything else gets a short reply.
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

const SESSION = "ses_fake0001";
const CHILD = "ses_child0001";
const text = { input: { text: true, image: false } };
const effort = (e) => ({ reasoningEffort: e });
// Reasoning variants as `opencode serve` 1.19.3 lists them (name -> the options it sends); glm-4.6 has none.
const MODELS = {
  "glm-4.6": { id: "glm-4.6", providerID: "zai", name: "GLM-4.6", capabilities: text, variants: {} },
  "glm-5v": { id: "glm-5v", providerID: "zai", name: "GLM-5V", capabilities: { input: { text: true, image: true } } },
  "glm-5.3": { id: "glm-5.3", providerID: "zai", name: "GLM-5.3", capabilities: text,
    variants: { high: effort("high"), low: effort("low"), max: effort("max") } },
  "glm-5.2": { id: "glm-5.2", providerID: "zai", name: "GLM-5.2", capabilities: text, variants: { max: effort("max"), high: effort("high") } },
  "glm-z": { id: "glm-z", providerID: "zai", name: "GLM-Z", capabilities: text,
    variants: { none: effort("none"), turbo: effort("turbo"), low: effort("low"), minimal: effort("minimal") } },
  "glm-off": { id: "glm-off", providerID: "zai", name: "GLM-Off", capabilities: text,
    variants: { minimal: { ...effort("minimal"), disabled: true }, low: effort("low") } },
};

export async function run(args) {
  if (process.env.FAKE_CHAT_FAIL === "1") process.exit(2);
  const password = process.env.OPENCODE_SERVER_PASSWORD ?? "";
  const log = process.env.FAKE_AGENT_LOG;
  const record = (s) => { if (log) fs.appendFileSync(log + ".stdin", s + "\n"); };
  const clients = new Set();
  const pending = new Map(); // permission id -> the session it belongs to
  const questions = new Map(); // question id -> the session it belongs to
  let seq = 0;
  let msg = "";
  let turnActive = false;

  const emit = (type, properties) => {
    const line = `data: ${JSON.stringify({ id: `evt_${++seq}`, type, properties })}\n\n`;
    for (const c of clients) c.write(line);
  };
  const assistant = () => { msg = `msg_${++seq}`; emit("message.updated", { sessionID: SESSION, info: { id: msg, role: "assistant" } }); };
  const part = (p) => emit("message.part.updated", { sessionID: SESSION, part: { messageID: msg, ...p } });
  const delta = (partID, d) => emit("message.part.delta", { sessionID: SESSION, messageID: msg, partID, field: "text", delta: d });
  const idle = () => { turnActive = false; emit("session.idle", { sessionID: SESSION }); };
  const bash = (status, extra = {}) => part({ id: "prt_tool", type: "tool", tool: "bash", callID: "call_1", state: { status, input: { command: "ls" }, ...extra } });
  const task = (status) => part({ id: "prt_task", type: "tool", tool: "task", callID: "call_task", state: { status, input: { description: "look around" } } });
  const child = () => {
    // A sub-agent gets its own session, whose parent is ours.
    const info = { id: CHILD, parentID: SESSION, slug: "child", projectID: "global", directory: "/x", title: "look around", version: "1.19.3", time: { created: 1, updated: 1 } };
    emit("session.created", { sessionID: CHILD, info });
    emit("session.updated", { sessionID: CHILD, info });
  };
  const ask = (sessionID, id, text) => {
    questions.set(id, sessionID);
    emit("question.asked", { id, sessionID, questions: [{ question: text, header: "Key", options: [{ label: "C", description: "" }, { label: "D", description: "" }] }],
      tool: { messageID: msg, callID: "call_q" } });
  };

  function reply(text) {
    if (process.env.FAKE_NOISE === "1") {
      for (const c of clients) c.write("data: this is not json\n\n: comment\n\n");
      emit("plugin.added", {});
      emit("session.next.whatever", { sessionID: SESSION });
    }
    // A user message first, whose parts must not show up as the assistant's.
    emit("message.updated", { sessionID: SESSION, info: { id: "msg_user", role: "user" } });
    emit("message.part.updated", { sessionID: SESSION, part: { id: "prt_user", messageID: "msg_user", type: "text", text } });
    if (text.includes("crash")) process.exit(1);
    assistant();
    if (/\b(ask|drop)\b/.test(text)) {
      bash("running");
      pending.set("per_1", SESSION);
      emit("permission.asked", { id: "per_1", sessionID: SESSION, permission: "bash", patterns: ["ls"], metadata: { command: "ls" }, always: ["ls *"] });
      if (text.includes("drop")) setTimeout(() => { for (const c of clients) c.end(); clients.clear(); }, 50);
    } else if (text.includes("taskq")) {
      task("running");
      child();
      ask(CHILD, "que_2", "Which key should the sub-agent use?");
    } else if (text.includes("task")) {
      task("running");
      child();
      pending.set("per_2", CHILD);
      emit("permission.asked", { id: "per_2", sessionID: CHILD, permission: "bash", patterns: ["pwd"], metadata: { command: "pwd" }, always: ["pwd *"] });
    } else if (text.includes("question")) {
      part({ id: "prt_q", type: "tool", tool: "question", callID: "call_q", state: { status: "running", input: {} } });
      ask(SESSION, "que_1", "Which key is the song in?");
    } else if (text.includes("slow")) {
      bash("running");
    } else if (text.includes("mcp")) {
      // An MCP tool call as `opencode serve` 1.19.3 sends it (seen in the real journey): the arguments are only in
      // state.input, and the title is empty.
      const mcp = (state) => part({ id: "prt_mcp", sessionID: SESSION, type: "tool", callID: "call_mcp", tool: "audial-live_transport", state });
      mcp({ status: "pending", input: {}, raw: "" });
      mcp({ status: "running", input: { tempo: 121 }, time: { start: 1 } });
      mcp({ status: "completed", input: { tempo: 121 }, output: "{\n  \"tempo\": 121.0\n}", title: "", metadata: { truncated: false }, time: { start: 1, end: 2 } });
      part({ id: "prt_t", type: "text", text: "Tempo set to 121 BPM." });
      idle();
    } else {
      part({ id: "prt_r", type: "reasoning", text: "" });
      delta("prt_r", "Think");
      delta("prt_r", "ing");
      part({ id: "prt_r", type: "reasoning", text: "Thinking" });
      part({ id: "prt_t", type: "text", text: "" });
      delta("prt_t", "Hi from ");
      delta("prt_t", "fake opencode");
      part({ id: "prt_t", type: "text", text: "Hi from fake opencode" });
      idle();
      if (text.includes("dup")) idle();
    }
  }

  // FAKE_MCP_FAILED: tool servers (comma-separated) that didn't start.
  const failedServers = new Set((process.env.FAKE_MCP_FAILED ?? "").split(",").filter(Boolean));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const auth = req.headers.authorization === "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
    record(`${auth ? "" : "401 "}${req.method} ${req.url}`);
    if (!auth) { res.writeHead(401); res.end(); return; }
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const json = (v, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
      let b = {};
      try { b = body ? JSON.parse(body) : {}; } catch { /* ignore */ }
      const p = url.pathname;
      if (req.method === "GET" && p === "/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        clients.add(res);
        res.on("close", () => clients.delete(res));
        res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
      } else if (req.method === "POST" && p === "/session") json({ id: SESSION, title: b.title });
      else if (req.method === "GET" && p.startsWith("/session/")) {
        if (p.endsWith("ses_badbadbad")) json({ name: "NotFoundError" }, 404);
        // A session remembers the model its last message used.
        else if (p.endsWith("ses_glm53")) json({ id: "ses_glm53", model: { id: "glm-5.3", providerID: "zai", variant: "low" } });
        else json({ id: p.split("/")[2] });
      } else if (req.method === "POST" && p.endsWith("/prompt_async")) {
        if (log) fs.appendFileSync(log + ".prompts", body + "\n");
        const text = (b.parts ?? []).filter((x) => x.type === "text").map((x) => x.text).join("\n");
        // The turn starts when the prompt is accepted, after any FAKE_PROMPT_DELAY_MS.
        setTimeout(() => {
          turnActive = true;
          res.writeHead(204); res.end();
          setTimeout(() => { if (turnActive) reply(text); }, 20);
        }, Number(process.env.FAKE_PROMPT_DELAY_MS ?? 0));
        return;
      } else if (req.method === "POST" && p.endsWith("/abort")) {
        json(true);
        if (!turnActive) return; // like the real server: aborting an idle session does nothing
        emit("session.error", { sessionID: SESSION, error: { name: "MessageAbortedError", data: { message: "Aborted" } } });
        idle(); idle();
        return;
      } else if (req.method === "POST" && p.startsWith("/permission/") && p.endsWith("/reply")) {
        const id = p.split("/")[2];
        if (process.env.FAKE_REPLY_FAIL === "1") { json({ name: "UnknownError" }, 500); return; }
        const sessionID = pending.get(id);
        if (!pending.delete(id)) { json({ name: "PermissionNotFoundError" }, 404); return; }
        json(true);
        if (b.message) record(`reply message: ${b.message}`);
        emit("permission.replied", { sessionID, requestID: id, reply: b.reply });
        if (sessionID === CHILD) {
          task("completed");
          part({ id: "prt_t", type: "text", text: "The sub-agent is done." });
          emit("session.idle", { sessionID: CHILD });
          idle();
          return;
        }
        if (b.reply === "reject") {
          bash("error", { error: "The user rejected permission to use this specific tool call with the following feedback: " + (b.message ?? "") });
        } else {
          bash("completed", { output: "hello.txt\n", title: "ls" });
          part({ id: "prt_t", type: "text", text: "Done" });
        }
        idle();
        return;
      } else if (req.method === "POST" && p.startsWith("/question/") && p.endsWith("/reject")) {
        const id = p.split("/")[2];
        const sessionID = questions.get(id);
        if (!questions.delete(id)) { json({ name: "QuestionNotFoundError" }, 404); return; }
        json(true);
        emit("question.rejected", { sessionID, requestID: id });
        if (sessionID === CHILD) task("error"); else part({ id: "prt_q", type: "tool", tool: "question", callID: "call_q", state: { status: "error", input: {}, error: "The user dismissed this question" } });
        part({ id: "prt_t", type: "text", text: "Going with C." });
        idle();
        return;
      } else if (req.method === "GET" && p === "/question") {
        json([...questions].map(([id, sessionID]) => ({ id, sessionID, questions: [] })));
      } else if (req.method === "GET" && p === "/permission") {
        json([...pending].map(([id, sessionID]) => ({ id, sessionID, permission: "bash", patterns: ["ls"], metadata: { command: "ls" } })));
      } else if (req.method === "GET" && p === "/mcp") {
        json(Object.fromEntries(["audial-live", "audial"].map((n) => [n, failedServers.has(n)
          ? { status: "failed", error: "MCP error -32001: Request timed out" } : { status: "connected" }])));
      } else if (req.method === "POST" && /^\/mcp\/[^/]+\/connect$/.test(p)) {
        if (process.env.FAKE_MCP_RECONNECT !== "fail") failedServers.delete(decodeURIComponent(p.split("/")[2]));
        json(true);
      } else if (req.method === "GET" && p === "/config") json({ model: "zai/glm-4.6", provider: { zai: { options: { apiKey: "SECRET-KEY-123" } } } });
      else if (req.method === "GET" && p === "/config/providers") {
        json({ providers: [{ id: "zai", name: "Z.AI", key: "SECRET-KEY-123", options: { apiKey: "SECRET-KEY-123" }, models: MODELS }], default: { zai: "glm-5v" } });
      } else if (req.method === "GET" && p === "/provider") json({ all: [{ id: "zai", name: "Z.AI", models: MODELS }], connected: ["zai"], default: {} });
      else if (req.method === "GET" && p === "/global/health") json({ healthy: true });
      else json({ name: "NotFound" }, 404);
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const line = `opencode server listening on http://127.0.0.1:${server.address().port}\n`;
    if (process.env.FAKE_DIE_BEFORE_CONNECT === "1") process.stdout.write(line, () => process.exit(1));
    else process.stdout.write(line);
  });
  process.on("SIGTERM", () => { if (process.env.FAKE_IGNORE_TERM !== "1") process.exit(0); });
  void args;
  await new Promise(() => {});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(process.argv.slice(2));
