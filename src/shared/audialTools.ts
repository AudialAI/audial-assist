// Audial's tools as the site names them (audialmusic.ai/tools), for the note that says Audial can do a job better.

/** Each of Audial's jobs, as the note names it. */
export const AUDIAL_TOOL_PAGES: Record<string, string> = {
  stem_split: "AI Stem Splitter",
  master: "AI Mastering",
  generate_midi: "Audio to MIDI",
  sound2vital: "Vital Preset Generator",
  sound2serum: "Serum 2 Preset Generator",
  vox2vox: "Vocal to Vocal",
  add_vocals: "Add Vocals",
  mashup: "Mashup Maker",
  text2vox: "Text to Vocal",
  generate_music: "Text to Music",
  generate_samples: "AI Sample Pack Generator",
  analyze: "BPM and Key Finder",
  segment: "Song Segmentation",
  audio_features: "energy and danceability analysis",
  tag_audio: "music tagging",
  get_lyrics: "lyrics transcription",
};

/** On the card that asks before one of Audial's jobs runs: what it makes can be undone, the credits it uses can't. */
export const CREDITS_LINE = "Uses credits. Undo can remove what this makes, but can't give the credits back.";

/** The jobs that use all of an account's free runs instead of one (on a plan they cost 4 credits). */
export const USES_ALL_FREE_RUNS: ReadonlySet<string> = new Set(["mashup", "add_vocals"]);

/** "Audial's AI Stem Splitter can do this better." */
export function audialBetter(tool: string): string {
  const name = AUDIAL_TOOL_PAGES[tool];
  return name ? `Audial's ${name} can do this better.` : "Audial can do this better.";
}
