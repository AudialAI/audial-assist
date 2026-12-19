// A stand-in for `claude -p --input-format stream-json --output-format stream-json`: speaks its protocol on
// pipes. The user's text picks the script: ask, mcp, agent, slow, crash, md (a
// markdown reply), else a short reply. Like Claude Code 2.1.339, a message that comes while a reply runs waits: it is
// read after the reply's next tool result (or starts the next reply), echoed with isReplay under
// --replay-user-messages, and cancel_async_message takes it back until then.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

export async function run(args) {
  const log = process.env.FAKE_AGENT_LOG;
  const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  const sessionId = flag("--session-id") ?? flag("--resume") ?? "00000000-0000-4000-8000-000000000001";
  if (log) fs.writeFileSync(log + ".pid", String(process.pid));
  if (flag("--resume")?.endsWith("0bad")) {
    // What Claude Code 2.1.332 does for a chat it doesn't have: stderr, a result line, exit 1.
    const why = `No conversation found with session ID: ${sessionId}`;
    process.stderr.write(why + "\n");
    send({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 0, num_turns: 0, stop_reason: null,
      session_id: sessionId, errors: [why] });
    process.exit(1);
  }
  if (process.env.FAKE_CHAT_FAIL === "1") { process.stderr.write("fake failure\n"); process.exit(2); }
  // FAKE_CHAT_FAIL_AFTER_MS: never gets ready, and gives up after this long (a start that fails slowly).
  const failAfter = Number(process.env.FAKE_CHAT_FAIL_AFTER_MS || 0);
  if (failAfter > 0) setTimeout(() => { process.stderr.write("fake failure\n"); process.exit(2); }, failAfter);
  // FAKE_STUBBORN: ignores SIGTERM, interrupts and the end of stdin (only SIGKILL stops it).
  const stubborn = process.env.FAKE_STUBBORN === "1";
  if (stubborn) process.on("SIGTERM", () => {});
  setInterval(() => {}, 1 << 30); // like the real CLI, it stays up until it decides to exit
  let busy = 0, ending = false;
  const replay = args.includes("--replay-user-messages");
  /** Messages that came while a reply ran ({ uuid, message, text, images }), and what the reply has read of them. */
  const queue = [];
  const heard = [];

  // FAKE_MCP_FAILED: tool servers (comma-separated) that didn't start, as when uv can't reach the network.
  const failedServers = new Set((process.env.FAKE_MCP_FAILED ?? "").split(",").filter(Boolean));
  // FAKE_MCP_PENDING_MS: like the real CLI, which answers initialize at once while its servers still connect (a
  // stalled one stays "pending" until its 30 s timeout).
  const startedAt = Date.now();
  const pendingMs = Number(process.env.FAKE_MCP_PENDING_MS || 0);
  const mcpServers = () => ["audial-live", "audial"].map((name) => (Date.now() - startedAt < pendingMs
    ? { name, status: "pending" }
    : failedServers.has(name)
      ? { name, status: "failed", error: `MCP server "${name}" connection timed out after 30000ms` }
      : { name, status: "connected", serverInfo: { name, version: "1.0.0" } }));

  const waiters = new Map();
  let msgN = 0, toolN = 0, onInterrupt = null;
  const wait = (id) => new Promise((resolve) => waiters.set(id, resolve));
  let parent = null;
  const ids = () => ({ session_id: sessionId, parent_tool_use_id: parent });

  if (process.env.FAKE_NOISE === "1") {
    process.stdout.write("this is not json\n");
    process.stdout.write("{broken\n");
    send({ type: "mystery", session_id: sessionId });
    send({ type: "stream_event", event: { type: "never_heard_of_it" }, ...ids() });
  }
  send({ type: "system", subtype: "session_title_changed", title: "Fake", session_id: sessionId });

  const startMsg = (id) => send({ type: "stream_event", event: { type: "message_start", message: { id, model: "claude-opus-5-5" } }, ...ids() });
  async function say(deltas) {
    const id = `msg_${++msgN}`;
    startMsg(id);
    send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, ...ids() });
    for (const d of deltas) {
      send({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: d } }, ...ids() });
      await new Promise((r) => setTimeout(r, 5));
    }
    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 }, ...ids() });
    send({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text: deltas.join("") }] }, ...ids() });
  }
  async function think(deltas) {
    const id = `msg_${++msgN}`;
    startMsg(id);
    send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }, ...ids() });
    for (const d of deltas) {
      send({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: d } }, ...ids() });
      await new Promise((r) => setTimeout(r, 5));
    }
    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 }, ...ids() });
    send({ type: "assistant", message: { id, role: "assistant", content: [{ type: "thinking", thinking: deltas.join(""), signature: "x" }] }, ...ids() });
  }
  function toolUse(name, input) {
    const id = `msg_${++msgN}`;
    const toolId = `toolu_${++toolN}`;
    startMsg(id);
    send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolId, name, input: {} } }, ...ids() });
    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 }, ...ids() });
    send({ type: "assistant", message: { id, role: "assistant", content: [{ type: "tool_use", id: toolId, name, input }] }, ...ids() });
    return toolId;
  }
  const echo = (q) => { if (replay) send({ type: "user", message: q.message, session_id: sessionId, parent_tool_use_id: null, uuid: q.uuid, isReplay: true }); };
  const toolResult = (toolId, content, isError = false) => {
    send({ type: "user", message: { role: "user", content: [{ tool_use_id: toolId, type: "tool_result", content, is_error: isError }] }, ...ids() });
    if (parent) return; // a sub-agent's steps don't read the queue
    for (const q of queue.splice(0)) { echo(q); heard.push(q.text); }
  };
  const result = (subtype, extra = {}) => send({
    type: "result", subtype, is_error: subtype !== "success", result: "", terminal_reason: "completed", ...extra, session_id: sessionId,
  });
  // Real Bash requests carry suggestions; MCP tools listed under "ask" get none.
  const suggestions = (input) => [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: input.command }], behavior: "allow", destination: "localSettings" },
    { type: "addDirectories", directories: ["/ws"], destination: "session" },
    { type: "setMode", mode: "acceptEdits", destination: "session" }];
  async function permission(name, input, toolId) {
    const requestId = `perm-${toolId}`;
    const extra = name === "Bash" ? { permission_suggestions: suggestions(input) } : {};
    send({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: name, display_name: name, input, tool_use_id: toolId, ...extra } });
    const r = await wait(requestId);
    return r.behavior === "allow";
  }

  async function turn(text, images) {
    if (images > 0) { await say([`Got ${images} image(s).`]); return result("success"); }
    if (text === "ask") {
      const input = { command: "ls" };
      const toolId = toolUse("Bash", input);
      if (await permission("Bash", input, toolId)) { toolResult(toolId, "file.txt"); await say(["Ran it."]); }
      else { toolResult(toolId, "The user clicked Deny.", true); await say(["Skipped."]); }
      return result("success");
    }
    if (text === "mcp") {
      const name = "mcp__audial-live__delete_tracks";
      const toolId = toolUse(name, { tracks: [1] });
      if (await permission(name, { tracks: [1] }, toolId)) { toolResult(toolId, "deleted"); await say(["Done."]); }
      return result("success");
    }
    // "stems": one of Audial's jobs, asked for like any tool the app routes to itself; a refusal's reason is the tool's output.
    if (text === "stems") {
      const name = "mcp__audial__stem_split";
      const input = { file_path: "/Users/maya/Music/Song.wav" };
      const toolId = toolUse(name, input);
      const requestId = `perm-${toolId}`;
      send({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: name, display_name: name, input, tool_use_id: toolId } });
      const r = await wait(requestId);
      if (r.behavior === "allow") { toolResult(toolId, "Saved 4 stems"); await say(["Split it with Audial."]); }
      else { toolResult(toolId, String(r.message ?? ""), true); await say(["Live can't split stems on its own, so I left the song as it is."]); }
      return result("success");
    }
    if (text === "agent") {
      const taskId = toolUse("Task", { description: "look around" });
      parent = taskId;
      await say(["Sub-agent talking"]);
      const inner = toolUse("Bash", { command: "pwd" });
      toolResult(inner, "/ws");
      parent = null;
      toolResult(taskId, "found it");
      await say(["Agent done."]);
      return result("success");
    }
    if (text === "slow") {
      await say(["Working"]);
      toolUse("Bash", { command: "sleep" });
      await new Promise((r) => { onInterrupt = r; });
      send({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
      return result("error_during_execution", { terminal_reason: "aborted_streaming" });
    }
    // "steps", "steps 40", "steps slow": commands in a row, with a thought after the first. Slow: each runs 0.8 s.
    const steps = /^steps(?: (\d+))?( slow)?$/.exec(text);
    if (steps) {
      const n = Number(steps[1] ?? 3);
      const words = ["one", "two", "three"];
      for (let i = 1; i <= n; i++) {
        if (i === 2) await think(["Checking the next one."]);
        const id = toolUse("Bash", { command: `echo ${words[i - 1] ?? i}` });
        if (steps[2]) await new Promise((r) => setTimeout(r, 800));
        toolResult(id, String(i));
      }
      await say(["All done.", ...heard.splice(0).map((h) => ` Noted: ${h}.`)]);
      return result("success");
    }
    // "files <path>": a reply naming that file (in code marks) and one that doesn't exist.
    const named = /^files (.+)$/s.exec(text);
    if (named) {
      await say([`Made it. Drag this onto Serum: \`${named[1]}\`. `, "The old one was /Users/nobody/missing.wav."]);
      return result("success");
    }
    // "split …": one of Audial's tools runs; "align …": Align MIDI to audio answers with its result (names and all).
    if (/^split /.test(text)) {
      const toolId = toolUse("mcp__audial__stem_split", { file: "/Users/maya/Music/Vocals take 3.wav" });
      toolResult(toolId, "Saved 4 stems to /Users/maya/Music/Audial/Vocals take 3");
      await say(["Split ", "Vocals take 3."]);
      return result("success");
    }
    // "longjob": one of Audial's jobs that runs a while before it answers (the tool row counts the time).
    if (text === "longjob") {
      const toolId = toolUse("mcp__audial__generate_samples", { file_path: "/Users/maya/Music/Peach.wav" });
      await new Promise((r) => setTimeout(r, 4500));
      toolResult(toolId, "Saved 15 samples");
      await say(["Made the pack."]);
      return result("success");
    }
    if (/^align /.test(text)) {
      const toolId = toolUse("mcp__audial-live__align_midi_to_audio", { midi_clip: { track: "#12", beat: 0 }, audio_track: "#13" });
      toolResult(toolId, JSON.stringify({ changed: true, parts: [{ clip: "Vocals take 3", audio: "13: Vocals take 3.wav", method: "onset", basis: "identity" }] }, null, 2));
      await say(["Aligned."]);
      return result("success");
    }
    if (text === "crash") { await say(["Hm"]); process.exit(1); }
    if (text === "md") {
      await say(["**Tempo** set. See [the docs](https://audialmusic.ai/docs).\n\n", "- one\n- two\n\n", "Raw <b>html</b> stays text."]);
      return result("success");
    }
    await say(["Hi from ", "fake claude"]);
    return result("success");
  }

  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      if (log) fs.appendFileSync(log + ".stdin", line + "\n");
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.type === "control_response") { waiters.get(m.response.request_id)?.(m.response.response); waiters.delete(m.response.request_id); continue; }
      if (m.type === "control_request") {
        const reply = (response) => send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
        const sub = m.request.subtype;
        if (sub === "initialize") {
          // FAKE_INIT_DELAY_MS: a slow start (the real CLI answers only once its tool servers connected or timed out).
          const ready = () => reply({ commands: [], models: [
            { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
            { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet" }] });
          const delay = Number(process.env.FAKE_INIT_DELAY_MS || 0);
          if (failAfter > 0) { /* never ready */ } else if (delay > 0) setTimeout(ready, delay); else ready();
        }
        else if (sub === "mcp_status") reply({ mcpServers: mcpServers() });
        else if (sub === "mcp_reconnect") {
          // FAKE_MCP_RECONNECT=fail: the server still can't start.
          if (process.env.FAKE_MCP_RECONNECT === "fail") {
            send({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: `Failed to reconnect to ${m.request.serverName}` } });
          } else { failedServers.delete(m.request.serverName); reply({}); }
        }
        else if (sub === "set_model") reply({ model: m.request.model === "sonnet" ? "claude-sonnet-5-5" : "claude-opus-5-5" });
        else if (sub === "apply_flag_settings") reply(undefined); // like 2.1.332: success with no payload
        else if (sub === "interrupt") { reply({ still_queued: queue.map((q) => q.uuid) }); if (!stubborn) { onInterrupt?.(); onInterrupt = null; } }
        else if (sub === "cancel_async_message") {
          const i = queue.findIndex((q) => q.uuid === m.request.message_uuid);
          // FAKE_SLOW_CANCEL: the text of a message this fake is slow (1.5 s) to give back, as on a busy machine.
          const slow = i >= 0 && process.env.FAKE_SLOW_CANCEL && queue[i].text === process.env.FAKE_SLOW_CANCEL;
          if (i >= 0) queue.splice(i, 1);
          const answer = () => reply({ cancelled: i >= 0, message_uuid: m.request.message_uuid });
          if (slow) setTimeout(answer, 1500); else answer();
        }
        else send({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: `Unsupported control request subtype: ${sub}` } });
        continue;
      }
      if (m.type === "user") {
        const c = m.message.content;
        const blocks = Array.isArray(c) ? c : [{ type: "text", text: c }];
        const q = { uuid: m.uuid ?? null, message: m.message, text: blocks.filter((b) => b.type === "text").map((b) => b.text).join("").trim(),
          images: blocks.filter((b) => b.type === "image").length };
        if (busy) queue.push(q); else startTurn(q);
      }
    }
  });
  function startTurn(q) {
    echo(q);
    send({ type: "system", subtype: "init", model: "claude-opus-5-5", session_id: sessionId, mcp_servers: mcpServers().map(({ name, status }) => ({ name, status })) });
    busy++;
    void turn(q.text, q.images).finally(() => {
      busy--;
      if (queue.length) startTurn(queue.shift()); // what came after the last step runs next
      else if (ending && !stubborn) process.exit(0);
    });
  }
  // Like the real CLI: stdin closing ends the process after the turn in progress.
  process.stdin.on("end", () => { ending = true; if (busy === 0 && !stubborn) process.exit(0); });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(process.argv.slice(2));
