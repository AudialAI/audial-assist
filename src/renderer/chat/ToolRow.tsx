// One thing the assistant did ("Run a command  ls"), with how it went. A click shows the full detail and the output.
import { memo, useEffect, useState } from "react";
import type { ChatPart, ToolStatus } from "../../shared/chat";
import { plain } from "./plain";
import { Icon } from "../icons/Icon";
import type { IconName } from "../icons/paths";

type Tool = Extract<ChatPart, { kind: "tool" }>;

const GLYPH: Record<ToolStatus, IconName | null> = { running: null, done: "check", error: "x", denied: "minusCircle", stopped: "square" };
const SAYS: Record<ToolStatus, string> = { running: "Running", done: "Done", error: "Failed", denied: "Denied", stopped: "Stopped" };

/** When each running tool was first shown, so a row that remounts keeps counting from the same moment. */
const started = new Map<string, number>();
/** Audial's jobs (stems, sample packs on a whole song) can take minutes: the row says so, so nobody stops a live job. */
const AUDIAL_JOB = /^(mcp__audial__|audial\/|audial_)/;
export const SHOW_ELAPSED_MS = 3000;
export const AUDIAL_NOTE_MS = 20000;

function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** How long a running tool has run (ms), ticking every second; null once it has finished. */
function useElapsed(id: string, running: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  if (running && !started.has(id)) started.set(id, now);
  useEffect(() => {
    if (!running) { started.delete(id); return; }
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [id, running]);
  return running ? Math.max(0, now - (started.get(id) ?? now)) : null;
}

export const ToolRow = memo(function ToolRow({ part }: { part: Tool }) {
  const [open, setOpen] = useState(false);
  const detail = plain(part.detail);
  const output = plain(part.output, true);
  const elapsed = useElapsed(part.id, part.status === "running");
  const audial = AUDIAL_JOB.test(part.name);
  const slow = audial && elapsed !== null && elapsed >= AUDIAL_NOTE_MS;
  const waiting = slow ? "Audial is still working on it. Jobs on a whole song can take a few minutes." : "Waiting for output…";
  return (
    <div className={`tool ${part.status}${open ? " open" : ""}`} data-testid="tool" data-status={part.status}>
      <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}
        title={open ? "Hide details" : "Show details"}>
        <span className={`tool-glyph ${part.status}`} role="img" aria-label={SAYS[part.status]}>
          {GLYPH[part.status] ? <Icon name={GLYPH[part.status]!} size={14} /> : <span className="spinner" />}
        </span>
        <span className="tool-title">{part.title}</span>
        {detail && !open && <span className="tool-detail">{detail}</span>}
        {elapsed !== null && elapsed >= SHOW_ELAPSED_MS && (
          <span className="tool-elapsed" data-testid="tool-elapsed" title="How long it has been running">
            {clock(elapsed)}{slow ? " · can take a few minutes" : ""}
          </span>
        )}
        <span className="tool-chevron" aria-hidden><Icon name="chevronRight" size={14} /></span>
      </button>
      {open && (
        <div className="tool-body">
          {detail && <pre className="tool-full">{detail}</pre>}
          <pre className="tool-output">{output || (part.status === "running" ? waiting : "No output.")}</pre>
        </div>
      )}
    </div>
  );
});
