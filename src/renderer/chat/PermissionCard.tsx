// The assistant asks before doing something: Allow once / Always allow / Deny. "Always" lasts until the assistant
// restarts. Once answered (or expired, after Stop), the card says what happened.
// For a user without an Audial plan, one of Audial's jobs comes as an offer instead (main/audial/gate.ts): use a free
// run, see Audial's tools, or have the assistant do it with Live's own tools. A subscriber's card for one of Audial's
// jobs says up front that Undo can't give the credits back.
import { memo, useState } from "react";
import { CREDITS_LINE } from "../../shared/audialTools";
import { siteLink } from "../../shared/brand";
import type { ChatDecision, ChatPart, PermissionStatus } from "../../shared/chat";
import { Icon } from "../icons/Icon";
import { Logo } from "./Logo";
import { plain } from "./plain";

type Permission = Extract<ChatPart, { kind: "permission" }>;

const DONE: Record<Exclude<PermissionStatus, "pending">, string> = { allowed: "Allowed", denied: "Denied", expired: "Expired" };
const OFFER_DONE: Record<Exclude<PermissionStatus, "pending">, string> = { allowed: "Used a free run", denied: "Without Audial", expired: "Expired" };
const ALL_DONE: Record<Exclude<PermissionStatus, "pending">, string> = { ...OFFER_DONE, allowed: "Used your free runs" };

/** The offer's question and its button: one free run, or (a mashup, Add Vocals) all of them. */
function offerWords(left: number | null, usesAll: boolean): { ask: string; run: string } {
  const own = "the assistant does it with Live's own tools.";
  if (!usesAll) return { ask: `Use one of your free runs on it, or ${own}`, run: `Use a free run${left !== null ? ` · ${left} left` : ""}` };
  if (left === 1) return { ask: `It uses your last free run. Use it, or ${own}`, run: "Use your last free run" };
  if (left === null) return { ask: `It uses all of your free runs. Use them on it, or ${own}`, run: "Use your free runs" };
  return { ask: `It uses all ${left} of your free runs. Use them on it, or ${own}`, run: `Use all ${left} free runs` };
}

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
        <span className={`perm-status ${part.status}`}>{(part.audial ? (part.audial.usesAll ? ALL_DONE : OFFER_DONE) : DONE)[part.status]}</span>
        <span className="perm-what">{what}</span>
        {detail && !part.audial && <span className="perm-inline">{detail}</span>}
      </div>
    );
  }
  if (part.audial) {
    const words = offerWords(part.audial.remaining, part.audial.usesAll === true);
    return (
      <div className="perm audial-offer" data-testid="audial-offer" role="group" aria-label={part.audial.line}>
        <div className="perm-head">
          <span className="perm-icon" aria-hidden><Logo size={16} /></span>
          <div className="perm-text">
            <b className="perm-what">{part.audial.line}</b>
            <span className="perm-ask">{words.ask}</span>
          </div>
        </div>
        <div className="perm-actions">
          <button className="btn-run" disabled={sent} onClick={() => answer("once")}>{words.run}</button>
          <button className="btn-quiet" onClick={() => void window.audial.openExternal(siteLink("/tools", "audial-offer"))}>See tools</button>
          <button className="btn-quiet" disabled={sent} onClick={() => answer("deny")}>Do it without Audial</button>
        </div>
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
      {part.credits && <span className="perm-ask" data-testid="perm-credits">{CREDITS_LINE}</span>}
      <div className="perm-actions">
        <button className="btn-run" disabled={sent} onClick={() => answer("once")}>Allow once</button>
        {part.canAlways && <button className="btn-quiet" disabled={sent} onClick={() => answer("always")}
          title="Don't ask again for this until the assistant restarts">Always allow</button>}
        <button className="btn-quiet" disabled={sent} onClick={() => answer("deny")}>Deny</button>
      </div>
    </div>
  );
});
