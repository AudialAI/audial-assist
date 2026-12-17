import { expect, test } from "vitest";
import { actionsFor, kindOf, type Attached } from "../../src/shared/attach";

const a = (path: string): Attached => ({ path, kind: kindOf(path, false) });
const ids = (files: Attached[]) => actionsFor(files).map((x) => x.id);

test("file kinds by extension, and folders", () => {
  expect(["x.WAV", "x.aiff", "x.flac", "x.mp3", "x.m4a", "x.ogg"].map((p) => kindOf(p, false))).toEqual(Array(6).fill("audio"));
  expect(kindOf("riff.mid", false)).toBe("midi");
  expect(kindOf("riff.MIDI", false)).toBe("midi");
  expect(kindOf("mixer.png", false)).toBe("image");
  expect(kindOf("ref.jpeg", false)).toBe("image");
  expect(kindOf("Samples", true)).toBe("folder");
  expect(kindOf("lyrics.txt", false)).toBe("other");
  expect(kindOf("Pad.adv", false)).toBe("other");
});

test("one audio file: the Audial tools, importing, or just adding it to the message", () => {
  const files = [a("/Users/maya/Downloads/vocal take.wav")];
  expect(ids(files)).toEqual(["add", "stems", "resynth", "midi", "analyse", "import"]);
  const by = Object.fromEntries(actionsFor(files).map((x) => [x.id, x]));
  expect(by.add).toMatchObject({ label: "Add to my message", audial: false, prompt: '"/Users/maya/Downloads/vocal take.wav" ' });
  expect(by.stems).toMatchObject({ audial: true,
    prompt: 'Split "/Users/maya/Downloads/vocal take.wav" into stems with Audial and put each stem on its own new audio track.' });
  expect(by.import).toMatchObject({ audial: false, prompt: 'Import "/Users/maya/Downloads/vocal take.wav" onto a new audio track at bar 1.' });
});

test("several audio files: the same tools, for each", () => {
  const files = [a("/a/kick.wav"), a("/a/snare.wav"), a("/a/hat.wav")];
  expect(ids(files)).toEqual(["add", "stems", "resynth", "midi", "analyse", "import"]);
  const by = Object.fromEntries(actionsFor(files).map((x) => [x.id, x]));
  expect(by.add.prompt).toBe('"/a/kick.wav" "/a/snare.wav" "/a/hat.wav" ');
  expect(by.import.label).toBe("Import onto new tracks");
  expect(by.import.prompt).toBe('Import each of these onto its own new audio track at bar 1: "/a/kick.wav", "/a/snare.wav", "/a/hat.wav".');
  expect(by.stems.prompt).toBe('Split each of these into stems with Audial and put each stem on its own new audio track: "/a/kick.wav", "/a/snare.wav", "/a/hat.wav".');
});

test("two audio files can also change the voice: one is the recording, the other the voice, and the user says which", () => {
  const files = [a("/Users/maya/Downloads/verse take.wav"), a("C:\\Voices\\Ana.m4a")];
  expect(ids(files)).toEqual(["add", "stems", "resynth", "midi", "analyse", "voice", "import"]);
  const voice = actionsFor(files).find((x) => x.id === "voice")!;
  expect(voice).toMatchObject({ label: "Change the voice", audial: true });
  expect(voice.choices?.map((c) => c.label)).toEqual(["Voice: verse take.wav", "Voice: Ana.m4a"]);
  expect(voice.choices?.map((c) => c.prompt)).toEqual([
    'Change the voice of "C:\\Voices\\Ana.m4a" to the voice in "/Users/maya/Downloads/verse take.wav" with Audial Vocal to Vocal, and import the result onto a new audio track at bar 1.',
    'Change the voice of "/Users/maya/Downloads/verse take.wav" to the voice in "C:\\Voices\\Ana.m4a" with Audial Vocal to Vocal, and import the result onto a new audio track at bar 1.',
  ]);
  // The request never confirms the voice on the user's behalf: the assistant asks for that before it runs.
  for (const c of voice.choices!) expect(c.prompt).not.toMatch(/permission|consent/i);
  // Only for exactly two audio files.
  expect(ids([a("/a/take.wav")])).not.toContain("voice");
  expect(ids([a("/a/take.wav"), a("/a/voice.wav"), a("/a/other.wav")])).not.toContain("voice");
  expect(ids([a("/a/take.wav"), a("/a/riff.mid")])).not.toContain("voice");
});

