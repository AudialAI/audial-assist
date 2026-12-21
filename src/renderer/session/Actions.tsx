// Quick actions and Add files…: each puts a request in the message box (chat) or the agent's prompt (terminal); the
// user presses Enter. Add files… is the terminal's: in the chat, the message box has its own attach button.
import { synthChoices, type Attached, type Choice } from "../../shared/attach";
import { useState } from "react";
import { alignRequest } from "../../shared/align";
import type { QuickActionId } from "../../shared/telemetry";
import type { AudialStatus, LiveState } from "../../shared/types";
import { AlignPicker } from "./AlignPicker";
import { ChoiceButton } from "./ChoiceButton";
import { Icon } from "../icons/Icon";

/** id: the panel's quick actions, for usage data (the chat's starter suggestions have none of their own). */
export interface Quick { id?: QuickActionId; label: string; audial: boolean; prompt: string; choices?: Choice[] }

export const QUICK: Quick[] = [
  { id: "split_stems", label: "Split stems", audial: true, prompt: "Split the audio of the selected clip into stems with Audial and put each stem on its own new audio track." },
  { id: "synth_preset", label: "Make a synth preset", audial: true, prompt: "Make a Vital or Serum 2 preset with Audial Resynth from the selected audio clip.",
    choices: synthChoices((s) => `Make a ${s} preset with Audial Resynth from the selected audio clip, and load it in ${s} on a new MIDI track.`) },
  { id: "add_vocals", label: "Add vocals to this clip", audial: true, prompt: "Add vocals over the selected clip with Audial Add Vocals. Ask me for the lyrics and the voice and style." },
  { id: "align", label: "Align MIDI to audio", audial: false, prompt: "Line up a MIDI clip with the recording it was made from." },
  { id: "mix_check", label: "Mix check", audial: false, prompt: "Run a mix check on bars 1–9 and suggest up to three fixes." },
  { id: "export", label: "Export", audial: false, prompt: "Export a master and stems for the whole arrangement into the exports folder." },
];

const ALIGN = "Align MIDI to audio";

export function QuickActions({ audial, paste, signIn, live }: { audial: AudialStatus; paste: (t: string) => void; signIn: () => void; live: LiveState }) {
  const [aligning, setAligning] = useState(false);
  // Which quick action was used (by its id) goes with usage data, if the user shares; its text never does.
  const use = (id: QuickActionId | undefined, text: string) => { if (id) window.audial.usageQuickAction(id); paste(text); };
  return (
    <div className="quick">
      {QUICK.map((a) => a.label === ALIGN
        ? <button key={a.label} className="btn-quiet" aria-expanded={aligning} title={a.prompt} onClick={() => setAligning((v) => !v)}>{a.label}</button>
        : a.choices && !(a.audial && !audial.signedIn)
        ? <ChoiceButton key={a.label} label={a.label} choices={a.choices} onPick={(t) => use(a.id, t)} title={a.prompt} />
        : (
          <button key={a.label} className="btn-quiet" onClick={() => (a.audial && !audial.signedIn ? signIn() : use(a.id, a.prompt))}
            title={a.audial && !audial.signedIn ? "Needs an Audial sign-in" : a.prompt}>
            {a.audial && !audial.signedIn && <Icon name="lock" size={13} title="Needs an Audial sign-in" />}{a.label}
          </button>
        ))}
      {aligning && <AlignPicker live={live} request={alignRequest} onClose={(text) => { setAligning(false); if (text) use("align", text); }} />}
    </div>
  );
}

/** Where the old drop box was: a picker for files, and a reminder that dropping works anywhere. */
export function AddFiles({ onFiles }: { onFiles: (f: Attached[]) => void }) {
  return (
    <div className="drop" data-testid="add-files">
      <button className="btn-quiet" onClick={() => void window.audial.pickFiles().then((f) => { if (f.length) onFiles(f); })}>Add files…</button>
      <span className="muted small">or drop audio, MIDI or images anywhere in this window</span>
    </div>
  );
}
