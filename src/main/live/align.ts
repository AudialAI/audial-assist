// What the "Align MIDI to audio" picker offers: the MIDI clip selected in Live's arrangement, and the audio tracks
// near it that play under it. Reads only (context.get, one batch of track.info, clip.info); in a set of hundreds of
// tracks it looks at the 30 on each side of the MIDI track.
import type { AlignAudio, AlignCandidates, AlignMidi } from "../../shared/types";
type Call = (op: string, args?: object) => Promise<any>;

const NEAR = 30;
export const SELECT_FIRST = "Select the MIDI clip in Live's arrangement first";
const none = (reason: string): AlignCandidates => ({ midi: null, reason, audio: [] });

export async function alignCandidates(call: Call): Promise<AlignCandidates> {
  const ctx = await call("context.get");
  const c = ctx?.detail_clip;
  if (!c || !c.is_midi || typeof c.start !== "number" || typeof c.track !== "number") return none(SELECT_FIRST);
  if (typeof c.track_ref !== "number") return none("Update the Audial control surface in Live, then try again");
  const mi: number = c.track;
  const lo = Math.max(0, mi - NEAR);
  const idx: number[] = [];
  for (let i = lo; i <= mi + NEAR; i++) idx.push(i);
  // The MIDI track too (its clip's ref and end), in the same batch as its neighbours.
  const r = await call("batch", { steps: idx.map((i) => ({ id: i, op: "track.info", args: { track: i, include: ["clips"] }, optional: true })), stop_on_error: false });
  const rows: Record<string, any> = r?.steps ?? {};
  const own = (rows[String(mi)]?.arrangement_clips ?? []).find((x: any) => Math.abs(x.start - c.start) < 1e-6);
  if (!own) return none(SELECT_FIRST);
  const info = await call("clip.info", { clip: { $obj: own.ref } });
  if (!info?.is_midi_clip || !info?.is_arrangement_clip) return none(SELECT_FIRST);
  const start = Number(info.start_time), end = Number(info.end_time);
  const audio: (AlignAudio & { d: number })[] = [];
  for (const i of idx) {
    const t = rows[String(i)];
    if (i === mi || !t || t.kind !== "audio" || typeof t.ref !== "number") continue;
    const under = (t.arrangement_clips ?? []).some((x: any) => Math.min(x.end, end) - Math.max(x.start, start) > 1e-9);
    if (under) audio.push({ ref: `#${t.ref}`, name: t.name, above: i < mi, d: Math.abs(i - mi) });
  }
  // The track right above first, then up the set; then the ones below, nearest first.
  audio.sort((a, b) => Number(b.above) - Number(a.above) || a.d - b.d);
  return {
    midi: { clip: c.name || info.name || "", track: `#${c.track_ref}`, trackName: c.track_name || "", ref: c.track_ref, start },
    audio: audio.map(({ ref, name, above }) => ({ ref, name, above })),
  };
}

export { alignRequest } from "../../shared/align";

/**
 * Runs `fn` for each caller but never two at once. A call that arrives while one is running waits for it and then
 * shares ONE more run with every other call that arrived meanwhile (it must see the newest selection, so it can't
 * reuse the run already in flight). A burst of N calls is at most two runs.
 */
export function coalesced<T>(fn: () => Promise<T>): () => Promise<T> {
  let running: Promise<unknown> | null = null;
  let next: Promise<T> | null = null;
  const start = (): Promise<T> => {
    const p = fn().finally(() => { if (running === p) running = null; });
    running = p;
    return p;
  };
  return () => {
    if (!running) return start();
    if (!next) {
      next = running.then(() => undefined, () => undefined).then(() => { next = null; return start(); });
    }
    return next;
  };
}
