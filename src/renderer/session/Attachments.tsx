// Files for the assistant: dropped anywhere on the window, or picked with Add files…. A strip above the terminal
// lists them with what can be done (by kind); each choice puts a request in the prompt, and the user presses Enter.
import { useEffect, useState } from "react";
import { actionsFor, type Attached } from "../../shared/attach";
import { ChoiceButton } from "./ChoiceButton";
import type { AudialStatus } from "../../shared/types";
import { Icon } from "../icons/Icon";
import type { IconName } from "../icons/paths";

const name = (p: string) => p.split(/[\\/]/).pop() || p;
const ICON: Record<Attached["kind"], IconName> = { audio: "music", midi: "piano", image: "image", folder: "folder", other: "fileText" };

/** Files dragged over the window: shows the drop overlay while dragging, and hands the dropped paths on. */
export function useFileDrop(onFiles: (paths: string[]) => void): boolean {
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const enter = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; setDragging(true); };
    const over = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; };
    const leave = (e: DragEvent) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) setDragging(false); };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); // never let the window navigate to the file
      depth = 0;
      setDragging(false);
      const paths = Array.from(e.dataTransfer?.files ?? []).map((f) => window.audial.pathForFile(f)).filter(Boolean);
      if (paths.length) onFiles(paths);
    };
    // Capture phase: the terminal handles drag events itself and would otherwise take them.
    window.addEventListener("dragenter", enter, true);
    window.addEventListener("dragover", over, true);
    window.addEventListener("dragleave", leave, true);
    window.addEventListener("drop", drop, true);
    return () => {
      window.removeEventListener("dragenter", enter, true);
      window.removeEventListener("dragover", over, true);
      window.removeEventListener("dragleave", leave, true);
      window.removeEventListener("drop", drop, true);
    };
  }, [onFiles]);
  return dragging;
}

export function DropOverlay() {
  return (
    <div className="drop-overlay" aria-hidden>
      <div>
        <b>Drop files for the assistant</b>
        <span className="muted small">Audio, MIDI, images, folders. You choose what happens next.</span>
      </div>
    </div>
  );
}

export function Attachments({ files, setFiles, audial, paste, signIn }: {
  files: Attached[]; setFiles: (f: Attached[]) => void; audial: AudialStatus; paste: (t: string) => void; signIn: () => void;
}) {
  useEffect(() => {
    if (!files.length) return;
    // Capture phase, and stopped there: the terminal would otherwise send Esc to the assistant (interrupting it).
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setFiles([]);
    };
    window.addEventListener("keydown", esc, true);
    return () => window.removeEventListener("keydown", esc, true);
  }, [files, setFiles]);
  if (!files.length) return null;
  const actions = actionsFor(files);
  const locked = actions.some((a) => a.audial) && !audial.signedIn;
  return (
    <div className="attachments" data-testid="attachments">
      <div className="chips">
        {files.map((f) => (
          <span className="chip small" key={f.path} title={f.path}>
            <Icon name={ICON[f.kind]} size={14} /> {name(f.path)}
            <button className="link" aria-label={`Remove ${name(f.path)}`} onClick={() => setFiles(files.filter((x) => x.path !== f.path))}><Icon name="x" size={12} /></button>
          </span>
        ))}
      </div>
      <div className="choices">
        {actions.map((a) => {
          const lock = a.audial && !audial.signedIn;
          if (a.choices && !lock) {
            return <ChoiceButton key={a.id} label={a.label} choices={a.choices} title={a.prompt}
              onPick={(p) => { paste(p); setFiles([]); }} />;
          }
          return (
            <button key={a.id} className={a.id === "add" ? "btn-run" : "btn-quiet"} title={lock ? "Needs an Audial sign-in" : a.prompt}
              onClick={() => { if (lock) signIn(); else { paste(a.prompt); setFiles([]); } }}>
              {lock && <Icon name="lock" size={13} title="Needs an Audial sign-in" />}{a.label}
            </button>
          );
        })}
        <button className="link" onClick={() => setFiles([])}>Cancel</button>
      </div>
      {locked && <div className="muted small">Audial's tools need an Audial sign-in. Adding files to your message and importing are free.</div>}
    </div>
  );
}
