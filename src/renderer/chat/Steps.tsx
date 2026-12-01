// Commands in a row show as one tile: the newest. Each new one rolls up from below to take the previous one's place.
// "See more" above the tile shows every step (with the thoughts and answered questions between them); "See less"
// folds them again. The button stays under the pointer, and the chat stops following the reply while it's open.
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ChatPart } from "../../shared/chat";
import { ToolRow } from "./ToolRow";

type Tool = Extract<ChatPart, { kind: "tool" }>;

/** As long as the roll in styles.css (.roll-in / .roll-out). */
const ROLL_MS = 260;

/** The chat's "is the reader at the bottom?" check, run again once a stack has opened or folded under the pointer. */
export const ScrollSettle = createContext<() => void>(() => {});

const stillPlease = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

export function Steps({ parts, renderPart }: { parts: ChatPart[]; renderPart: (p: ChatPart) => ReactNode }) {
  const tools = parts.filter((p): p is Tool => p.kind === "tool");
  const latest = tools[tools.length - 1];
  const folds = tools.length >= 2; // one command has nothing to fold
  const [open, setOpen] = useState(false);
  const [roll, setRoll] = useState<{ out: string; in: string } | null>(null);
  const shown = useRef(latest?.id);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // A new command while folded: the one showing rolls up and out as the new one rolls up from below.
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = latest?.id;
    if (!latest || !before || before === latest.id || open || stillPlease()) return;
    setRoll({ out: before, in: latest.id });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setRoll(null), ROLL_MS);
  }, [latest?.id, open]);
  useEffect(() => () => clearTimeout(timer.current), []);

  // See more / See less keep the button where the pointer is, then let the chat decide whether it still follows.
  const settle = useContext(ScrollSettle);
  const button = useRef<HTMLButtonElement>(null);
  const anchor = useRef<number | null>(null);
  const toggle = () => {
    anchor.current = button.current?.getBoundingClientRect().top ?? null;
    setRoll(null);
    setOpen(!open);
  };
  useLayoutEffect(() => {
    const top = anchor.current;
    anchor.current = null;
    const b = button.current;
    if (top === null || !b) return;
    const scroller = b.closest<HTMLElement>(".transcript");
    if (scroller) scroller.scrollTop += b.getBoundingClientRect().top - top;
    settle();
  }, [open, settle]);

  const leaving = roll && roll.in === latest?.id ? tools.find((t) => t.id === roll.out) : undefined;
  return (
    <div className="steps" data-testid="steps">
      {folds && (
        <button ref={button} className="steps-more" aria-expanded={open} onClick={toggle}
          title={open ? "Fold these steps" : `Show all ${parts.length} steps`}>
          {open ? "See less" : "See more"}
        </button>
      )}
      {!folds || open ? parts.map((p) => <Fragment key={`${p.kind}:${p.id}`}>{renderPart(p)}</Fragment>) : (
        <div className="steps-roll">
          {leaving && (
            <div key={leaving.id} className="roll-out" data-step="leaving" aria-hidden inert>
              <ToolRow part={leaving} />
            </div>
          )}
          <div key={latest.id} className={leaving ? "roll-in" : undefined} data-step="current">
            <ToolRow part={latest} />
          </div>
        </div>
      )}
    </div>
  );
}
