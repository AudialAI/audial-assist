// What a reply, an Audial tool call and an alignment report, from the chat's events and the turn tracker's turns:
// how long a reply took, how many times each Live tool ran (names from the bundled tool list), whether anything
// failed and whether the set changed; which Audial tool ran and how it ended; the alignment's method and basis.
// Never a message's text, a tool's arguments or its output (the align result is read for its two fixed values only).
import type { ChatEvent, ToolStatus } from "../../shared/chat";
import type { Turn } from "../../shared/types";

type Emit = (event: string, props?: Record<string, unknown>) => void;

export interface TurnDeps {
  liveTools: Set<string>;
  audialTools: Set<string>;
  now?: () => number;
  /** The turn tracker's latest turn, once every turn end in flight has settled. */
  latestTurn: () => Promise<Turn | null>;
}

const RESULT: Partial<Record<ToolStatus, string>> = { done: "ok", error: "error", denied: "denied", stopped: "stopped" };
const METHODS = ["onset", "uniform", "original"];
const BASES = ["map", "identity", "far", "unsure", "none"];
const ALIGN = "align_midi_to_audio";

/** "mcp__audial__stem_split" (Claude Code, Codex) or "audial_stem_split" (OpenCode): which of the app's servers and
 * which tool; null for any other tool. */
export function toolOf(name: string): { server: "live" | "audial"; tool: string } | null {
  const m = name.match(/^mcp__(audial-live|audial)__(.+)$/) ?? name.match(/^(audial-live|audial)_(.+)$/);
  return m ? { server: m[1] === "audial" ? "audial" : "live", tool: m[2] } : null;
}

/** The align tool's result: each part's method and basis, when both are values from its fixed lists. */
export function alignParts(output: unknown): { method: string; basis: string }[] {
  if (typeof output !== "string" || output.length > 500_000) return [];
  let parts: unknown;
  try { parts = JSON.parse(output)?.parts; } catch { /* cut short, or not JSON */ }
  let pairs: [unknown, unknown][];
  if (Array.isArray(parts)) {
    pairs = parts.map((p) => [p?.method, p?.basis]);
  } else {
    // A long result cut short by the chat (4,000 characters): the keys in order. A quote inside a JSON string is
    // escaped, so a clip named like a key can't match here.
    const methods = [...output.matchAll(/"method"\s*:\s*"(\w{1,20})"/g)].map((m) => m[1]);
    const bases = [...output.matchAll(/"basis"\s*:\s*"(\w{1,20})"/g)].map((m) => m[1]);
    pairs = methods.slice(0, bases.length).map((m, i) => [m, bases[i]]);
  }
  return pairs.slice(0, 8).flatMap(([method, basis]) =>
    typeof method === "string" && typeof basis === "string" && METHODS.includes(method) && BASES.includes(basis) ? [{ method, basis }] : []);
}

export class UsageTurns {
  private readonly now: () => number;
  /** The chat view: when the producer's message went, whether anything failed since, and the tool calls seen. */
  private chatBegin: number | null = null;
  private chatErrored = false;
  private tools = new Map<string, { name: string; reported: boolean }>();
  /** The terminal: when Claude Code's prompt hook said a message went. */
  private termBegin: number | null = null;

  constructor(private readonly emit: Emit, private readonly deps: TurnDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Every chat event (the chat view). */
  chatEvent(e: ChatEvent): void {
    switch (e.type) {
      case "ready": // a new assistant session: a turn the last one left open (a restart mid-reply) is gone
        this.chatBegin = null;
        return;
      case "user":
        if (this.chatBegin !== null) return; // read mid-reply: part of the turn in progress
        this.chatBegin = this.now();
        this.chatErrored = false;
        this.tools.clear();
        return;
      case "error":
        this.chatErrored = true;
        return;
      case "tool":
        this.onTool(e);
        return;
      case "turn-end":
        this.chatTurnEnd(e.stopped);
        return;
    }
  }

  private onTool(e: Extract<ChatEvent, { type: "tool" }>): void {
    let t = this.tools.get(e.id);
    if (!t) {
      if (this.tools.size >= 500) this.tools.clear();
      t = { name: e.name ?? "", reported: false };
      this.tools.set(e.id, t);
    } else if (e.name) t.name = e.name;
    if (e.status === "error") this.chatErrored = true;
    if (!e.status || e.status === "running" || t.reported) return;
    t.reported = true;
    const which = toolOf(t.name);
    if (!which) return;
    if (which.server === "audial") this.audialTool(which.tool, RESULT[e.status]);
    else if (which.tool === ALIGN && e.status === "done") for (const p of alignParts(e.output)) this.emit("align_result", p);
  }

  private audialTool(tool: string, result: string | undefined): void {
    if (result && this.deps.audialTools.has(tool)) this.emit("audial_tool", { tool, result });
  }

  private chatTurnEnd(stopped: boolean): void {
    // Calls still running when the reply ended: the chat shows them as stopped (or done).
    for (const t of this.tools.values()) {
      if (t.reported) continue;
      t.reported = true;
      const which = toolOf(t.name);
      if (which?.server === "audial") this.audialTool(which.tool, stopped ? "stopped" : "ok");
    }
    if (this.chatBegin === null) return; // no message started it (a closed chat settling)
    const started = this.chatBegin;
    const errored = this.chatErrored;
    const took = this.now() - started;
    this.chatBegin = null;
    // The turn tracker closes the Live turn right after this event (its undo step, whether the set changed).
    void Promise.resolve()
      .then(() => this.deps.latestTurn())
      .then((t) => this.turnDone(t && t.endedAt !== undefined && t.endedAt >= started ? t : null, took, errored))
      .catch(() => {});
  }

  /** The terminal: Claude Code's prompt hook (a message went), with the turn it closed when the last one was
   * interrupted (Esc sends no stop hook). */
  terminalPrompt(interrupted: Turn | null): void {
    if (interrupted) this.turnDone(interrupted, this.termBegin === null ? undefined : this.now() - this.termBegin, false);
    this.termBegin = this.now();
  }

  /** The terminal: the agent's own turn-end hook, with the turn it closed (null: no Live tool ran). */
  terminalTurnEnd(t: Turn | null): void {
    const took = this.termBegin === null ? undefined : this.now() - this.termBegin;
    this.termBegin = null;
    this.turnDone(t, took, false);
  }

  private turnDone(t: Turn | null, took: number | undefined, errored: boolean): void {
    const cards = t?.cards ?? [];
    const live_tools: Record<string, number> = {};
    for (const c of cards) if (this.deps.liveTools.has(c.tool)) live_tools[c.tool] = (live_tools[c.tool] ?? 0) + 1;
    this.emit("turn_done", {
      ...(took === undefined ? {} : { duration_ms: Math.max(0, Math.round(took)) }),
      live_tool_calls: cards.length, live_tools, error: errored || cards.some((c) => c.status === "error"), changed: !!t?.changed,
    });
  }
}
