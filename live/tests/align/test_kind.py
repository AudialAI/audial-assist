from audial_live.align.kind import drum_band, is_single_voice, part_kind
from audial_live.align.types import Note


def test_kind_order():
    assert part_kind("pitched", True, ["Kick"], [], []) == ("pitched", "you said so")
    k, why = part_kind(None, True, ["Lead"], [], [])
    assert k == "drums" and "Drum Rack" in why
    assert part_kind(None, False, ["Bass Drum"], [], [])[0] == "drums"
    assert part_kind(None, False, ["Kick Bass"], [], [])[0] == "drums"
    assert part_kind(None, False, ["Bass"], [], [])[0] == "pitched"
    assert part_kind(None, False, ["Gtr 2"], [], [])[0] == "pitched"
    assert part_kind(None, False, ["Hi-Hat"], [], [])[0] == "drums"
    assert part_kind(None, False, ["hi hat"], [], [])[0] == "drums"
    assert part_kind(None, False, ["x_HiHat_01.mp3"], [], [])[0] == "drums"
    k, why = part_kind(None, False, ["Lead", "Drums"], [], [])
    assert k == "pitched" and "Lead" in why
    assert part_kind(None, False, ["", "Top Loop"], [], [])[0] == "drums"
    assert part_kind(None, False, ["Overhead"], [], [])[0] == "pitched"  # no whole-word match
    pitches = [36, 42, 38, 42, 36, 42, 38, 42]
    k, why = part_kind(None, False, ["Part 1"], pitches, [0.25] * 8, starts=[0, 0, 1, 1, 2, 2, 3, 3])
    assert k == "drums" and "General MIDI" in why
    assert part_kind(None, False, ["Part 1"], pitches, [0.25] * 8)[0] == "pitched"  # no starts: can't tell
    assert part_kind(None, False, [], [60, 64, 67, 72], [2.0] * 4)[0] == "pitched"
    k, why = part_kind(None, False, [], [], [])
    assert k == "pitched" and "no drum signal" in why


def test_drum_band():
    for n in ("Kick", "808 Kick"):
        assert drum_band(60, n) == "low"
    for n in ("Snare", "Clap", "Tom Hi"):
        assert drum_band(36, n) == "mid"
    for n in ("Hat", "OH", "Crash", "Ride", "Cymbal"):
        assert drum_band(36, n) == "high"
    assert drum_band(36, None) == "low" and drum_band(35, "Perc 1") == "low"
    for p in (37, 38, 39, 40, 41, 43, 45, 47, 48, 50):
        assert drum_band(p, None) == "mid"
    for p in (42, 44, 46, 49, 51, 52, 53, 54, 55, 56, 57, 59, 69, 70):
        assert drum_band(p, None) == "high"
    assert drum_band(58, None) == "full" and drum_band(60, None) == "full"


def test_single_voice():
    n = lambda i, b, d: Note(i, 60, 100.0, b, d)  # noqa: E731
    assert is_single_voice([n(1, 0, 1), n(2, 1, 1), n(3, 2, 1)])
    assert is_single_voice([n(1, 0, 1.01), n(2, 1, 1)])  # 10 ms at 120 bpm = 0.02 beats
    assert not is_single_voice([n(1, 0, 1.5), n(2, 1, 1)])
    assert not is_single_voice([n(1, 0, 4), n(2, 1, 0.5), n(3, 2, 1)])
    assert is_single_voice([])


def test_drum_band_808_and_unspecced_words():
    assert drum_band(36, "808 Snare") == "mid"
    assert drum_band(42, "808 Hat") == "high"
    assert drum_band(39, "808 Clap") == "mid"
    assert drum_band(45, "808 Tom") == "mid"
    assert drum_band(36, "808 Kick") == "low"
    assert drum_band(38, "Ch 1") == "mid"  # falls through to the GM table
    assert drum_band(42, "Perc Ch 2") == "high"
    assert drum_band(60, "Ch 1") == "full"


