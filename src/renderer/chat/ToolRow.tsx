// One thing the assistant did ("Run a command  ls"), with how it went. A click shows the full detail and the output.
import { memo, useState } from "react";
import type { ChatPart, ToolStatus } from "../../shared/chat";
import { plain } from "./plain";
import { Icon } from "../icons/Icon";
import type { IconName } from "../icons/paths";

type Tool = Extract<ChatPart, { kind: "tool" }>;

const GLYPH: Record<ToolStatus, IconName | null> = { running: null, done: "check", error: "x", denied: "minusCircle", stopped: "square" };
const SAYS: Record<ToolStatus, string> = { running: "Running", done: "Done", error: "Failed", denied: "Denied", stopped: "Stopped" };

export const ToolRow = memo(function ToolRow({ part }: { part: Tool }) {
  const [open, setOpen] = useState(false);
  const detail = plain(part.detail);
  const output = plain(part.output, true);
  return (
    <div className={`tool ${part.status}${open ? " open" : ""}`} data-testid="tool" data-status={part.status}>
      <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}
        title={open ? "Hide details" : "Show details"}>
        <span className={`tool-glyph ${part.status}`} role="img" aria-label={SAYS[part.status]}>
          {GLYPH[part.status] ? <Icon name={GLYPH[part.status]!} size={14} /> : <span className="spinner" />}
        </span>
        <span className="tool-title">{part.title}</span>
        {detail && !open && <span className="tool-detail">{detail}</span>}
        <span className="tool-chevron" aria-hidden><Icon name="chevronRight" size={14} /></span>
      </button>
      {open && (
        <div className="tool-body">
          {detail && <pre className="tool-full">{detail}</pre>}
          <pre className="tool-output">{output || (part.status === "running" ? "Waiting for output…" : "No output.")}</pre>
        </div>
      )}
    </div>
  );
});
