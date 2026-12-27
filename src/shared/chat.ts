// The chat view's data model and the pure reducer that builds it from an agent's events. Each agent adapter turns
// its CLI's structured output into ChatEvents; the renderer and the main process both fold them with applyChatEvent.
import type { Attached } from "./attach";

export type ChatDecision = "once" | "always" | "deny";

/** For values from the window: anything but the three answers a card offers is ignored. */
export function isChatDecision(d: unknown): d is ChatDecision {
  return d === "once" || d === "always" || d === "deny";
}
export type ToolStatus = "running" | "done" | "error" | "denied" | "stopped";
export type PermissionStatus = "pending" | "allowed" | "denied" | "expired";

/** One of Audial's jobs, offered to a user without an Audial plan: the note's line ("Audial's AI Stem Splitter can do
 * this better."), their free runs left (null: unknown), and usesAll when the job uses all of them (a mashup, Add
 * Vocals) instead of one. */
export interface AudialOffer { line: string; remaining: number | null; usesAll?: boolean }

export type ChatPart =
  | { kind: "text"; id: string; text: string }
  | { kind: "thinking"; id: string; text: string }
  | { kind: "tool"; id: string; name: string; title: string; detail: string; status: ToolStatus; output: string }
  | { kind: "permission"; id: string; title: string; detail: string; status: PermissionStatus; canAlways: boolean; audial?: AudialOffer; credits?: boolean }
  | { kind: "error"; id: string; text: string }
  | { kind: "stopped"; id: string };

export interface ChatItem { id: string; role: "user" | "assistant"; at: number; text: string; files: Attached[]; parts: ChatPart[] }
/**
 * A message sent while a reply runs, waiting for the assistant to read it (then it becomes a user item, same id).
 * step: the assistant has it and reads it after its current step (Claude Code, Codex); otherwise the app sends it when
 * the reply ends. cancellable: it can still be taken back (Codex can't give back one it has).
 */
export interface QueuedMessage { id: string; at: number; text: string; files: Attached[]; step: boolean; cancellable: boolean }
/** exited: the assistant's process ended by itself (not stopped by the app); nothing can be sent until a restart. */
export interface ChatState { items: ChatItem[]; working: boolean; ready: boolean; model: string | null; exited: boolean; queued: QueuedMessage[] }
export interface ChatModel { id: string; label: string }
/** images: absolute paths. */
export interface ChatInput { text: string; images: string[] }

export type ChatEvent =
  | { type: "ready"; model: string | null }
  /** Only ChatSession emits this. A queued message's id: the assistant read it, so it leaves the queue. */
  | { type: "user"; id: string; at: number; text: string; files: Attached[] }
  /** Only ChatSession emits these: a message waiting (again with the same id: its step changed), and ones taken back
   * (together, so the message box gets them back in order). */
  | { type: "queued"; id: string; at: number; text: string; files: Attached[]; step: boolean; cancellable: boolean }
  | { type: "unqueued"; ids: string[] }
  | { type: "text"; id: string; delta?: string; text?: string }
  | { type: "thinking"; id: string; delta?: string; text?: string }
  | { type: "tool"; id: string; name?: string; title?: string; detail?: string; status?: ToolStatus; output?: string }
  // tool: the assistant's own name for it (mcp__audial__stem_split, audial/stem_split, audial_stem_split), for the app's
  // own decisions (main/audial/gate.ts). audial: the card offers one of Audial's jobs to a user without a plan.
  // credits: the card is for one of Audial's jobs, which uses credits Undo can't give back.
  | { type: "permission"; id: string; title: string; detail: string; canAlways: boolean; tool?: string; toolId?: string; audial?: AudialOffer; credits?: boolean }
  | { type: "permission-done"; id: string; status: "allowed" | "denied" | "expired" }
  | { type: "error"; text: string }
  | { type: "turn-end"; stopped: boolean }
  | { type: "model"; model: string | null }
  /** Only ChatSession emits this, when the assistant's process ends without the app stopping it. */
  | { type: "exited" };

export const MAX_OUTPUT = 4000;
export const MAX_ITEMS = 300;

export function emptyChat(): ChatState {
  return { items: [], working: false, ready: false, model: null, exited: false, queued: [] };
}

