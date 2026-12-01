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

const HOOKS: Record<AgentId, string[]> = { claude: ["prompt", "stop"], codex: ["turn-end"], opencode: ["turn-end"] };
const MAX_BODY = 1 << 20;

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
    let body = "";
    let size = 0;
    req.on("data", (d: Buffer) => { size += d.length; if (size <= MAX_BODY) body += d.toString("utf8"); });
    req.on("end", async () => {
      const send = (status: number, text = "") => {
        res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(text) });
        res.end(text);
      };
      if (req.method !== "POST") return send(404);
      const over = size > MAX_BODY;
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
        // An oversized turn end still ends the turn (and keeps its chat id); losing it would merge two turns.
        send(200, (await h.onHook(agent, m[2], over ? salvage(body) : parse(body), launch)) || "");
      } catch {
        send(200, "");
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
