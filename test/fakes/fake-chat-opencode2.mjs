// A stand-in for OpenCode 2.7's `opencode serve`: the slice of its /api the chat adapter uses, with events shaped as
// 2.7.0 sends them (payload in `data`, turn end = session.execution.*). Scripted by the user's text: "ask" (a command
// that asks), "two" (two requests at once: OpenCode 2 turns down every open one of a session on a "reject"), "mcp",
// "slow", "crash", "fail", "retry", "task" (a sub-agent whose own session asks), "form", "drop", "dup"; anything else
// gets a short reply.
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

const SESSION = "ses_fake0002";
const CHILD = "ses_child0002";
// Model.Info as GET /api/model lists them (variants: an array of { id }).
const MODELS = [
  { id: "glm-4.6", providerID: "zai", name: "GLM-4.6", capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [], enabled: true },
  { id: "glm-5v", providerID: "zai", name: "GLM-5V", capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, variants: [], enabled: true },
  { id: "glm-5.3", providerID: "zai", name: "GLM-5.3", capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [{ id: "high" }, { id: "low" }, { id: "max" }], enabled: true },
  { id: "glm-off", providerID: "zai", name: "GLM-Off", capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [], enabled: false },
];

export async function run(args) {
  if (process.env.FAKE_CHAT_FAIL === "1") process.exit(2);
  const password = process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD ?? "";
  const log = process.env.FAKE_AGENT_LOG;
  const record = (s) => { if (log) fs.appendFileSync(log + ".stdin", s + "\n"); };
  const clients = new Set();
  const pending = new Map(); // permission id -> { session, then(decision) }
  let seq = 0;
  let turnActive = false;
  let mcpAsked = 0;
  let defaultAsked = 0;
  let pluginAsked = 0;
  const msg = "msg_a0001";

  const emit = (type, data) => {
    const line = `data: ${JSON.stringify({ id: `evt_${++seq}`, created: Date.now(), type, data })}\n\n`;
    for (const c of clients) c.write(line);
  };
  const end = (type = "session.execution.succeeded", extra = {}) => { turnActive = false; emit(type, { sessionID: SESSION, ...extra }); };
  const text = (ordinal, words) => {
    emit("session.text.started", { sessionID: SESSION, assistantMessageID: msg, ordinal });
    for (const w of words) emit("session.text.delta", { sessionID: SESSION, assistantMessageID: msg, ordinal, delta: w });
    emit("session.text.ended", { sessionID: SESSION, assistantMessageID: msg, ordinal, text: words.join("") });
  };
  const tool = (sessionID, id, name, input) => {
    emit("session.tool.input.started", { sessionID, assistantMessageID: msg, id, name });
    emit("session.tool.input.ended", { sessionID, assistantMessageID: msg, id, text: JSON.stringify(input) });
    emit("session.tool.called", { sessionID, assistantMessageID: msg, id, input, executed: false });
  };
  const ok = (sessionID, id, out) => emit("session.tool.success", { sessionID, assistantMessageID: msg, id, content: [{ type: "text", text: out }], metadata: {}, executed: false });
  const rejected = (sessionID, id, message) => emit("session.tool.failed", { sessionID, assistantMessageID: msg, id,
    error: { type: "permission.rejected", message: message || "Permission rejected" }, executed: false });
  const ask = (sessionID, id, action, resources, then, input) => {
    pending.set(id, { session: sessionID, action, resources, then });
    emit("permission.asked", { id, sessionID, action, resources, save: resources.map((r) => (r === "*" ? "*" : `${r.split(" ")[0]} *`)),
      ...(input ? { metadata: { input } } : {}), source: { type: "tool", messageID: msg, id: `call_${id}` } });
  };

  function reply(t) {
    if (process.env.FAKE_NOISE === "1") {
      for (const c of clients) c.write("data: this is not json\n\n: heartbeat\n\n");
      emit("plugin.updated", {});
      emit("session.whatever", { sessionID: SESSION });
    }
    if (t.includes("crash")) process.exit(1);
    emit("session.execution.started", { sessionID: SESSION });
    if (/\b(ask|drop)\b/.test(t)) {
      tool(SESSION, "call_per_1", "shell", { command: "ls" });
      ask(SESSION, "per_1", "shell", ["ls"], (d, message) => {
        if (d === "reject") rejected(SESSION, "call_per_1", message);
        else { ok(SESSION, "call_per_1", "hello.txt\n"); text(1, ["Done"]); }
        end();
      });
      if (t.includes("drop")) setTimeout(() => { for (const c of clients) c.end(); clients.clear(); }, 50);
    } else if (t.includes("two")) {
      tool(SESSION, "call_per_1", "shell", { command: "ls" });
      tool(SESSION, "call_per_2", "audial-live_delete_track", { index: 2 });
      let left = 2;
      const after = (id) => (d, message) => {
        if (d === "reject") rejected(SESSION, `call_${id}`, message); else ok(SESSION, `call_${id}`, "ok");
        if (--left === 0) end();
      };
      ask(SESSION, "per_1", "shell", ["ls"], after("per_1"));
      ask(SESSION, "per_2", "audial-live_delete_track", ["*"], after("per_2"), { index: 2 });
    } else if (t.includes("task")) {
      tool(SESSION, "call_task", "subagent", { description: "look around" });
      emit("session.created", { sessionID: CHILD, parentID: SESSION, projectID: "p", location: { directory: "/x" }, slug: "child", version: "2.7.0" });
      ask(CHILD, "per_3", "shell", ["pwd"], () => { ok(SESSION, "call_task", "The sub-agent is done."); emit("session.execution.succeeded", { sessionID: CHILD }); end(); });
    } else if (t.includes("form")) {
      emit("form.created", { form: { id: "frm_1", sessionID: SESSION, title: "Which key?", metadata: {}, fields: [] } });
    } else if (t.includes("slow")) {
      tool(SESSION, "call_slow", "shell", { command: "sleep 100" });
    } else if (t.includes("fail")) {
      end("session.execution.failed", { error: { type: "provider.auth", message: "The provider refused the key." } });
    } else if (t.includes("retry")) {
      for (const attempt of [1, 2]) emit("session.retry.scheduled", { sessionID: SESSION, assistantMessageID: msg, attempt, at: Date.now(), error: { type: "provider.transport", message: "ECONNREFUSED" } });
    } else if (t.includes("job")) {
      // One of Audial's jobs, which asks.
      tool(SESSION, "call_job", "audial_stem_split", { file: "a.wav" });
      ask(SESSION, `per_job${seq}`, "audial_stem_split", ["*"], (d, message) => {
        if (d === "reject") rejected(SESSION, "call_job", message); else ok(SESSION, "call_job", "ok");
        end();
      }, { file: "a.wav" });
    } else if (t.includes("mcp")) {
      tool(SESSION, "call_mcp", "audial-live_transport", { tempo: 121 });
      ok(SESSION, "call_mcp", "{\n  \"tempo\": 121.0\n}");
      text(1, ["Tempo set to 121 BPM."]);
      end();
    } else {
      emit("session.reasoning.started", { sessionID: SESSION, assistantMessageID: msg, ordinal: 0 });
      emit("session.reasoning.delta", { sessionID: SESSION, assistantMessageID: msg, ordinal: 0, delta: "Think" });
      emit("session.reasoning.delta", { sessionID: SESSION, assistantMessageID: msg, ordinal: 0, delta: "ing" });
      emit("session.reasoning.ended", { sessionID: SESSION, assistantMessageID: msg, ordinal: 0, text: "Thinking" });
      text(1, ["Hi from ", "fake opencode 2"]);
      end();
      if (t.includes("dup")) end();
    }
  }

  // FAKE_MCP_FAILED: tool servers (comma-separated) that didn't start.
  const failedServers = new Set((process.env.FAKE_MCP_FAILED ?? "").split(",").filter(Boolean));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const auth = req.headers.authorization === "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
    record(`${auth ? "" : "401 "}${req.method} ${req.url}`);
    if (!auth) { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" })); return; }
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const json = (v, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
      const none = () => { res.writeHead(204); res.end(); };
      let b = {};
      try { b = body ? JSON.parse(body) : {}; } catch { /* ignore */ }
      const p = url.pathname;
      const located = url.searchParams.get("location[directory]");
      let m;
      if (req.method === "GET" && p === "/api/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        clients.add(res);
        res.on("close", () => clients.delete(res));
        res.write(`data: ${JSON.stringify({ type: "server.connected", data: { stream: "s1" } })}\n\n`);
      } else if (req.method === "POST" && p === "/api/session") {
        if (b.title !== undefined && process.env.FAKE_NO_TITLE === "1") { json({ _tag: "InvalidRequestError", message: "title" }, 400); return; }
        if (log) fs.appendFileSync(log + ".sessions", body + "\n");
        json({ data: { id: SESSION, title: b.title, location: b.location } });
      } else if ((m = /^\/api\/session\/([^/]+)$/.exec(p))) {
        const id = decodeURIComponent(m[1]);
        if (req.method === "PATCH") { record(`title: ${b.title}`); none(); return; }
        if (id === "ses_badbadbad") json({ _tag: "SessionNotFoundError", message: "no" }, 404);
        else if (id === "ses_glm53") json({ data: { id, model: { id: "glm-5.3", providerID: "zai", variant: "low" } } });
        else json({ data: { id } });
      } else if ((m = /^\/api\/session\/([^/]+)\/prompt$/.exec(p)) && req.method === "POST") {
        if (log) fs.appendFileSync(log + ".prompts", body + "\n");
        setTimeout(() => {
          turnActive = true;
          json({ data: { id: `msg_u${++seq}`, type: "user", payload: { text: b.text }, delivery: b.delivery ?? "steer" } });
          setTimeout(() => { if (turnActive) reply(String(b.text ?? "")); }, 20);
        }, Number(process.env.FAKE_PROMPT_DELAY_MS ?? 0));
      } else if ((m = /^\/api\/session\/([^/]+)\/interrupt$/.exec(p)) && req.method === "POST") {
        json({ interrupted: turnActive });
        if (!turnActive) return;
        for (const [id, x] of pending) if (x.session === SESSION) pending.delete(id);
        emit("session.step.failed", { sessionID: SESSION, assistantMessageID: msg, error: { type: "aborted", message: "Step interrupted" } });
        end("session.execution.interrupted", { reason: "user" });
      } else if ((m = /^\/api\/session\/([^/]+)\/model$/.exec(p)) && req.method === "POST") {
        if (log) fs.appendFileSync(log + ".models", body + "\n");
        none();
      } else if ((m = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(p)) && req.method === "POST") {
        const sid = decodeURIComponent(m[1]);
        const id = decodeURIComponent(m[2]);
        if (process.env.FAKE_REPLY_FAIL === "1") { json({ _tag: "UnknownError" }, 500); return; }
        const x = pending.get(id);
        if (!x || x.session !== sid) { json({ _tag: "PermissionNotFoundError", message: "no" }, 404); return; }
        record(`reply ${id} ${b.decision}${b.message ? ` message: ${b.message}` : ""}`);
        none();
        // A "reject" turns down every open request of that session (OpenCode 2.7.0).
        const answered = b.decision === "reject" ? [...pending].filter(([, y]) => y.session === sid) : [[id, x]];
        for (const [pid] of answered) pending.delete(pid);
        for (const [pid] of answered) emit("permission.replied", { sessionID: sid, requestID: pid, reply: b.decision });
        for (const [, y] of answered) y.then(b.decision, b.message);
      } else if ((m = /^\/api\/session\/([^/]+)\/permission$/.exec(p)) && req.method === "GET") {
        const sid = decodeURIComponent(m[1]);
        json({ data: [...pending].filter(([, x]) => x.session === sid).map(([id, x]) => ({ id, sessionID: x.session, action: x.action, resources: x.resources })) });
      } else if ((m = /^\/api\/session\/([^/]+)\/form\/([^/]+)$/.exec(p)) && req.method === "DELETE") {
        none();
        text(1, ["Going with C."]);
        end();
      } else if (req.method === "GET" && p === "/api/model") {
        json({ data: MODELS.map((x) => ({ ...x, key: "SECRET-KEY-123" })) });
      } else if (req.method === "GET" && p === "/api/plugin") {
        // Like the real one: none until the folder has started; then Assist's plugin, as FAKE_PLUGIN says.
        const how = process.env.FAKE_PLUGIN || "active";
        const dir = process.env.OPENCODE_CONFIG_DIR || "/nowhere";
        const ours = (status, file = `${dir}/plugins/audial.js`) => ({ id: "audial.assist", source: { type: "local", path: file }, features: { server: true },
          state: status === "failed" ? { status, error: "Error: api changed" } : { status } });
        const builtin = { id: "opencode.agent", source: { type: "builtin" }, features: { server: true }, state: { status: "active" } };
        const asked = ++pluginAsked;
        let list;
        if (asked === 1) list = [];
        else if (how === "missing") list = [builtin];
        else if (how === "elsewhere") list = [builtin, ours("active", "/elsewhere/plugins/audial.js")];
        else if (how === "twice") list = [builtin, ours("active"), ours("active")];
        else if (how === "pending") list = [builtin, ours("pending")];
        else if (how === "pending-then-active") list = [builtin, ours(asked < 5 ? "pending" : "active")];
        else list = [builtin, ours(how)];
        json({ location: { directory: process.cwd() }, data: list });
      } else if (req.method === "GET" && p === "/api/model/default") {
        // Like the real one, none until the folder has started.
        json({ data: ++defaultAsked > 1 ? MODELS[0] : null });
      } else if (req.method === "GET" && p === "/api/provider") {
        json({ data: [{ id: "zai", name: "Z.AI", activation: { type: "credential" }, options: { apiKey: "SECRET-KEY-123" } }] });
      } else if (req.method === "GET" && p === "/api/mcp") {
        // As OpenCode 2 starts a folder lazily: nothing listed at first, then each server pending, then its state.
        mcpAsked++;
        const status = (n) => (mcpAsked < 3 ? { status: "pending" } : failedServers.has(n) ? { status: "failed", error: "MCP error -32001: Request timed out" } : { status: "connected" });
        json({ location: { directory: located }, data: mcpAsked === 1 ? [] : ["audial-live", "audial"].map((n) => ({ name: n, status: status(n) })) });
      } else if ((m = /^\/api\/experimental\/mcp\/([^/]+)\/connect$/.exec(p)) && req.method === "POST") {
        if (process.env.FAKE_MCP_RECONNECT === "noroute") { res.writeHead(404, { "content-type": "text/html" }); res.end("<html></html>"); return; }
        if (process.env.FAKE_MCP_RECONNECT !== "fail") failedServers.delete(decodeURIComponent(m[1]));
        none();
        emit("mcp.status.changed", { server: decodeURIComponent(m[1]) });
      } else if (req.method === "GET" && p === "/api/info") json({ version: "2.7.0" });
      else json({ _tag: "NotFoundError", message: "no route" }, 404);
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const line = `server listening on http://127.0.0.1:${server.address().port}\n`;
    if (process.env.FAKE_DIE_BEFORE_CONNECT === "1") process.stdout.write(line, () => process.exit(1));
    else process.stdout.write(line);
  });
  process.on("SIGTERM", () => { if (process.env.FAKE_IGNORE_TERM !== "1") process.exit(0); });
  void args;
  await new Promise(() => {});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(process.argv.slice(2));
