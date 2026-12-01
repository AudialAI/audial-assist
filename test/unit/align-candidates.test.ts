import { expect, test } from "vitest";
import { alignCandidates, alignRequest } from "../../src/main/live/align";

type Track = { kind: "audio" | "midi" | "group"; name: string; ref: number; clips: [number, number][] };

/** A fake Live: tracks by index, the selected detail clip, and clip.info for the MIDI clip on track `mi`. */
function fake(tracks: Track[], mi: number, clip: any, info: any = {}) {
  const calls: { op: string; args: any }[] = [];
  const trackInfo = (i: number): any => {
    const t = tracks[i];
    if (!t) return null; // past the end of the set (a batch step that failed)
    return { ref: t.ref, name: t.name, kind: t.kind, index: i,
      arrangement_clips: t.clips.map(([start, end], j) => ({ index: j, ref: t.ref * 100 + j, name: "c", start, end })) };
  };
  const call = async (op: string, args: any = {}) => {
    calls.push({ op, args });
    if (op === "context.get") return { detail_clip: clip };
    if (op === "batch") return { steps: Object.fromEntries(args.steps.map((s: any) => [String(s.id), trackInfo(s.args.track)])) };
    if (op === "track.info") return trackInfo(args.track);
    if (op === "clip.info") return { name: clip.name, is_midi_clip: true, is_arrangement_clip: true, start_time: tracks[mi].clips[0][0], end_time: tracks[mi].clips[0][1], ...info };
    throw new Error("unexpected " + op);
  };
  return { call, calls };
}

const midiClip = (mi: number, start = 8, length = 16) => ({ track: mi, track_ref: 1000 + mi, track_name: "Bass MIDI", slot: null, start, name: "Bass Manual", length, is_midi: true });
const set = (n: number, audioAt: number[], mi: number): Track[] =>
  Array.from({ length: n }, (_, i) => i === mi
    ? { kind: "midi", name: "Bass MIDI", ref: 1000 + i, clips: [[8, 24]] }
    : { kind: audioAt.includes(i) ? "audio" : "midi", name: `T${i}`, ref: 1000 + i, clips: audioAt.includes(i) ? [[0, 64]] : [[0, 64]] });

test("audio tracks come above first (nearest first), then below by distance", async () => {
  const tracks = set(10, [1, 4, 5, 7, 9], 6);
  const { call } = fake(tracks, 6, midiClip(6));
  const r = await alignCandidates(call);
  expect(r.midi).toEqual({ clip: "Bass Manual", track: "#1006", trackName: "Bass MIDI", ref: 1006, start: 8 });
  expect(r.audio.map((a) => a.name)).toEqual(["T5", "T4", "T1", "T7", "T9"]);
  expect(r.audio.map((a) => a.above)).toEqual([true, true, true, false, false]);
  expect(r.audio[0]).toEqual({ ref: "#1005", name: "T5", above: true });
});

test("only tracks within 30 of the MIDI track are looked at, in one batch", async () => {
  const tracks = set(840, [100, 395, 420, 600], 400);
  const { call, calls } = fake(tracks, 400, midiClip(400));
  tracks[400].clips = [[8, 24]];
  const r = await alignCandidates(call);
  expect(r.audio.map((a) => a.name)).toEqual(["T395", "T420"]);
  const b = calls.filter((c) => c.op === "batch");
  expect(b).toHaveLength(1);
  const idx = b[0].args.steps.map((s: any) => s.args.track);
  expect(Math.min(...idx)).toBe(370);
  expect(Math.max(...idx)).toBe(430);
  expect(calls.length).toBeLessThanOrEqual(4);
});

test("an audio clip must overlap the MIDI clip's span", async () => {
  const tracks = set(6, [1, 2], 4);
  tracks[1].clips = [[100, 200]]; // later than the MIDI clip
  tracks[2].clips = [[0, 8]];     // ends exactly where the MIDI clip starts
  const { call } = fake(tracks, 4, midiClip(4));
  const r = await alignCandidates(call);
  expect(r.midi).not.toBeNull();
  expect(r.audio).toEqual([]);
});

test("nothing selected, an audio clip, or a session clip: select the MIDI clip first", async () => {
  const reason = "Select the MIDI clip in Live's arrangement first";
  for (const clip of [null, { ...midiClip(2), is_midi: false }, { ...midiClip(2), start: null, slot: 3 }]) {
    const { call } = fake(set(4, [1], 2), 2, clip);
    expect(await alignCandidates(call)).toEqual({ midi: null, reason, audio: [] });
  }
});

test("a clip.info that says it isn't an arrangement MIDI clip gives the same reason", async () => {
  const { call } = fake(set(4, [1], 2), 2, midiClip(2), { is_arrangement_clip: false });
  expect((await alignCandidates(call)).reason).toBe("Select the MIDI clip in Live's arrangement first");
});

test("the request names the clip, where it starts, and both tracks by id", () => {
  const audio = { ref: "#36393", name: "Bass Stem", above: true };
  const midi = { clip: "Bass Manual", track: "#36394", trackName: "Bass", ref: 36394, start: 8 };
  expect(alignRequest(midi, audio))
    .toBe('Align the MIDI clip "Bass Manual" at beat 8 on track #36394 "Bass" to the audio on track #36393 "Bass Stem".');
  // The start to 3 decimals, trailing zeros trimmed.
  const at = (start: number) => alignRequest({ ...midi, start }, audio).match(/at beat (\S+) on/)![1];
  expect([8.12345, 16.5, 0, 4.100000001, 31.9996, 2.25].map(at)).toEqual(["8.123", "16.5", "0", "4.1", "32", "2.25"]);
});

test("a clip without a name is named by where it starts, not given one", () => {
  expect(alignRequest({ clip: "", track: "#36394", trackName: "Bass", ref: 36394, start: 16.5 }, { ref: "#36393", name: "Bass Stem", above: true }))
    .toBe('Align the MIDI clip at beat 16.5 on track #36394 "Bass" to the audio on track #36393 "Bass Stem".');
});

test("the picker's MIDI clip has no made-up name when Live's has none, and carries the clip's start", async () => {
  const tracks = set(4, [1], 2);
  tracks[2].clips = [[8.5, 24]];
  const { call } = fake(tracks, 2, { ...midiClip(2, 8.5), name: "" }, { name: "" });
  const r = await alignCandidates(call);
  expect(r.midi).toEqual({ clip: "", track: "#1002", trackName: "Bass MIDI", ref: 1002, start: 8.5 });
});

test("a burst of calls shares at most two runs, and the last caller gets a run that started after it called", async () => {
  const { coalesced } = await import("../../src/main/live/align");
  let runs = 0, gen = 0;
  const gates: (() => void)[] = [];
  const run = coalesced(async () => { runs++; const seen = ++gen; await new Promise<void>((r) => gates.push(r)); return seen; });
  const first = run();
  const burst = [run(), run(), run(), run()];
  gates[0]();
  await first;
  await new Promise((r) => setTimeout(r, 0));
  gates[1]();
  expect(await Promise.all(burst)).toEqual([2, 2, 2, 2]);
  expect(runs).toBe(2);
  // Idle again: the next call runs at once.
  const again = run();
  gates[2]();
  expect(await again).toBe(3);
});

test("a failed run doesn't stop the waiting call from running", async () => {
  const { coalesced } = await import("../../src/main/live/align");
  let n = 0;
  const run = coalesced(async () => { if (++n === 1) throw new Error("boom"); return n; });
  const a = run().catch((e) => e.message);
  const b = run();
  expect(await a).toBe("boom");
  expect(await b).toBe(2);
});