test("MIDI files import onto MIDI tracks; audio and MIDI together import each to its kind of track", () => {
  expect(ids([a("/m/riff.mid")])).toEqual(["add", "import"]);
  expect(actionsFor([a("/m/riff.mid")])[1].prompt).toBe('Import "/m/riff.mid" onto a new MIDI track at bar 1.');
  const mixed = actionsFor([a("/m/riff.mid"), a("/m/pad.wav")]);
  expect(mixed.map((x) => x.id)).toEqual(["add", "import"]);
  expect(mixed[1].prompt).toBe('Import each of these onto its own new track at bar 1 (MIDI files on MIDI tracks, audio on audio tracks): "/m/riff.mid", "/m/pad.wav".');
});

test("images, folders and anything else go into the message for the assistant to use", () => {
  expect(ids([a("/s/mixer.png")])).toEqual(["add"]);
  expect(ids([{ path: "/s/Samples", kind: "folder" }])).toEqual(["add"]);
  expect(ids([a("/s/pad.wav"), a("/s/mixer.png")])).toEqual(["add"]);
  expect(ids([])).toEqual([]);
});

test("a synth preset asks which synth: Vital or Serum 2, each with its own request", () => {
  const one = actionsFor([a("/a/pad.wav")]).find((x) => x.id === "resynth")!;
  expect(one.label).toBe("Make a synth preset (Resynth)");
  expect(one.choices?.map((c) => c.label)).toEqual(["Vital", "Serum 2"]);
  expect(one.choices?.map((c) => c.prompt)).toEqual([
    'Use Audial Resynth on "/a/pad.wav" to make a Vital preset, and load it in Vital on a new MIDI track.',
    'Use Audial Resynth on "/a/pad.wav" to make a Serum 2 preset, and load it in Serum 2 on a new MIDI track.',
  ]);
  const two = actionsFor([a("/a/pad.wav"), a("/a/lead.wav")]).find((x) => x.id === "resynth")!;
  expect(two.choices?.[1].prompt).toBe(
    'Use Audial Resynth on each of these to make a Serum 2 preset, and load each in Serum 2 on its own new MIDI track: "/a/pad.wav", "/a/lead.wav".');
  // Only the synth preset asks (and, for two files, which one is the voice).
  expect(actionsFor([a("/a/pad.wav")]).filter((x) => x.choices).map((x) => x.id)).toEqual(["resynth"]);
  expect(actionsFor([a("/a/pad.wav"), a("/a/lead.wav")]).filter((x) => x.choices).map((x) => x.id)).toEqual(["resynth", "voice"]);
});

test("a Windows path goes into the prompt as it is, its backslashes not doubled", async () => {
  const { actionsFor, quotePath } = await import("../../src/shared/attach");
  const p = "C:\\Users\\Ana\\Downloads\\kick #1.wav";
  expect(quotePath(p)).toBe(`"${p}"`);
  expect(actionsFor([{ path: p, kind: "audio" }])[0].prompt).toBe(`"${p}" `);
  // A quote or a control character still gets JSON's escaping (a macOS name may hold a quote).
  expect(quotePath('/Users/z/Maya\'s "Mix".wav')).toBe(JSON.stringify('/Users/z/Maya\'s "Mix".wav'));
  expect(quotePath("/Users/z/a.wav")).toBe('"/Users/z/a.wav"');
});