/** "mcp__audial-live__set_tempo" -> "Set tempo"; "analyzeAudio" -> "Analyze audio". */
export function toolLabel(name: string): string {
  const bare = name.replace(/^mcp__.+?__/, "").replace(/^(?:audial-live_|audial_)/, "");
  const words = bare.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\s]+/g, " ").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function clipOutput(s: string): string {
  return s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + "…" : s;
}

function upsert(parts: ChatPart[], id: string, make: () => ChatPart, change: (p: ChatPart) => ChatPart): ChatPart[] {
  const i = parts.findIndex((p) => p.id === id);
  if (i < 0) return [...parts, make()];
  return parts.map((p, j) => (j === i ? change(p) : p));
}

const FINAL: ToolStatus[] = ["done", "error", "denied", "stopped"];

function push(items: ChatItem[], item: ChatItem): ChatItem[] {
  const next = [...items, item];
  return next.length > MAX_ITEMS ? next.slice(next.length - MAX_ITEMS) : next;
}

/** Items with the assistant item of the current turn edited, creating it when the last item isn't one. */
function editAssistant(s: ChatState, edit: (parts: ChatPart[]) => ChatPart[]): ChatState {
  const last = s.items[s.items.length - 1];
  if (last && last.role === "assistant") {
    const items = s.items.slice();
    items[items.length - 1] = { ...last, parts: edit(last.parts) };
    return { ...s, items };
  }
  const lastUser = [...s.items].reverse().find((i) => i.role === "user");
  // The user message's time, so folding the same events again (a window catching up) gives the same state.
  const item: ChatItem = { id: `a-${lastUser ? lastUser.id : 0}`, role: "assistant", at: lastUser?.at ?? 0, text: "", files: [], parts: edit([]) };
  return { ...s, items: push(s.items, item) };
}

function streamed(e: { delta?: string; text?: string }, old: string): string {
  return e.text !== undefined ? e.text : old + (e.delta ?? "");
}

export function applyChatEvent(s: ChatState, e: ChatEvent): ChatState {
  switch (e.type) {
    case "ready": return { ...s, ready: true, exited: false, model: e.model };
    case "exited": return { ...s, ready: false, working: false, exited: true, queued: [] };
    case "model": return { ...s, model: e.model };
    case "user":
      return {
        ...s, working: true, queued: s.queued.filter((q) => q.id !== e.id),
        items: push(s.items, { id: e.id, role: "user", at: e.at, text: e.text, files: e.files, parts: [] }),
      };
    case "queued": {
      const q: QueuedMessage = { id: e.id, at: e.at, text: e.text, files: e.files, step: e.step, cancellable: e.cancellable };
      const i = s.queued.findIndex((x) => x.id === e.id);
      return { ...s, queued: i < 0 ? [...s.queued, q] : s.queued.map((x, j) => (j === i ? q : x)) };
    }
    case "unqueued": return { ...s, queued: s.queued.filter((q) => !e.ids.includes(q.id)) };
    case "text":
    case "thinking": {
      const kind = e.type;
      return editAssistant(s, (parts) => upsert(parts, e.id,
        () => ({ kind, id: e.id, text: streamed(e, "") }),
        (p) => (p.kind === kind ? { ...p, text: streamed(e, p.text) } : p)));
    }
    case "tool":
      return editAssistant(s, (parts) => upsert(parts, e.id,
        () => ({
          kind: "tool", id: e.id, name: e.name ?? "", title: e.title ?? toolLabel(e.name ?? ""), detail: e.detail ?? "",
          status: e.status ?? "running", output: clipOutput(e.output ?? ""),
        }),
        (p) => {
          if (p.kind !== "tool") return p;
          const status = e.status && !(FINAL.includes(p.status) && e.status === "running") ? e.status : p.status;
          return {
            ...p, name: e.name ?? p.name, title: e.title ?? p.title, detail: e.detail ?? p.detail, status,
            output: e.output !== undefined ? clipOutput(e.output) : p.output,
          };
        }));
    case "permission":
      return editAssistant(s, (parts) => parts.some((p) => p.id === e.id) ? parts
        : [...parts, { kind: "permission", id: e.id, title: e.title, detail: e.detail, status: "pending", canAlways: e.canAlways,
          ...(e.audial ? { audial: e.audial } : {}), ...(e.credits ? { credits: true } : {}) }]);
    case "permission-done": {
      const last = s.items[s.items.length - 1];
      const open = last && last.role === "assistant"
        && last.parts.some((p) => p.kind === "permission" && p.id === e.id && p.status === "pending");
      if (!open) return s;
      return editAssistant(s, (parts) => parts.map((p) =>
        p.kind === "permission" && p.id === e.id && p.status === "pending" ? { ...p, status: e.status } : p));
    }
    case "error":
      return editAssistant(s, (parts) => [...parts, { kind: "error", id: `e-${parts.length}`, text: e.text }]);
    case "turn-end": {
      const last = s.items[s.items.length - 1];
      const hasTurn = last !== undefined && last.role === "assistant";
      if (!hasTurn && !e.stopped) return { ...s, working: false };
      const next = editAssistant(s, (parts) => {
        const closed = parts.map((p): ChatPart =>
          p.kind === "tool" && p.status === "running" ? { ...p, status: e.stopped ? "stopped" : "done" }
          : p.kind === "permission" && p.status === "pending" ? { ...p, status: "expired" }
          : p);
        return e.stopped ? [...closed, { kind: "stopped", id: `s-${closed.length}` }] : closed;
      });
      return { ...next, working: false };
    }
  }
}

