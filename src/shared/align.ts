import type { AlignAudio, AlignMidi } from "./types";

/** A beat as the request writes it: up to 3 decimals, trailing zeros trimmed. */
export function beatText(b: number): string {
  const v = Number(b.toFixed(3));
  return String(Object.is(v, -0) ? 0 : v);
}

/**
 * The request the picker puts in the message box. It names the clip by its track and where it starts (the tool
 * takes {"track": "#id", "beat": start}), and by its name when it has one.
 */
export function alignRequest(m: AlignMidi, a: AlignAudio): string {
  const clip = m.clip ? `the MIDI clip "${m.clip}"` : "the MIDI clip";
  return `Align ${clip} at beat ${beatText(m.start)} on track ${m.track} "${m.trackName}" to the audio on track ${a.ref} "${a.name}".`;
}
