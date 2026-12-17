// Files the user drops on the window (or picks with Add files…): what each one is, and what the app offers to do
// with them. Every choice only puts a request in the agent's prompt; the user reads it and presses Enter.
export type FileKind = "audio" | "midi" | "image" | "folder" | "other";
export interface Attached { path: string; kind: FileKind }
/** An action whose request depends on a choice (which synth): its button turns into the choices when clicked. */
export interface Choice { id: string; label: string; prompt: string }
export interface AttachAction { id: string; label: string; audial: boolean; prompt: string; choices?: Choice[] }

/** The synths Audial Resynth makes presets for. */
export const SYNTHS = [{ id: "vital", label: "Vital" }, { id: "serum", label: "Serum 2" }] as const;
export const synthChoices = (request: (synth: string) => string): Choice[] =>
  SYNTHS.map((s) => ({ id: s.id, label: s.label, prompt: request(s.label) }));

const AUDIO = /\.(wav|aif|aiff|flac|mp3|ogg|m4a)$/i;
const MIDI = /\.(mid|midi)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|heic|tiff?)$/i;

export function kindOf(path: string, isDir: boolean): FileKind {
  if (isDir) return "folder";
  if (AUDIO.test(path)) return "audio";
  if (MIDI.test(path)) return "midi";
  if (IMAGE.test(path)) return "image";
  return "other";
}

/** A path in double quotes for a prompt. A Windows path's backslashes stay single (JSON would double them, and the
 * assistant might then use the doubled path); a quote or a control character still gets JSON's escaping. */
export function quotePath(p: string): string {
  return /["\u0000-\u001f]/.test(p) ? JSON.stringify(p) : `"${p}"`;
}
const q = quotePath;
const baseName = (p: string) => p.split(/[\\/]/).pop() || p;

/** Two recordings: which one is the voice is the user's choice. Each choice puts the other one in that voice. The
 * request doesn't confirm the voice for the user: the assistant asks them first. */
function voiceChoices([x, y]: Attached[]): Choice[] {
  return [[x, y], [y, x]].map(([voice, take], i) => ({ id: `voice-${i + 1}`, label: `Voice: ${baseName(voice.path)}`,
    prompt: `Change the voice of ${q(take.path)} to the voice in ${q(voice.path)} with Audial Vocal to Vocal, and import the result onto a new audio track at bar 1.` }));
}

export function actionsFor(files: Attached[]): AttachAction[] {
  if (!files.length) return [];
  const one = files.length === 1;
  const list = files.map((f) => q(f.path)).join(", ");
  // "Add to my message": the paths go into the prompt and the user says what to do ("put this on Vocals at bar 17").
  const out: AttachAction[] = [{ id: "add", label: "Add to my message", audial: false, prompt: files.map((f) => q(f.path)).join(" ") + " " }];
  const all = (k: FileKind) => files.every((f) => f.kind === k);
  if (all("audio")) {
    const p = one ? q(files[0].path) : null;
    out.push(
      { id: "stems", label: "Split stems", audial: true, prompt: p
        ? `Split ${p} into stems with Audial and put each stem on its own new audio track.`
        : `Split each of these into stems with Audial and put each stem on its own new audio track: ${list}.` },
      { id: "resynth", label: "Make a synth preset (Resynth)", audial: true, prompt: p
        ? `Use Audial Resynth on ${p} to make a Vital or Serum 2 preset.`
        : `Use Audial Resynth on each of these to make a Vital or Serum 2 preset: ${list}.`,
        choices: synthChoices((s) => p
          ? `Use Audial Resynth on ${p} to make a ${s} preset, and load it in ${s} on a new MIDI track.`
          : `Use Audial Resynth on each of these to make a ${s} preset, and load each in ${s} on its own new MIDI track: ${list}.`) },
      { id: "midi", label: "Transcribe to MIDI", audial: true, prompt: p
        ? `Transcribe ${p} to MIDI with Audial and put the MIDI on a new track.`
        : `Transcribe each of these to MIDI with Audial and put each on its own new MIDI track: ${list}.` },
      { id: "analyse", label: "Analyse", audial: true, prompt: p
        ? `Analyse ${p} with Audial (tempo, key, sections) and tell me what you find.`
        : `Analyse each of these with Audial (tempo, key, sections) and tell me what you find: ${list}.` },
      ...(files.length === 2 ? [{ id: "voice", label: "Change the voice", audial: true,
        prompt: `Change the voice of one of these to the voice in the other with Audial Vocal to Vocal: ${list}.`,
        choices: voiceChoices(files) }] : []),
      { id: "import", label: one ? "Import to a track" : "Import onto new tracks", audial: false, prompt: p
        ? `Import ${p} onto a new audio track at bar 1.`
        : `Import each of these onto its own new audio track at bar 1: ${list}.` },
    );
  } else if (all("midi")) {
    out.push({ id: "import", label: one ? "Import to a track" : "Import onto new tracks", audial: false, prompt: one
      ? `Import ${q(files[0].path)} onto a new MIDI track at bar 1.`
      : `Import each of these onto its own new MIDI track at bar 1: ${list}.` });
  } else if (files.every((f) => f.kind === "audio" || f.kind === "midi")) {
    out.push({ id: "import", label: "Import onto new tracks", audial: false,
      prompt: `Import each of these onto its own new track at bar 1 (MIDI files on MIDI tracks, audio on audio tracks): ${list}.` });
  }
  return out;
}