/** A transcript saved mid-reply (by an older version, or a crash): nothing in it is still running or waiting for an answer. */
export function settledItems(items: ChatItem[]): ChatItem[] {
  const open = (p: ChatPart) => (p.kind === "tool" && p.status === "running") || (p.kind === "permission" && p.status === "pending");
  return items.map((it) => (!it.parts.some(open) ? it : {
    ...it,
    parts: it.parts.map((p): ChatPart => p.kind === "tool" && p.status === "running" ? { ...p, status: "stopped" }
      : p.kind === "permission" && p.status === "pending" ? { ...p, status: "expired" } : p),
  }));
}

/**
 * What the window knows of the queue, so that messages leaving it unread (Cancel, Stop, ↑, a closed chat) go back to
 * the message box, in the order sent. It follows the events themselves: a render can skip the states between them.
 */
export class QueueWatch {
  private known = new Map<string, QueuedMessage>();

  /** A snapshot (the first, or a new session's): returns what was waiting before that this one doesn't have. */
  snapshot(s: ChatState): QueuedMessage[] {
    const gone = [...this.known.values()].filter((q) => !s.queued.some((x) => x.id === q.id) && !s.items.some((i) => i.id === q.id));
    this.known = new Map(s.queued.map((q) => [q.id, q]));
    return gone;
  }

  /** An event: returns the messages it takes back unread. */
  event(e: ChatEvent): QueuedMessage[] {
    if (e.type === "queued") this.known.set(e.id, { id: e.id, at: e.at, text: e.text, files: e.files, step: e.step, cancellable: e.cancellable });
    else if (e.type === "user") this.known.delete(e.id);
    else if (e.type === "unqueued" || e.type === "exited") {
      const ids = e.type === "unqueued" ? e.ids : [...this.known.keys()];
      const gone = ids.flatMap((id) => this.known.get(id) ?? []);
      for (const id of ids) this.known.delete(id);
      return gone;
    }
    return [];
  }
}

/** The block of text last given back to the message box, and the messages it holds. */
export interface Restored { msgs: QueuedMessage[]; text: string }

/**
 * Puts messages taken back into the message box: one block, in the order they were sent, ahead of what's typed there.
 * Messages that come back separately (an assistant slow to give one back) join the last block while the box still
 * starts with it; otherwise they start a new block.
 */
export function restoreDraft(draft: string, last: Restored | null, msgs: QueuedMessage[]): { draft: string; restored: Restored } {
  const joins = last !== null && last.text !== "" && draft.startsWith(last.text);
  const all = joins ? [...last.msgs, ...msgs].sort((a, b) => a.at - b.at) : msgs;
  const rest = joins ? draft.slice(last.text.length).replace(/^\n+/, "") : draft;
  const text = all.map((q) => q.text).filter(Boolean).join("\n\n");
  return { draft: [text, rest].filter(Boolean).join("\n"), restored: { msgs: all, text } };
}
