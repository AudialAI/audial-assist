"""Map between song beats and seconds in an audio file (analysis time).

Live seconds = position in the file as Live plays it; analysis seconds = Live seconds - pad (livepad.live_pad).
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

# Unit of a warp marker's "sample" value, as seconds per unit. Live's WarpMarker.sample_time is seconds into the file.
# Task 5 verifies this on real Live; change this one constant if it turns out to be samples (1 / sample_rate).
WARP_SAMPLE_SECONDS = 1.0


def _lin(x, xs: np.ndarray, ys: np.ndarray):
    """Piecewise-linear map xs -> ys, extrapolating beyond the ends with the nearest segment's slope."""
    x = np.asarray(x, dtype=float)
    i = np.clip(np.searchsorted(xs, x, side="right") - 1, 0, len(xs) - 2)
    slope = (ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i])
    return ys[i] + (x - xs[i]) * slope


@dataclass
class ClipTime:
    start_time: float  # song beats
    end_time: float
    start_marker: float  # seconds when unwarped, clip beats when warped
    tempo: float
    pad: float
    warped: bool
    repeats: bool
    marker_beats: np.ndarray = field(default_factory=lambda: np.zeros(0))
    marker_secs: np.ndarray = field(default_factory=lambda: np.zeros(0))

    @classmethod
    def from_info(cls, info: dict, tempo: float, pad: float) -> ClipTime:
        warped = bool(info.get("warping")) and info.get("marker_units", "beats") != "seconds"
        looping = bool(info.get("looping"))
        start, end = float(info["start_time"]), float(info["end_time"])
        repeats = False
        if looping:  # playback runs from the start marker to the loop end before it wraps (as the MIDI clip's check)
            loop_len = float(info["loop_end"]) - float(info["start_marker"])
            if not warped:
                loop_len *= tempo / 60.0  # seconds -> beats
            repeats = (end - start) > loop_len + 1e-6
        mb = np.zeros(0)
        ms = np.zeros(0)
        if warped:
            wm = sorted(info.get("warp_markers") or [], key=lambda m: m["beat"])
            if len(wm) >= 2:
                mb = np.array([m["beat"] for m in wm], dtype=float)
                ms = np.array([m["sample"] for m in wm], dtype=float) * WARP_SAMPLE_SECONDS
            elif len(wm) == 1:  # one marker: slope from the song tempo
                b, s = float(wm[0]["beat"]), float(wm[0]["sample"]) * WARP_SAMPLE_SECONDS
                mb = np.array([b, b + 1.0])
                ms = np.array([s, s + 60.0 / tempo])
            else:
                raise ValueError("warped clip has no warp markers")
        return cls(start, end, float(info["start_marker"]), float(tempo), float(pad), warped, repeats, mb, ms)

    def _live_secs(self, beat):
        beat = np.asarray(beat, dtype=float)
        if self.warped:
            return _lin(beat - self.start_time + self.start_marker, self.marker_beats, self.marker_secs)
        return self.start_marker + (beat - self.start_time) * 60.0 / self.tempo

    def to_analysis(self, beat):
        """Song beat -> analysis seconds. None (scalar) or NaN (array) outside the clip."""
        b = np.asarray(beat, dtype=float)
        out = np.where((b >= self.start_time) & (b <= self.end_time), self._live_secs(b) - self.pad, np.nan)
        if np.ndim(beat) == 0:
            return None if np.isnan(out) else float(out)
        return out

    def to_beat(self, t):
        """Analysis seconds -> song beat (not limited to the clip)."""
        live = np.asarray(t, dtype=float) + self.pad
        if self.warped:
            cb = _lin(live, self.marker_secs, self.marker_beats)
            out = cb - self.start_marker + self.start_time
        else:
            out = self.start_time + (live - self.start_marker) * self.tempo / 60.0
        return float(out) if np.ndim(t) == 0 else out
