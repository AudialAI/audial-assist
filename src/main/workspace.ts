// One folder per Live set, named by the set's own id (kept inside the set), so a running agent's working folder
// never moves when the set is saved or renamed. It holds the agents' instructions, PROJECT.md and exports/.
// The app's own state for the set (chat ids, last agent, file path) and the agents' config live in the app's folder
// instead (paths().agentConfig/<set id>/): an agent may write anywhere in the set's folder.
import fs from "node:fs";
import path from "node:path";
import { APP_NAME, CLIENT_ID, LEGACY } from "../shared/brand";
import type { AgentId, Workspace, WorkspaceState } from "../shared/types";
import { validChatId } from "./agents/chatid";
import { paths, resourcesDir } from "./paths";

const AGENTS: AgentId[] = ["claude", "codex", "opencode"];

function stateFile(setId: string): string {
  return path.join(paths().agentConfig, setId, "state.json");
}

/** Where builds before 2026-11-23 kept it, inside the set's folder. */
function legacyStateFile(dir: string): string {
  return path.join(dir, ".audial", "state.json");
}

// Config older builds generated inside the set's folder. Nothing loads it now; removed so it can't mislead.
const STALE = ["opencode.json", ".opencode/plugins/audial.js", ".audial/claude-mcp.json", ".audial/claude-settings.json"];

function writeState(ws: Workspace): void {
  const f = stateFile(ws.id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + ".tmp", JSON.stringify(ws.state, null, 2));
  fs.renameSync(f + ".tmp", f);
}

function template(name: string): string {
  return fs.readFileSync(path.join(resourcesDir(), "templates", name), "utf8");
}

// The app's part of CLAUDE.md, AGENTS.md and LIVE-QUIRKS.md sits between these lines and is refreshed on every open; anything the
// user (or the agent's own memory) adds outside them stays. Sets made before the rename carry the old marker name
// (LEGACY.marker), and the earlier app, run again, puts its own block above Audial Assist's: every marked block, old
// or new, is replaced by exactly one (where the first one was).
const MARK = CLIENT_ID;
const START = `<!-- ${MARK}:start (${APP_NAME} keeps this part up to date; add your own notes below the end line) -->`;
const END = `<!-- ${MARK}:end -->`;
const BLOCK_RE = new RegExp(`<!-- (${MARK}|${LEGACY.marker}):start[^\\n]*-->[\\s\\S]*?<!-- \\1:end -->\\n?`, "g");
const LEGACY_HEADING = "# Working in this Ableton Live set"; // the whole file, as app builds before the markers wrote it

/** The app's instructions for the agents: "claude" (gets the selection with each prompt) or "agents" (Codex,
 * OpenCode: ask for it). */
export function appInstructions(kind: "claude" | "agents"): string {
  return template("instructions.md").replace("{{context}}", CONTEXT_LINE[kind === "claude" ? "CLAUDE.md" : "AGENTS.md"]);
}

const CONTEXT_LINE: Record<"CLAUDE.md" | "AGENTS.md", string> = {
  // Claude Code gets what is selected in Live with each prompt (the app's UserPromptSubmit hook).
  "CLAUDE.md": `- "This clip", "the selected track": each of the user's messages comes with what is selected in Live (and what
  the user undid or redid from Assist since your last reply). If one doesn't, call \`live_context\` before acting.`,
  // Codex and OpenCode in the chat view get the same line at the start of each message (the app adds it); in the
  // terminal they get none, so they ask.
  "AGENTS.md": `- "This clip", "the selected track": each message may start with a [Live] line describing what's selected, what
  the producer changed in Live by hand since your last reply, and what the user undid or redid from Assist since then;
  if it doesn't, call \`live_context\` before acting: its \`producer_changes\` (and
  \`producer_changes_while_you_worked\`) say what the producer changed by hand since your last reply.`,
};

