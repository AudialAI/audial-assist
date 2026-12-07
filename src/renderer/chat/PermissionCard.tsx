// The assistant asks before doing something: Allow once / Always allow / Deny. "Always" lasts until the assistant
// restarts. Once answered (or expired, after Stop), the card says what happened.
import { memo, useState } from "react";
import type { ChatDecision, ChatPart, PermissionStatus } from "../../shared/chat";
import { Icon } from "../icons/Icon";
import { plain } from "./plain";

type Permission = Extract<ChatPart, { kind: "permission" }>;

const DONE: Record<Exclude<PermissionStatus, "pending">, string> = { allowed: "Allowed", denied: "Denied", expired: "Expired" };

export const PermissionCard = memo(function PermissionCard({ part, onAnswer }: {
  part: Permission; onAnswer: (id: string, d: ChatDecision) => void;
}) {
  const [sent, setSent] = useState(false); // answered here; the card changes when the assistant takes the answer
  const what = part.title.replace(/^Allow:\s*/, "");
  const detail = plain(part.detail);
  const answer = (d: ChatDecision) => { setSent(true); onAnswer(part.id, d); };
  if (part.status !== "pending") { // answered (or expired): a slim line, like a tool line
    return (
      <div className={`perm done ${part.status}`} data-testid="permission">
        <span className={`perm-status ${part.status}`}>{DONE[part.status]}</span>
        <span className="perm-what">{what}</span>
        {detail && <span className="perm-inline">{detail}</span>}
      </div>
    );
  }
  return (
    <div className="perm" data-testid="permission" role="group" aria-label={`The assistant asks: ${what}`}>
      <div className="perm-head">
        <span className="perm-icon" aria-hidden><Icon name="helpCircle" size={16} /></span>
        <div className="perm-text">
          <span className="perm-ask">The assistant asks to</span>
          <b className="perm-what">{what}</b>
        </div>
      </div>
      {detail && <pre className="perm-detail">{detail}</pre>}
      <div className="perm-actions">
        <button className="btn-run" disabled={sent} onClick={() => answer("once")}>Allow once</button>
        {part.canAlways && <button className="btn-quiet" disabled={sent} onClick={() => answer("always")}
          title="Don't ask again for this until the assistant restarts">Always allow</button>}
        <button className="btn-quiet" disabled={sent} onClick={() => answer("deny")}>Deny</button>
      </div>
    </div>
  );
});