def test_single_voice_tolerates_legato_and_jitter():
    """A bass line played legato (each note ends after the next one starts, by 20 % of the shorter of the two notes'
    gaps as played) with starts ±30 ms off is one voice; overlaps over min(60 ms, half the shorter note) are two."""
    import numpy as np
    rng = np.random.default_rng(0)
    for bpm, steps in ((90.0, [0.25]), (120.0, [0.25, 0.5]), (140.0, [0.25, 0.5])):  # notes up to 300 ms: 20 % ≤ 60 ms
        spb = 60.0 / bpm
        grid = np.cumsum(rng.choice(steps, 80))  # in beats
        starts = grid + rng.uniform(-0.03, 0.03, len(grid)) / spb
        gaps = np.diff(starts)
        legato = 0.2 * np.minimum(gaps, np.append(gaps[1:], gaps[-1]))
        notes = [Note(i, int(rng.integers(33, 49)), 100.0, float(b), float(gaps[i] + legato[i]))
                 for i, b in enumerate(starts[:-1])]
        assert max(legato) * spb > 0.02  # real overlaps, not just touching
        assert is_single_voice(notes, bpm=bpm), bpm
    n = lambda i, b, d: Note(i, 40, 100.0, b, d)  # noqa: E731
    assert is_single_voice([n(1, 0, 1.11), n(2, 1, 1)])  # 55 ms over at 120 bpm (0.11 beats): legato
    assert not is_single_voice([n(1, 0, 1.13), n(2, 1, 1)])  # 65 ms: over 60 ms
    assert not is_single_voice([n(1, 0, 0.16), n(2, 0.06, 0.16)])  # 50 ms over 80 ms notes: over half, under 60 ms
    assert not is_single_voice([n(1, 0, 1), n(2, 0, 1)])  # two notes at once
    assert not is_single_voice([n(1, 0, 4), n(2, 1, 0.1), n(3, 2, 0.1)])  # a note held under others


def test_drum_rule_needs_notes_played_together():
    """A short-note bass line on MIDI 33–48 with no names is pitched; a kick + hat pattern with no names is drums."""
    import numpy as np
    rng = np.random.default_rng(1)
    bass = [int(p) for p in rng.choice([33, 36, 38, 40, 43, 45], 64)]
    starts = [0.5 * i for i in range(64)]
    k, _ = part_kind(None, False, ["", "", "", "", "take 3.wav"], bass, [0.3] * 64, starts=starts, bpm=120.0)
    assert k == "pitched"
    pitches, st = [], []
    for i in range(32):
        pitches += [42] + ([36] if i % 4 == 0 else [38] if i % 4 == 2 else [])
        st += [0.5 * i] * (1 + (i % 2 == 0))
    k, why = part_kind(None, False, ["", "", "", "", "take 3.wav"], pitches, [0.2] * len(pitches), starts=st, bpm=120.0)
    assert k == "drums" and "together" in why
    # starting together means within 1 ms: hits 5 ms apart, or held notes overlapping without a common start, aren't
    apart = [b + (0.01 if i % 2 else 0.0) for i, b in enumerate(st)]  # 0.01 beat = 5 ms at 120 BPM
    assert part_kind(None, False, [], pitches, [0.2] * len(pitches), starts=apart, bpm=120.0)[0] == "pitched"
    nearly = [b + (0.0016 if i % 2 else 0.0) for i, b in enumerate(st)]  # 0.8 ms
    assert part_kind(None, False, [], pitches, [0.2] * len(pitches), starts=nearly, bpm=120.0)[0] == "drums"
    legato = [0.5 * i + (0.25 if i % 2 else 0.0) for i in range(len(pitches))]
    assert part_kind(None, False, [], pitches, [1.0] * len(pitches), starts=legato, bpm=120.0)[0] == "pitched"
