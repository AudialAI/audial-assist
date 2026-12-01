// How far along a playing tool is, from Live's position (beats) in the state events.
import type { LiveState, PlayRange } from "./types";

export interface PlayProgress { fraction: number; secondsLeft: number | null; label: string }

export function playProgress(range: PlayRange | null | undefined, live: LiveState): PlayProgress | null {
  if (!range) return null;
  const [n, d] = live.signature ?? [4, 4];
  const bpb = (n * 4) / d;
  const toBeat = (x: number) => (range.unit === "bar" ? (x - 1) * bpb : x);
  const start = toBeat(range.start);
  const end = toBeat(range.end);
  if (!(end > start)) return null;
  const pos = live.playing && typeof live.position === "number" ? Math.max(live.position, start) : start;
  const fraction = Math.min(1, (pos - start) / (end - start));
  const secondsLeft = typeof live.tempo === "number" && live.tempo > 0 ? (Math.max(0, end - pos) * 60) / live.tempo : null;
  const bar = (beat: number) => String(Number((beat / bpb + 1).toFixed(2)));
  return { fraction, secondsLeft, label: `bars ${bar(start)}–${bar(end)}` };
}

/** Seconds as m:ss (rounded first, so 59.6 s is 1:00, not 0:60). */
export function playClock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
