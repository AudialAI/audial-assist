// Audial's jobs for a user without an Audial plan. In the chat view each one comes to the app as a permission request
// (agents/permissions.ts), and this decides it:
// - a subscriber's runs as before (without a question, or with one when they chose to be asked);
// - with free runs left the user decides, on a card that offers a free run, the tools page, or doing it without Audial;
// - signed out, or out of free runs, the assistant is told to do it with Live's own tools, and after the reply a
//   quieter note says Audial can do it better (at most once a run of the app, once a week for each tool).
import { audialBetter, USES_ALL_FREE_RUNS } from "../../shared/audialTools";
import type { AudialOffer } from "../../shared/chat";
import type { AudialStatus, Freedom, ToolKind, ToolManifest } from "../../shared/types";
import { approvalFor, isAudialJob } from "../agents/permissions";
import type { TurnSoFar } from "../chat/stops";

export type Gate =
  | { do: "pass" } // the usual card
  | { do: "allow" }
  | { do: "deny"; message: string; tip: boolean }
  | { do: "offer"; audial: AudialOffer };

const OWN_WAY = "Do it with Live's own tools if you can, or say plainly what can't be done without Audial. "
  + "Don't call Audial's tools again unless the user asks for Audial.";

/** The answer for an offer the user turned down ("Do it without Audial"). */
export const DECLINED = `Not run: the user chose to do this without Audial. ${OWN_WAY}`;

/**
 * The Audial job a permission request is about, from each assistant's name for the tool: Claude Code's
 * mcp__audial__stem_split, Codex's audial/stem_split, OpenCode's audial_stem_split. Null for anything else.
 */
export function audialJobOf(raw: string | undefined, manifest: ToolManifest): string | null {
  const m = /^(?:mcp__audial__|audial\/|audial_)(.+)$/.exec(raw ?? "");
  if (!m) return null;
  const kind = manifest.audial[m[1]];
  return kind && isAudialJob(m[1], kind) ? m[1] : null;
}

/** `known`: false until the app has first asked Audial about the account; meanwhile nothing is held back. */
export function audialGate(tool: string, kind: ToolKind, s: AudialStatus, freedom: Freedom, opts: { known: boolean }): Gate {
  const asIs: Gate = approvalFor(kind, freedom) === "ask" ? { do: "pass" } : { do: "allow" };
  if (!opts.known) return asIs;
  if (!s.signedIn) return { do: "deny", message: `Not run: the user isn't signed in to Audial. ${OWN_WAY}`, tip: true };
  // The plan couldn't be read (offline, or Audial's API failed): no reason to stand in the way. The tool says why
  // if it can't run.
  if (s.error || s.subscribed !== false) return asIs;
  if (s.remaining === 0) return { do: "deny", message: `Not run: the user has no Audial plan and no free runs left. ${OWN_WAY}`, tip: true };
  const audial: AudialOffer = { line: audialBetter(tool), remaining: s.remaining ?? null };
  return { do: "offer", audial: USES_ALL_FREE_RUNS.has(tool) ? { ...audial, usesAll: true } : audial };
}

/** How long before the quieter note may name the same tool again. */
export const TIP_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

export function tipDue(tool: string, st: { shownThisRun: boolean; off: boolean; last: Record<string, number> }, now: number): boolean {
  if (st.off || st.shownThisRun) return false;
  return now - (st.last[tool] ?? 0) >= TIP_EVERY_MS;
}

/**
 * A paid Audial job asked for after a tool failed in a turn where the user said to stop on any error: the answer the
 * assistant gets instead of a run (null: the usual rules). Status checks and Live's own tools aren't held back, so the
 * assistant can still clean up what it made and report.
 */
export function stopGate(turn: TurnSoFar | undefined): string | null {
  if (!turn?.stopOnError || !turn.failed) return null;
  const what = turn.failed.error ? `${turn.failed.tool}: ${turn.failed.error}` : turn.failed.tool;
  return `Not run: an earlier step in this turn failed (${what}), and the user asked you to stop on any error. `
    + "Don't start Audial jobs or make other changes now. Report exactly what failed; undo only what you made, if "
    + "the user allowed that.";
}
