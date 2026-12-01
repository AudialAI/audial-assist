// The last error the app ran into, for Report a problem: what kind it was, when, and its type, code and stack scrubbed
// the way an error report is (scrub.ts: never the message). It is fed from the same places errors reach usage data
// (Telemetry.error), whatever the usage-data choice, and kept in memory only: it leaves the computer only inside a
// report the producer sends themselves.
import { errorStack, type ScrubContext } from "../telemetry/scrub";

export interface ErrorRecord {
  /** One of the error categories (TELEMETRY.md), or "error". */
  category: string;
  at: string;
  type: string | null;
  code: string | null;
  /** The frames, one per line. */
  stack: string[];
}

const CATEGORY = /^[a-z_]{1,40}$/;
const HEAD = /^([A-Za-z_$][\w$]{0,60})(?: \(([A-Z][A-Z0-9_]{1,40})\))?$/;

export class LastError {
  private last: ErrorRecord | null = null;

  constructor(private readonly scrub: ScrubContext, private readonly now: () => number = Date.now) {}

  note(category: string, err?: unknown): void {
    const [head, ...frames] = (err === undefined ? undefined : errorStack(err, this.scrub))?.split("\n") ?? [];
    const m = head?.match(HEAD);
    this.last = {
      category: CATEGORY.test(category) ? category : "error", at: new Date(this.now()).toISOString(),
      type: m?.[1] ?? null, code: m?.[2] ?? null, stack: m ? frames : [],
    };
  }

  get(): ErrorRecord | null { return this.last; }
}
