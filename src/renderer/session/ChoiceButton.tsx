// A button whose request depends on a choice (which synth): a click turns it into the choices, side by side, the
// first one focused. Picking one puts its request in; Escape or a click elsewhere goes back to the button.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Choice } from "../../shared/attach";

export function ChoiceButton({ label, choices, onPick, className = "btn-quiet", title, children }: {
  /** What the button says, and what the choices are for (their group's name). */
  label: string;
  choices: Choice[];
  onPick: (prompt: string) => void;
  className?: string;
  title?: string;
  /** The button's content when it isn't just the label (a suggestion card). */
  children?: ReactNode;
}) {
  const [choosing, setChoosing] = useState(false);
  const group = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const back = useRef(false); // Escape: the keyboard goes back to the button

  useEffect(() => {
    if (choosing) group.current?.querySelector("button")?.focus();
    else if (back.current) { back.current = false; button.current?.focus(); }
  }, [choosing]);
  useEffect(() => {
    if (!choosing) return;
    const away = (e: MouseEvent) => { if (!group.current?.contains(e.target as Node)) setChoosing(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [choosing]);

  if (!choosing) {
    return (
      <button ref={button} className={className} title={title} aria-haspopup="true" onClick={() => setChoosing(true)}>
        {children ?? label}
      </button>
    );
  }
  return (
    <span ref={group} className="choice" role="group" aria-label={`${label}: which one?`}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); back.current = true; setChoosing(false); } }}>
      {choices.map((c) => (
        <button key={c.id} className={className} title={c.prompt} onClick={() => { setChoosing(false); onPick(c.prompt); }}>
          {c.label}
        </button>
      ))}
    </span>
  );
}
