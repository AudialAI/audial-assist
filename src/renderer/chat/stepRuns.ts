// What folds into one stack of steps in a reply: commands in a row, with the thoughts and answered questions between
// them. Words, errors, Stopped and a question still waiting for an answer stay outside, so they are always seen.
import type { ChatPart } from "../../shared/chat";

export type Run = { kind: "part"; part: ChatPart } | { kind: "steps"; id: string; parts: ChatPart[] };

const stacks = (p: ChatPart): boolean =>
  p.kind === "tool" || p.kind === "thinking" || (p.kind === "permission" && p.status !== "pending");

/** A stack's id is its first step's, so it stays the same stack on screen as steps are added. */
export function stepRuns(parts: ChatPart[]): Run[] {
  const out: Run[] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    if (!stacks(p)) out.push({ kind: "part", part: p });
    else if (last?.kind === "steps") last.parts.push(p);
    else out.push({ kind: "steps", id: p.id, parts: [p] });
  }
  return out;
}
