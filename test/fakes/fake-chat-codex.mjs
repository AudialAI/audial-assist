// A stand-in for `codex app-server`: JSON-RPC lines over stdio, scripted by the text of the user's message.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function run(_args) {
  if (process.env.FAKE_CHAT_FAIL === "1") process.exit(2);
  const log = process.env.FAKE_AGENT_LOG;
  const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const note = (method, params) => send({ method, params });
  // FAKE_MCP_FAILED: tool servers (comma-separated) that don't start, reported the way Codex 0.171 reports them.
  const failedServers = new Set((process.env.FAKE_MCP_FAILED ?? "").split(",").filter(Boolean));
  const toolStartup = () => {
    for (const name of ["audial-live", "audial"]) {
      note("mcpServer/startupStatus/updated", { threadId, name, status: "starting", error: null });
      const bad = failedServers.has(name);
      note("mcpServer/startupStatus/updated", { threadId, name, status: bad ? "failed" : "ready",
        error: bad ? `MCP client for \`${name}\` timed out after 60 seconds` : null });
    }
  };
  let initialized = false;
  // The user's model_reasoning_effort (FAKE_CONFIG_EFFORT="" for none).
  const configEffort = process.env.FAKE_CONFIG_EFFORT === undefined ? "xhigh" : process.env.FAKE_CONFIG_EFFORT || null;
  let threadId = "thread-1";
  let cwd = process.cwd(); // the thread's folder (thread/start's cwd)
  let turnCount = 0;
  let serverId = 0;
  const waiting = new Map(); // server request id -> callback(result | error)
  let slowTurn = null;
  /** The turn in progress (turn/steer needs it), or null. */
  let activeTurn = null;

  const ask = (method, params, then) => {
    const id = serverId++;
    waiting.set(id, then);
    send({ method, id, params });
  };
  const msg = (id, text) => {
    note("item/started", { item: { type: "agentMessage", id, text: "", phase: "final_answer" }, threadId, turnId: `turn-${turnCount}` });
    note("item/agentMessage/delta", { threadId, itemId: id, delta: text.slice(0, 3) });
    note("item/agentMessage/delta", { threadId, itemId: id, delta: text.slice(3) });
    note("item/completed", { item: { type: "agentMessage", id, text, phase: "final_answer" }, threadId, turnId: `turn-${turnCount}` });
  };
  const finish = (status = "completed") => {
    activeTurn = null;
    note("turn/completed", { threadId, turn: { id: `turn-${turnCount}`, status, error: null, items: [] } });
  };
  const cmdItem = (status, extra = {}) => ({
    type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc ls", cwd: "/tmp", status,
    commandActions: [{ type: "listFiles", command: "ls", path: null }], aggregatedOutput: null, exitCode: null, ...extra,
  });

  function script(text) {
    const turnId = `turn-${turnCount}`;
    if (/crash/.test(text)) { msg("msg-c", "Starting"); setTimeout(() => process.exit(1), 30); return; }
    if (/weird/.test(text)) {
      ask("item/tool/requestUserInput", { threadId, turnId, itemId: "q-1", questions: [] }, () => { msg("msg-w", "Moved on."); finish(); });
      return;
    }
    if (/slow/.test(text)) {
      if (slowTurn) note("item/started", { item: cmdItem("inProgress"), threadId, turnId });
      return;
    }
    if (/download/.test(text)) {
      // A sandbox escape: one script that Codex splits into one action per sub-command (dropping the cd).
      const command = "/bin/zsh -lc 'cd /tmp && curl -sL https://example.test/a.zip -o a.zip && unzip -o a.zip && echo '\\''done'\\'' && rm a.zip'";
      const commandActions = [
        { type: "unknown", command: "curl -sL https://example.test/a.zip -o a.zip" },
        { type: "unknown", command: "unzip -o a.zip" }, { type: "unknown", command: "echo done" }, { type: "unknown", command: "rm a.zip" }];
      const item = (status, extra = {}) => ({ type: "commandExecution", id: "exec-2", command, cwd: "/tmp", status, commandActions,
        aggregatedOutput: null, exitCode: null, ...extra });
      note("item/started", { item: item("inProgress"), threadId, turnId });
      ask("item/commandExecution/requestApproval", {
        kind: "command", threadId, turnId, itemId: "exec-2", command, cwd: "/tmp", commandActions,
        reason: "Needs network access to download the file.",
        // As Codex 0.178 asks: it offers to save the command as an allow rule (which would run it unasked from then on).
        proposedExecpolicyAmendment: ["/bin/zsh", "-lc", command.slice(12, -1)],
        availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["/bin/zsh", "-lc"] } }, "cancel"],
      }, (r) => {
        const d = r && r.decision;
        if (d === "accept" || d === "acceptForSession") {
          note("item/completed", { item: item("completed", { aggregatedOutput: "done", exitCode: 0 }), threadId, turnId });
          msg("msg-d", "Downloaded.");
          finish();
          return;
        }
        // Declined: the turn goes on a moment, as Codex's does, so a message handed over now is still read in it.
        note("item/completed", { item: item("declined"), threadId, turnId });
        setTimeout(() => { msg("msg-d", "Not downloaded."); finish(); }, 40);
      });
      return;
    }
    if (/sandboxed/.test(text)) {
      // An ordinary command: Codex runs it in its sandbox, in the thread's folder, without asking.
      const item = (status, extra = {}) => ({ type: "commandExecution", id: "exec-3", command: "/bin/zsh -lc 'echo hi > out.txt'", cwd,
        status, commandActions: [{ type: "unknown", command: "echo hi > out.txt" }], aggregatedOutput: null, exitCode: null, ...extra });
      note("item/started", { item: item("inProgress"), threadId, turnId });
      fs.writeFileSync(path.join(cwd, "out.txt"), "hi\n");
      note("item/completed", { item: item("completed", { aggregatedOutput: "", exitCode: 0 }), threadId, turnId });
      msg("msg-x", "Wrote it.");
      finish();
      return;
    }
    const patch = /patch-(in|out|move|unknown)/.exec(text);
    if (patch) {
      // A file change Codex asks about, as Codex 0.178 does: the item (with its changes) first, then the request, which
      // names the item but not the paths. in: a file in the thread's folder; out: one beside it; move: a file in it
      // renamed to beside it; unknown: a request for an item never announced.
      const inside = path.join(cwd, "notes.txt");
      const beside = path.join(path.dirname(cwd), "elsewhere", "song.txt");
      const changes = { in: [{ path: inside, kind: { type: "add" }, diff: "+hi" }],
        out: [{ path: beside, kind: { type: "add" }, diff: "+hi" }],
        move: [{ path: inside, kind: { type: "update", move_path: beside }, diff: "" }] }[patch[1]];
      const itemId = changes ? "patch-1" : "patch-ghost";
      const item = (status) => ({ type: "fileChange", id: itemId, changes, status });
      if (changes) note("item/started", { item: item("inProgress"), threadId, turnId });
      slowTurn = true; // an interrupt while the approval is open ends the turn
      ask("item/fileChange/requestApproval", { threadId, turnId, itemId, reason: null, grantRoot: null }, (r) => {
        slowTurn = null;
        const d = r && r.decision;
        if (d === "accept" || d === "acceptForSession") {
          note("item/completed", { item: item("completed"), threadId, turnId });
          msg("msg-p", "Changed it.");
          finish();
          return;
        }
        if (changes) note("item/completed", { item: item("declined"), threadId, turnId });
        setTimeout(() => { msg("msg-p", "Left it."); finish(); }, 40);
      });
      return;
    }
    if (/subagent/.test(text)) {
      // A sub-agent's own thread finishes first: its notifications name its thread, not ours.
      const sub = "thread-sub";
      note("turn/started", { threadId: sub, turn: { id: "turn-sub", status: "inProgress" } });
      note("item/agentMessage/delta", { threadId: sub, itemId: "msg-sub", delta: "sub-agent says hi" });
      note("error", { threadId: sub, turnId: "turn-sub", willRetry: false, error: { message: "sub-agent failed" } });
      note("turn/completed", { threadId: sub, turn: { id: "turn-sub", status: "failed", error: { message: "sub-agent failed" }, items: [] } });
      setTimeout(() => { msg("msg-s", "All done."); finish(); }, 30);
      return;
    }
    if (/mcp/.test(text)) {
      const item = { type: "mcpToolCall", id: "mcp-1", server: "audial-live", tool: "delete_tracks", status: "inProgress", arguments: { n: 2 } };
      note("item/started", { item, threadId, turnId });
      ask("mcpServer/elicitation/request", {
        threadId, turnId, serverName: "audial-live", mode: "form", message: "Allow?", requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "delete_tracks", tool_params_display: [{ name: "n", value: "2", display_name: "n" }] },
      }, (r) => {
        if (r && r.action === "accept") {
          note("item/completed", { item: { ...item, status: "completed", result: { content: [{ type: "text", text: "deleted 2" }] }, error: null }, threadId, turnId });
          msg("msg-m", "Deleted.");
        } else {
          note("item/completed", { item: { ...item, status: "failed", result: null, error: { message: "user declined" } }, threadId, turnId });
          msg("msg-m", "Not deleted.");
        }
        finish();
      });
      return;
    }
    if (/\bask\b/.test(text)) {
      slowTurn = true; // an interrupt while the approval is open ends the turn
      note("item/started", { item: cmdItem("inProgress"), threadId, turnId });
      ask("item/commandExecution/requestApproval", {
        threadId, turnId, itemId: "exec-1", command: "/bin/zsh -lc ls", cwd: "/tmp",
        commandActions: [{ type: "listFiles", command: "ls", path: null }],
      }, (r) => {
        slowTurn = null;
        const d = r && r.decision;
        if (d === "accept" || d === "acceptForSession") {
          note("item/completed", { item: cmdItem("completed", { aggregatedOutput: "file.txt", exitCode: 0 }), threadId, turnId });
          msg("msg-a", "Ran it.");
        } else {
          note("item/completed", { item: cmdItem("declined"), threadId, turnId });
          msg("msg-a", "Skipped.");
        }
        finish();
      });
      return;
    }
    msg("msg-1", "Hi from fake codex");
    finish();
  }

  function handle(line) {
    if (log) fs.appendFileSync(log + ".stdin", line + "\n");
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method === undefined && m.id !== undefined) {
      const cb = waiting.get(m.id);
      if (cb) { waiting.delete(m.id); cb(m.error ?? m.result); }
      return;
    }
    if (m.id === undefined) return; // notifications (initialized)
    const reply = (result) => send({ id: m.id, result });
    const fail = (code, message) => send({ id: m.id, error: { code, message } });
    if (m.method === "initialize") {
      if (process.env.FAKE_NOISE === "1") {
        process.stdout.write("garbage that is not json\n");
        note("some/unknownNotification", { x: 1 });
      }
      initialized = true;
      return reply({ userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" });
    }
    if (!initialized) return fail(-32600, "Not initialized");
    const p = m.params ?? {};
    switch (m.method) {
      // Like Codex 0.171: a thread reports its effort (the user's config for a new one, its own kept one on resume).
      case "thread/start":
        if (typeof p.cwd === "string") cwd = p.cwd;
        reply({ thread: { id: threadId }, model: "fake-model", reasoningEffort: configEffort });
        return toolStartup();
      case "thread/resume":
        if (String(p.threadId).endsWith("0bad")) return fail(-32600, "no rollout found for thread id " + p.threadId);
        threadId = p.threadId;
        reply({ thread: { id: threadId }, model: "fake-model", reasoningEffort: process.env.FAKE_THREAD_EFFORT || configEffort });
        return toolStartup();
      case "config/read": return reply({ config: { model: "fake-model", model_reasoning_effort: configEffort }, origins: {}, layers: null });
      case "model/list":
        return reply({ data: [
          { id: "fake-model", displayName: "Fake Model", hidden: false, isDefault: true, defaultReasoningEffort: "medium" },
          { id: "fake-big", displayName: "Fake Big", hidden: false, isDefault: false, defaultReasoningEffort: "high" },
          { id: "fake-secret", displayName: "Secret", hidden: true, isDefault: false },
        ] });
      case "turn/start": {
        turnCount++;
        const text = (p.input ?? []).filter((i) => i.type === "text").map((i) => i.text).join(" ");
        if (/slow/.test(text)) slowTurn = true; // stays open until turn/interrupt
        activeTurn = `turn-${turnCount}`;
        reply({ turn: { id: `turn-${turnCount}`, status: "inProgress", items: [] } });
        note("turn/started", { threadId, turn: { id: `turn-${turnCount}`, status: "inProgress" } });
        setTimeout(() => script(text), 5);
        return;
      }
      // Like Codex 0.177: the message joins the running turn and shows as a userMessage item (with our id) when read.
      // FAKE_STEER=refuse: refused; FAKE_STEER=unread: accepted, never read.
      case "turn/steer": {
        if (process.env.FAKE_STEER === "refuse" || !activeTurn || p.expectedTurnId !== activeTurn) return fail(-32600, "no matching active turn");
        const turnId = activeTurn;
        reply({ turnId });
        if (process.env.FAKE_STEER === "unread") return;
        const item = { type: "userMessage", id: `user-${p.clientUserMessageId}`, clientId: p.clientUserMessageId, content: p.input };
        setTimeout(() => { note("item/started", { item, threadId, turnId }); note("item/completed", { item, threadId, turnId }); }, 5);
        return;
      }
      case "turn/interrupt":
        reply({});
        if (slowTurn) { slowTurn = null; finish("interrupted"); }
        return;
      default: return fail(-32601, "unknown method " + m.method);
    }
  }

  let tail = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => {
    tail += c;
    let i;
    while ((i = tail.indexOf("\n")) >= 0) { const l = tail.slice(0, i); tail = tail.slice(i + 1); if (l.trim()) handle(l); }
  });
  process.stdin.on("end", () => process.exit(0));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) run(process.argv.slice(2));
