// The app's local endpoint: audial-live posts its action log here, and the agents' hooks (Claude Code hooks, Codex
// notify, the OpenCode plugin) post their turn events. macOS: a Unix socket, mode 0600. Windows: a named pipe (its name
// random for each run, paths.ts); Windows' default pipe security lets only this user (and administrators) write to it.
import fs from "node:fs";
import http from "node:http";
import type { AgentId, ToolEvent } from "../../shared/types";

export interface HubHandlers {
  onLog(e: ToolEvent): void;
  onHook(agent: AgentId, event: string, payload: any, launch: string | null): Promise<string> | string;
}

export interface Hub { path: string; close(): Promise<void> }

// pre-edit: the fence's gate before a file edit, which fails closed: Claude Code's (hooks/audial-gate) and OpenCode's
// (its plugin, resources/opencode-plugin.js).
const HOOKS: Record<AgentId, string[]> = { claude: ["prompt", "stop", "pre-edit"], codex: ["turn-end"], opencode: ["turn-end", "pre-edit", "plugin-ready"] };
const MAX_BODY = 1 << 20;
/** A file edit carries the file's new text, which can be longer than any other hook's body: the gate needs its path. */
const MAX_EDIT_BODY = 64 << 20;
const PRE_EDIT = new Set(["/hook/claude/pre-edit", "/hook/opencode/pre-edit"]);

/** What a turn end needs from a body cut off at MAX_BODY (a long last message, say): the chat id. */
function salvage(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["thread-id", "thread_id", "session_id", "sessionID"]) {
    const m = new RegExp(`"${k}"\\s*:\\s*"([A-Za-z0-9_-]{1,128})"`).exec(body);
    if (m) out[k] = m[1];
  }
  return out;
}

function parse(body: string): any {
  try {
    const v = JSON.parse(body);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/** A Windows named pipe (\\\\.\\pipe\\…): nothing on disk to remove or chmod. */
export const isPipe = (p: string) => /^\\\\[.?]\\pipe\\/i.test(p);

export async function startHub(socketPath: string, h: HubHandlers): Promise<Hub> {
  const pipe = isPipe(socketPath);
  if (!pipe) { try { fs.unlinkSync(socketPath); } catch { /* none */ } }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []; // decoded once at the end: a character split between chunks stays whole
    let size = 0;
    const gate = PRE_EDIT.has((req.url || "").split("?")[0]);
    const max = gate ? MAX_EDIT_BODY : MAX_BODY;
    req.on("data", (d: Buffer) => { size += d.length; if (size <= max) chunks.push(d); });
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const send = (status: number, text = "") => {
        res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(text) });
        res.end(text);
      };
      if (req.method !== "POST") return send(404);
      const over = size > max;
      if ((req.url || "").split("?")[0] === "/log") {
        if (over) return send(413);
        const e = parse(body);
        if (e.type === "tool") { try { h.onLog(e as ToolEvent); } catch { /* never fail the server */ } }
        return send(204);
      }
      const url = new URL(req.url || "/", "http://hub");
      const m = /^\/hook\/([a-z]+)\/([a-z-]+)$/.exec(url.pathname);
      const launch = url.searchParams.get("launch");
      const agent = m?.[1] as AgentId | undefined;
      if (!m || !agent || !HOOKS[agent]?.includes(m[2])) return send(404);
      try {
        // An oversized turn end still ends the turn (and keeps its chat id); losing it would merge two turns. An
        // oversized edit has no path to judge: the app refuses it.
        send(200, (await h.onHook(agent, m[2], over ? (gate ? {} : salvage(body)) : parse(body), launch)) || "");
      } catch {
        send(gate ? 500 : 200, ""); // the gate takes an error as a refusal; an empty reply would let the edit go on
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  if (!pipe) fs.chmodSync(socketPath, 0o600);
  return {
    path: socketPath,
    close: () => new Promise<void>((r) => server.close(() => { if (!pipe) { try { fs.unlinkSync(socketPath); } catch { /* gone */ } } r(); })),
  };
}
