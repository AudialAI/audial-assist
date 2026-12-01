"""Kind of part (drums or pitched) and drum bands. Order of signals follows the design, step 5."""
from __future__ import annotations

import re

from .types import Note

DRUM_WORDS = ["drum", "drums", "kit", "perc", "percussion", "beat", "kick", "snare", "hat", "hihat", "hi-hat",
              "cymbal", "ride", "crash", "tom", "clap", "break", "top loop"]
PITCHED_WORDS = ["bass", "guitar", "gtr", "keys", "piano", "synth", "pad", "lead", "vocal", "vox", "string",
                 "organ", "chord", "melody", "arp", "pluck", "brass", "horn"]


def _norm(s: str) -> str:
    return " " + re.sub(r"[^a-z0-9]+", " ", s.lower()).strip() + " "


def _has(text: str, words: list[str]) -> str | None:
    for w in words:
        w = _norm(w).strip()
        if re.search(rf"(?<![a-z0-9]){re.escape(w)}s?(?![a-z0-9])", text.strip()):
            return w
    return None


def _from_names(names: list[str]) -> tuple[str, str] | None:
    for n in names:
        if not n:
            continue
        t = _norm(n)
        d = _has(t, DRUM_WORDS)
        if d:
            return "drums", f"the name '{n}' says drums ('{d}')"
        p = _has(t, PITCHED_WORDS)
        if p:
            return "pitched", f"the name '{n}' says pitched ('{p}')"
    return None


def part_kind(kind: str | None, has_drum_rack: bool, names: list[str], pitches: list[int],
              durs: list[float], *, starts: list[float] | None = None, bpm: float = 120.0) -> tuple[str, str]:
    """names: MIDI clip, MIDI track, audio track, audio clip, file, in that order. pitches / durs (beats) / starts
    (beats) per note, bpm the song tempo: the notes rule also needs notes starting together (at least one pair within
    SIMULTANEOUS_S), so a short-note bass line low on the keyboard isn't taken for drums; without starts it can't
    tell, and doesn't call drums."""
    if kind in ("drums", "pitched"):
        return kind, "you said so"
    if has_drum_rack:
        return "drums", "a Drum Rack on the track"
    named = _from_names(names)
    if named:
        return named
    if pitches:
        gm = sum(1 for p in pitches if 35 <= p <= 81) / len(pitches)
        distinct = set(pitches)
        short = sorted(durs)[len(durs) // 2] <= 0.5 if durs else False
        core = bool(distinct & {35, 36}) or bool(distinct & {38, 40}) or bool(distinct & {42, 44, 46})
        together = starts is not None and len(starts) == len(pitches) and _simultaneous(starts, bpm)
        if gm >= 0.8 and len(distinct) <= 12 and short and len(pitches) > len(distinct) and core and together:
            return "drums", "the notes sit on General MIDI drum numbers, short, repeated and played together"
    return "pitched", "no drum signal, so it is treated as pitched"


_LOW = ["kick", "bd", "bass drum"]
_MID = ["snare", "clap", "tom", "rim", "rimshot"]
_HIGH = ["hat", "hihat", "oh", "crash", "ride", "cymbal", "shaker"]


def drum_band(pitch: int, pad_name: str | None) -> str:
    if pad_name:
        t = _norm(pad_name)
        for band, words in (("low", _LOW), ("mid", _MID), ("high", _HIGH)):
            if _has(t, words):
                return band
    if pitch in (35, 36):
        return "low"
    if pitch in (37, 38, 39, 40, 41, 43, 45, 47, 48, 50):
        return "mid"
    if pitch in (42, 44, 46, 49, 51, 52, 53, 55, 57, 59, 69, 70, 54, 56):
        return "high"
    return "full"


_MONO_WORDS = (("bass", r"bass(?:es)?(?! drums?(?![a-z0-9]))"), ("vocals", r"vocals?|vox|voices?"))


def mono_filter(names: list[str]) -> str | None:
    """Which single-voice filter (dsp.MONO) the audio's names call for: "bass" | "vocals" | None. names: the audio
    track, audio clip and file names; whole words, case-insensitive; the first name with one decides ("Bass Drum"
    is a kick, not a bass)."""
    for n in names:
        if not n:
            continue
        t = _norm(n).strip()
        for f, pat in _MONO_WORDS:
            if re.search(rf"(?<![a-z0-9])(?:{pat})(?![a-z0-9])", t):
                return f
    return None


OVERLAP_S, OVERLAP_SHARE = 0.060, 0.5  # one voice: overlaps up to min(60 ms, half the shorter note) are legato
SIMULTANEOUS_S = 0.001  # two notes start together: within 1 ms


def _simultaneous(starts: list[float], bpm: float) -> bool:
    """At least one pair of notes starting together (within SIMULTANEOUS_S, converted to beats at bpm)."""
    b = sorted(float(v) for v in starts)
    tol = SIMULTANEOUS_S * bpm / 60.0
    return any(y - x <= tol for x, y in zip(b, b[1:]))


def is_single_voice(notes: list[Note], bpm: float = 120.0) -> bool:
    """True when the notes play one at a time: no note overlaps another by more than min(60 ms, half the shorter
    note's length) (ms converted to beats at bpm). Legato and sloppy note-offs are still one voice; notes starting
    together, or a note held under others, are two."""
    cap = OVERLAP_S * bpm / 60.0
    active: list[tuple[float, float]] = []  # (end, length) of the notes still sounding
    for n in sorted(notes, key=lambda n: (n.beat, n.dur_beats)):
        end = n.beat + n.dur_beats
        active = [(e, d) for e, d in active if e > n.beat]
        for e, d in active:
            if min(e, end) - n.beat > min(cap, OVERLAP_SHARE * min(d, n.dur_beats)):
                return False
        active.append((end, n.dur_beats))
    return True
