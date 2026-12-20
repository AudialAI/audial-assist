// The user's own "stop on any error", and what failed in the turn so far: the app holds back Audial's paid jobs after
// a failure when the user asked to stop (main/audial/gate.ts stopGate). In review runs the assistant went on after a
// failed step although the user had said "Stop on any error and report the exact failure" (one ran a paid split right
// after). Only what the user wrote in this turn counts, and only "stop" tied to an error or a failure: "stop at bar 20"
// and "stop when the stab comes in" are not stop conditions.
import type { ChatState } from "../../shared/chat";

const SOMETHING = String.raw`(?:anything|something|any\s+(?:step|check|call|tool|part|of\s+(?:it|them|these))|a\s+(?:step|check|call|tool))`;
const FAILS = String.raw`(?:fails?|errors?|goes\s+wrong|doesn'?t\s+work)`;
const ERROR = String.raw`(?:any\s+|an\s+|the\s+first\s+|a\s+)?(?:errors?|failures?|failed\b|problems?)`;
const STOPS = [
  new RegExp(String.raw`\b(?:stop|halt|abort)\s+(?:on|at|after|upon)\s+${ERROR}`, "i"), // stop on any error
  new RegExp(String.raw`\bstop\s+and\s+report\s+(?:any|the|every|each)?\s*(?:errors?|failures?|failed|problems?)`, "i"),
  new RegExp(String.raw`\bif\s+${SOMETHING}\s+${FAILS}\b[^.!?\n]*?\b(?:stop|halt|abort)\b`, "i"), // if anything fails, stop
  new RegExp(String.raw`\b(?:stop|halt|abort)\s+(?:if|when|as\s+soon\s+as)\s+${SOMETHING}\s+${FAILS}`, "i"),
  new RegExp(String.raw`\bon\s+(?:any\s+|an\s+)?(?:errors?|failures?),?\s+(?:stop|halt|abort)\b`, "i"),
];

/** Whether the user's words ask to stop at the first error or failed check. */
export function asksToStopOnError(text: string): boolean {
  return STOPS.some((re) => re.test(text));
}

/** The first tool call that failed in the chat's items from index `from` (the turn's start), or null. */
export function turnFailure(st: ChatState, from: number): { tool: string; error: string } | null {
  for (const it of st.items.slice(from)) {
    if (it.role !== "assistant") continue;
    for (const p of it.parts) {
      if (p.kind === "tool" && p.status === "error") {
        const first = (p.output || "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
        return { tool: p.title || p.name, error: first.length > 200 ? first.slice(0, 199) + "…" : first };
      }
    }
  }
  return null;
}

/** What the gate is told about the turn so far. */
export interface TurnSoFar { stopOnError: boolean; failed: { tool: string; error: string } | null }

/** The turn from index `from`: did the user ask to stop on errors, and has a tool failed? */
export function turnSoFar(st: ChatState, from: number): TurnSoFar {
  const said = st.items.slice(from).filter((it) => it.role === "user").map((it) => it.text).join("\n");
  return { stopOnError: asksToStopOnError(said), failed: turnFailure(st, from) };
}
