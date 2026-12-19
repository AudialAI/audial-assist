"""Where a stretch of song time is in an audio file.

For placing part of a file in the arrangement (a stem lined up with the clip it was split from, or a file started
partway in and stopped at a bar) and for exporting some bars of a clip. Seconds are in the file as ffmpeg and
soundfile decode it (analysis time, see align/timemap.py), so `audio_io.cut` cuts exactly the audio Live plays there.
"""
from __future__ import annotations

import math
import os
from dataclasses import dataclass, field

from audial_live.align import livepad
from audial_live.align.timemap import ClipTime

EPS = 1e-6


@dataclass
class Span:
    start: float  # song beats
    end: float
    secs: tuple[float, float]  # seconds in the file
    warped: bool
    # warp markers for a clip of just this span: [[clip beat, seconds from secs[0]], ...] at the start, every bar
    # line inside and the end ([] when the span plays at the file's own speed)
    markers: list[list[float]] = field(default_factory=list)

    @property
    def seconds(self) -> float:
        return self.secs[1] - self.secs[0]

    @property
    def bpm(self) -> float:
        """The span's own tempo in the file (the set tempo unless the clip is warped)."""
        return (self.end - self.start) * 60.0 / self.seconds


def clip_time(info: dict, tempo: float) -> ClipTime:
    """ClipTime of an arrangement audio clip from clip.info (with warp_markers)."""
    path = info.get("file_path") or ""
    pad = livepad.pad_for(path)[0] if path and os.path.isfile(path) else 0.0
    return ClipTime.from_info(info, tempo, pad)


def _bar_lines(a: float, b: float, beats_per_bar: float) -> list[float]:
    k = math.floor(a / beats_per_bar + EPS) + 1
    out = []
    while k * beats_per_bar < b - EPS:
        out.append(k * beats_per_bar)
        k += 1
    return out


def span_of_clip(info: dict, tempo: float, beats_per_bar: float, start: float | None = None,
                 end: float | None = None) -> Span:
    """Song beats [start, end) of an arrangement audio clip (default: the whole clip) → seconds in its file.

    Raises ValueError for a clip that loops, a range outside the clip, or an empty range."""
    ct = clip_time(info, tempo)
    if ct.repeats:
        raise ValueError("it loops, so the same audio repeats and a beat has no single place in the file")
    a = ct.start_time if start is None else float(start)
    b = ct.end_time if end is None else float(end)
    if b <= a + EPS:
        raise ValueError("the end comes before the start")
    if a < ct.start_time - 1e-4 or b > ct.end_time + 1e-4:
        raise ValueError(f"it only covers beats {ct.start_time:g}–{ct.end_time:g}")
    a, b = max(a, ct.start_time), min(b, ct.end_time)
    s0, s1 = ct.to_analysis(a), ct.to_analysis(b)
    if s0 is None or s1 is None or s1 <= s0:
        raise ValueError("Live's timing for it doesn't give a stretch of the file")
    markers = []
    if ct.warped:
        for p in [a, *_bar_lines(a, b, beats_per_bar), b]:
            markers.append([round(p - a, 6), round(float(ct.to_analysis(p)) - s0, 6)])
    return Span(a, b, (s0, s1), ct.warped, markers)


def span_of_file(tempo: float, start: float, end: float | None, from_seconds: float, file_seconds: float | None) -> Span:
    """A file placed at song beat `start` playing at its own speed from `from_seconds`, stopping at `end` (default:
    the end of the file)."""
    if from_seconds < 0:
        raise ValueError("from_seconds can't be negative")
    if end is None:
        if file_seconds is None:
            raise ValueError("the file's length can't be read, so give end_bar")
        secs = file_seconds - from_seconds
        if secs <= EPS:
            raise ValueError(f"the file is only {file_seconds:g} s long")
        end = start + secs * tempo / 60.0
    if end <= start + EPS:
        raise ValueError("the end comes before the start")
    return Span(float(start), float(end), (from_seconds, from_seconds + (end - start) * 60.0 / tempo), False)