function writeInstructions(file: string, body: string): void {
  const managed = `${START}\n${body.trimEnd()}\n${END}\n`;
  let cur: string | null = null;
  try { cur = fs.readFileSync(file, "utf8"); } catch { /* new */ }
  let next = managed;
  if (cur !== null) {
    let blocks = 0;
    const one = cur.replace(BLOCK_RE, () => (blocks++ === 0 ? managed : ""));
    if (blocks) next = one;
    else if (!cur.startsWith(LEGACY_HEADING)) next = managed + "\n" + cur;
  }
  if (next !== cur) {
    fs.writeFileSync(file + ".tmp", next);
    fs.renameSync(file + ".tmp", file);
  }
}

function readState(file: string): Partial<WorkspaceState> | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

function cleanState(setId: string, name: string, raw: Partial<WorkspaceState> | null): WorkspaceState {
  const st: WorkspaceState = { setId, name, chats: {} };
  if (!raw) return st;
  if (typeof raw.name === "string") st.name = raw.name;
  if (typeof raw.filePath === "string") st.filePath = raw.filePath;
  if (raw.lastAgent && AGENTS.includes(raw.lastAgent)) st.lastAgent = raw.lastAgent;
  for (const a of AGENTS) {
    const id = raw.chats?.[a];
    if (validChatId(a, id)) st.chats[a] = id;
  }
  return st;
}

export function openWorkspace(setId: string, name: string): Workspace {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(setId)) throw new Error(`bad set id ${JSON.stringify(setId)}`);
  const dir = path.join(paths().sessions, setId);
  const exportsDir = path.join(dir, "exports");
  fs.mkdirSync(exportsDir, { recursive: true });
  for (const f of ["CLAUDE.md", "AGENTS.md"] as const) writeInstructions(path.join(dir, f), appInstructions(f === "CLAUDE.md" ? "claude" : "agents"));
  // The detail behind the instructions' "Live quirks", which point every assistant here.
  writeInstructions(path.join(dir, "LIVE-QUIRKS.md"), template("live-quirks.md"));
  for (const f of STALE) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* not there */ } }
  const project = path.join(dir, "PROJECT.md");
  if (!fs.existsSync(project)) fs.writeFileSync(project, template("PROJECT.md").replace("{{name}}", name || "Untitled set"));
  const state = cleanState(setId, name, readState(stateFile(setId)) ?? readState(legacyStateFile(dir)));
  try { fs.unlinkSync(legacyStateFile(dir)); } catch { /* moved already */ }
  const ws: Workspace = { id: setId, dir, exportsDir, state };
  if (name && name !== state.name) ws.state.name = name;
  writeState(ws);
  return ws;
}

/** A workspace's saved state, without creating anything. */
export function peekWorkspace(setId: string): WorkspaceState | null {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(setId)) return null;
  try {
    const raw = readState(stateFile(setId)) ?? readState(legacyStateFile(path.join(paths().sessions, setId)));
    return raw ? cleanState(setId, typeof raw.name === "string" ? raw.name : "", raw) : null;
  } catch {
    return null;
  }
}

/** What to do when a set with a known id opens. The id lives inside the set, so "Save As" and new sets made from a
 * template carry it: a different file (or an unsaved copy of a saved set) is a different song and gets a new id. */
export function setIdentityAction(known: { filePath?: string }, filePath: string): "same" | "record" | "renew" {
  const was = known.filePath || "";
  if (was === filePath) return "same";
  if (!was) return "record";
  return "renew";
}

export function recordFilePath(ws: Workspace, filePath: string): void {
  if (ws.state.filePath === filePath) return;
  ws.state.filePath = filePath;
  writeState(ws);
}

export function chatFor(ws: Workspace, agent: AgentId): string | null {
  const id = ws.state.chats[agent];
  return validChatId(agent, id) ? id : null;
}

export function saveChat(ws: Workspace, agent: AgentId, chatId: string): void {
  if (!validChatId(agent, chatId)) return;
  ws.state.chats[agent] = chatId;
  writeState(ws);
}

/** New chat: the set no longer has a chat with this assistant, so the next start makes a new one. */
export function forgetChat(ws: Workspace, agent: AgentId): void {
  delete ws.state.chats[agent];
  writeState(ws);
}

export function setLastAgent(ws: Workspace, agent: AgentId): void {
  ws.state.lastAgent = agent;
  writeState(ws);
}
