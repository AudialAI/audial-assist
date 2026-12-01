"""Types shared by the align modules."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass
class Note:
    id: int
    pitch: int
    velocity: float
    beat: float  # song beats in the arrangement
    dur_beats: float


@dataclass
class Placed:
    """One note after alignment (pipeline.align_pairs), in the input's order.

    t / length: the new start and length in analysis seconds of the audio file; None for a note outside the audio,
    which is left exactly as it was. beat / dur_beats: the new start and length in song beats (ClipTime.to_beat of t
    and of t + length); for a "kept" note exactly its input values. how: "onset" (moved onto its own attack),
    "uniform" (moved with one correction for the whole part, or with the part's bias when its attack wasn't clear),
    "kept" (unchanged)."""
    id: int
    t: float | None
    length: float | None
    how: str
    beat: float
    dur_beats: float
