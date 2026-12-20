// The user's own "stop on any error", and what failed in the turn so far: the app holds back Audial's paid jobs after
// a failure when the user asked to stop (main/audial/gate.ts stopGate). In review runs the assistant went on after a
// failed step although the user had said "Stop on any error and report the exact failure" (one ran a paid split right
// after). Only what the user wrote in this turn counts, and only "stop" tied to an error or a failure: "stop at bar 20",
// "stop when the stab comes in" and "don't stop on errors" are not stop conditions.
import type { ChatState } from "../../shared/chat";

const FAILS = String.raw`(?:fails?|failed|errors?|goes\s+wrong|breaks|doesn'?t\s+work|isn'?t\s+working)`;
const NOUN = String.raw`(?:${FAILS}|failures?|problems?)`;
// stop, halt or abort, not after "don't", "never" or "not"
const STOP = String.raw`(?<!(?:\bdon'?t|\bdo\s+not|\bnever|\bnot|\bno\s+need\s+to)\s+)\b(?:stop|halt|abort)\b`;
const DONT_GO_ON = String.raw`\b(?:don'?t|do\s+not|never)\s+(?:continue|go\s+on|proceed|carry\s+on|keep\s+going)\b`;
const CLAUSE = String.raw`[^.!?;\n]`;
const STOPS = [
  // stop on any error, halt on error, stop at the first failure
  new RegExp(String.raw`${STOP}(?:\s+\w+){0,2}?\s+(?:on|at|after|upon)\s+(?:any\s+|an\s+|the\s+first\s+|a\s+|every\s+)?(?:errors?|failures?|failed\s+(?:checks?|steps?|calls?|tools?|jobs?|runs?))\b`, "i"),
  // stop immediately if anything fails
  new RegExp(String.raw`${STOP}(?:\s+\w+){0,2}?\s+(?:if|when|as\s+soon\s+as|once)\b${CLAUSE}{0,60}?\b${FAILS}\b`, "i"),
  // stop and report any failed check
  new RegExp(String.raw`${STOP}\s+and\s+report\s+(?:any|the|every|each)?\s*(?:errors?|failures?|failed|problems?)`, "i"),
  // if it fails, stop; if there's an error, don't continue
  new RegExp(String.raw`\bif\b${CLAUSE}{0,60}?\b${NOUN}\b${CLAUSE}{0,30}?(?:${STOP}|${DONT_GO_ON})`, "i"),
  // on any error, stop
  new RegExp(String.raw`\bon\s+(?:any\s+|an\s+)?(?:errors?|failures?),?\s+${STOP}`, "i"),
  // don't continue if anything fails
  new RegExp(String.raw`${DONT_GO_ON}${CLAUSE}{0,40}?\b(?:if|when|once|after)\b${CLAUSE}{0,60}?\b${NOUN}\b`, "i"),
];
const GO_ONS = [
  new RegExp(String.raw`\b(?:go\s+ahead|continue|carry\s+on|keep\s+going|proceed|go\s+on|run\s+it|do\s+it)\b${CLAUSE}{0,40}?\b(?:anyway|regardless|anyhow)\b`, "i"),
  new RegExp(String.raw`\bignore\s+(?:the|that|those|this|any)\s+(?:errors?|failures?)\b`, "i"),
  new RegExp(String.raw`\b(?:don'?t|do\s+not|never)\s+stop\s+(?:on|for|at|if|when|because\s+of)\b${CLAUSE}{0,40}?\b${NOUN}`, "i"),
  new RegExp(String.raw`\bif\b${CLAUSE}{0,60}?\b${NOUN}\b${CLAUSE}{0,30}?(?:\bkeep\s+going\b|\bcarry\s+on\b|\bcontinue\b|\bdon'?t\s+stop\b)`, "i"),
];

/** Whether the user's words ask to stop at the first error or failed check. */
export function asksToStopOnError(text: string): boolean {
  return STOPS.some((re) => re.test(text));
}

/** Whether the user's words say to go on despite errors ("go ahead anyway", "ignore that error"). */
export function asksToGoOn(text: string): boolean {
  return GO_ONS.some((re) => re.test(text));
}

/** Whether the turn's messages, in order, leave a stop-on-error in force: a later "go ahead anyway" takes it back. */
export function stopsOnError(messages: string[]): boolean {
  let on = false;
  for (const m of messages) {
    if (asksToStopOnError(m)) on = true;
    else if (asksToGoOn(m)) on = false;
  }
  return on;
}

/** The first tool call that failed in the chat's items from index `from`, or null. */
export function turnFailure(st: ChatState, from: number): Failure | null {
  for (const it of st.items.slice(from)) {
    if (it.role !== "assistant") continue;
    for (const p of it.parts) if (p.kind === "tool" && p.status === "error") return failureOf(p.title || p.name, p.output);
  }
  return null;
}

export interface Failure { tool: string; error: string }

/** What the gate is told about the turn so far. */
export interface TurnSoFar { stopOnError: boolean; failed: Failure | null }

function failureOf(tool: string, output: string | undefined): Failure {
  const first = (output || "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return { tool, error: first.length > 200 ? first.slice(0, 199) + "…" : first };
}

/** "server/tool" and "mcp__server__tool" alike, for matching a permission to its call when no call id is given. */
const toolKey = (name: string) => name.replace(/^mcp__/, "").replace("__", "/");

/**
 * The session's view of the current turn, kept as events arrive (not read back from the chat, whose oldest items go
 * past 300): what the user said, and the first tool call that failed. A call the user denied or the app refused comes
 * back as an error result in some assistants (Claude Code): that is not a failure.
 */
export class TurnWatch {
  private said: string[] = [];
  private failed: Failure | null = null;
  private deniedCalls = new Set<string>();
  private deniedTools: string[] = [];
  private asked = new Map<string, { tool?: string; toolId?: string }>();

  /** A new turn, from these messages. */
  start(messages: string[]): void {
    this.said = [...messages];
    this.failed = null;
    this.deniedCalls.clear();
    this.deniedTools = [];
    this.asked.clear();
  }

  /** A message the assistant read during the turn. */
  add(message: string): void {
    this.said.push(message);
  }

  permission(id: string, tool?: string, toolId?: string): void {
    this.asked.set(id, { tool, toolId });
  }

  denied(id: string): void {
    const p = this.asked.get(id);
    if (!p) return;
    this.asked.delete(id);
    if (p.toolId) this.deniedCalls.add(p.toolId);
    else if (p.tool) this.deniedTools.push(toolKey(p.tool));
  }

  /** A tool call ended with `status`: the first error that isn't a denial is the turn's failure. */
  tool(id: string, status: string | undefined, name: string, title: string, output: string | undefined): void {
    if (status !== "error") return;
    if (this.deniedCalls.delete(id)) return;
    const k = this.deniedTools.indexOf(toolKey(name));
    if (k >= 0) {
      this.deniedTools.splice(k, 1);
      return;
    }
    this.failed ??= failureOf(title || name, output);
  }

  soFar(): TurnSoFar {
    return { stopOnError: stopsOnError(this.said), failed: this.failed };
  }
}
