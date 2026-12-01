"""Music theory and pattern generators (pure functions; notes are dicts with beats)."""
from __future__ import annotations

import random
import re

SCALES = {
    "major": [0, 2, 4, 5, 7, 9, 11], "minor": [0, 2, 3, 5, 7, 8, 10], "dorian": [0, 2, 3, 5, 7, 9, 10],
    "phrygian": [0, 1, 3, 5, 7, 8, 10], "lydian": [0, 2, 4, 6, 7, 9, 11], "mixolydian": [0, 2, 4, 5, 7, 9, 10],
    "locrian": [0, 1, 3, 5, 6, 8, 10], "harmonic_minor": [0, 2, 3, 5, 7, 8, 11], "melodic_minor": [0, 2, 3, 5, 7, 9, 11],
    "major_pentatonic": [0, 2, 4, 7, 9], "minor_pentatonic": [0, 3, 5, 7, 10], "blues": [0, 3, 5, 6, 7, 10],
    "whole_tone": [0, 2, 4, 6, 8, 10], "chromatic": list(range(12)),
}
ALIASES = {"ionian": "major", "aeolian": "minor", "natural_minor": "minor", "pentatonic": "minor_pentatonic"}
CHORDS = {"major": [0, 4, 7], "minor": [0, 3, 7], "dim": [0, 3, 6], "aug": [0, 4, 8], "sus2": [0, 2, 7],
          "sus4": [0, 5, 7], "7": [0, 4, 7, 10], "maj7": [0, 4, 7, 11], "m7": [0, 3, 7, 10], "dim7": [0, 3, 6, 9],
          "m7b5": [0, 3, 6, 10]}
NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
GM = {"kick": 36, "rim": 37, "snare": 38, "clap": 39, "snare2": 40, "low_tom": 45, "closed_hat": 42, "pedal_hat": 44,
      "open_hat": 46, "mid_tom": 47, "high_tom": 50, "crash": 49, "ride": 51, "cowbell": 56, "shaker": 70}
# 16 steps per bar; "x" = hit, "a" = accent
DRUMS = {
    "basic_rock": {"kick": "x.......x.......", "snare": "....x.......x...", "closed_hat": "x.x.x.x.x.x.x.x."},
    "house": {"kick": "x...x...x...x...", "clap": "....x.......x...", "open_hat": "..x...x...x...x.",
              "closed_hat": "xxxxxxxxxxxxxxxx"},
    "hiphop": {"kick": "x......x..x.....", "snare": "....x.......x...", "closed_hat": "x.x.x.x.x.x.x.x."},
    "trap": {"kick": "x......x...x....", "snare": "........x.......", "closed_hat": "x.xxx.x.x.xxx.xx"},
    "dnb": {"kick": "x.........x.....", "snare": "....x.......x...", "closed_hat": "x.x.x.x.x.x.x.x."},
    "reggaeton": {"kick": "x...x...x...x...", "snare": "...x..x....x..x.", "closed_hat": "x.x.x.x.x.x.x.x."},
    "funk": {"kick": "x.x....x..x.....", "snare": "....x..x.x..x...", "closed_hat": "xxxxxxxxxxxxxxxx"},
    "techno": {"kick": "x...x...x...x...", "closed_hat": "..x...x...x...x.", "clap": "....x.......x..."},
}


def scale_of(name: str) -> list[int]:
    key = ALIASES.get(name.strip().lower().replace(" ", "_"), name.strip().lower().replace(" ", "_"))
    if key not in SCALES:
        raise ValueError(f"unknown scale {name!r}; known: {', '.join(SCALES)}")
    return SCALES[key]


def note_number(v: int | str) -> int:
    """60, 'C4' (= 60), 'F#3', 'Bb2' → MIDI number."""
    if isinstance(v, int):
        return v
    m = re.fullmatch(r"\s*([A-Ga-g])([#b♯♭]?)(-?\d+)?\s*", str(v))
    if not m:
        return int(v)
    base = NOTE_NAMES.index(m.group(1).upper())
    acc = {"#": 1, "♯": 1, "b": -1, "♭": -1}.get(m.group(2), 0)
    octave = int(m.group(3)) if m.group(3) is not None else 4
    return (octave + 1) * 12 + base + acc


def scale_pitches(root: int, scale: list[int], low: int = 0, high: int = 127) -> list[int]:
    pcs = {(root + s) % 12 for s in scale}
    return [p for p in range(low, high + 1) if p % 12 in pcs]


def snap_to_scale(pitch: int, root: int, scale: list[int]) -> int:
    pcs = [(root + s) % 12 for s in scale]
    best = min(range(-6, 7), key=lambda d: (0 if (pitch + d) % 12 in pcs else 99, abs(d), d))
    return pitch + best


def degree_chord(root: int, scale: list[int], degree: int, size: int = 3) -> list[int]:
    """Diatonic chord on a scale degree (0-based), stacked in thirds inside the scale."""
    n = len(scale)
    out = []
    for k in range(size):
        idx = degree + 2 * k
        out.append(root + scale[idx % n] + 12 * (idx // n))
    return out


_NUMERALS = {"i": 0, "ii": 1, "iii": 2, "iv": 3, "v": 4, "vi": 5, "vii": 6}


def progression(spec: str, root: int, scale: list[int], beats_per_chord: float = 4.0, velocity: int = 90,
                voicing: str = "close", octave_shift: int = 0) -> list[dict]:
    notes, t = [], 0.0
    for token in [x.strip() for x in re.split(r"[,\s-]+", spec) if x.strip()]:
        m = re.fullmatch(r"([b#]?)([ivIV]+)(°|dim|\+|aug)?(maj7|7)?", token)
        if not m or m.group(2).lower() not in _NUMERALS:
            raise ValueError(f"can't read chord {token!r} (use roman numerals like I, vi, V7, ii°)")
        deg = _NUMERALS[m.group(2).lower()]
        size = 4 if m.group(4) else 3
        chord = degree_chord(root, scale, deg, size)
        if m.group(1):
            chord = [p + (1 if m.group(1) == "#" else -1) for p in chord]
        if m.group(3) in ("°", "dim"):
            chord = [chord[0], chord[0] + 3, chord[0] + 6] + ([chord[0] + 9] if size == 4 else [])
        elif m.group(3) in ("+", "aug"):
            chord = [chord[0], chord[0] + 4, chord[0] + 8]
        elif m.group(2).isupper() and chord[1] - chord[0] == 3:  # numeral case asks for a major chord
            chord[1] += 1
        elif m.group(2).islower() and chord[1] - chord[0] == 4:
            chord[1] -= 1
        if m.group(4) == "maj7":
            chord[3] = chord[0] + 11
        elif m.group(4) == "7" and m.group(2).isupper():
            chord[3] = chord[0] + 10
        chord = voice(chord, voicing)
        for p in chord:
            notes.append({"pitch": p + 12 * octave_shift, "start": t, "duration": beats_per_chord, "velocity": velocity})
        t += beats_per_chord
    return notes


def voice(chord: list[int], voicing: str) -> list[int]:
    c = sorted(chord)
    if voicing == "open" and len(c) >= 3:
        c[1] += 12
    elif voicing == "drop2" and len(c) >= 4:
        c = sorted(c)
        second_from_top = c[-2]
        c.remove(second_from_top)
        c.insert(0, second_from_top - 12)
    elif voicing == "spread":
        c = [p + 12 * (i % 2) for i, p in enumerate(c)]
    return sorted(c)


def euclid(hits: int, steps: int, rotation: int = 0) -> list[int]:
    """Bjorklund: `hits` onsets spread as evenly as possible over `steps`."""
    if steps <= 0 or hits <= 0:
        return [0] * max(steps, 0)
    hits = min(hits, steps)
    pattern = [1 if (i * hits) % steps < hits else 0 for i in range(steps)]
    # the bresenham form above starts with a hit; rotate as asked
    rotation %= steps
    return pattern[-rotation:] + pattern[:-rotation] if rotation else pattern


def euclid_notes(hits: int, steps: int, pitch: int, length: float, step_beats: float = 0.25, rotation: int = 0,
                 velocity: int = 100, gate: float = 0.8) -> list[dict]:
    pat = euclid(hits, steps, rotation)
    notes, t, i = [], 0.0, 0
    while t < length - 1e-9:
        if pat[i % steps]:
            notes.append({"pitch": pitch, "start": round(t, 6), "duration": step_beats * gate, "velocity": velocity})
        t += step_beats
        i += 1
    return notes


def drum_pattern(style: str, length: float, velocity: int = 100, swing: float = 0.0, beats_per_bar: float = 4.0) -> list[dict]:
    if style not in DRUMS:
        raise ValueError(f"unknown drum style {style!r}; known: {', '.join(DRUMS)}")
    step = beats_per_bar / 16.0
    notes = []
    bars = max(1, int(round(length / beats_per_bar)))
    for b in range(bars):
        for voice_name, row in DRUMS[style].items():
            for k, ch in enumerate(row):
                if ch == ".":
                    continue
                t = b * beats_per_bar + k * step + (swing * step if k % 2 == 1 else 0.0)
                vel = velocity if ch == "a" or voice_name in ("kick", "snare", "clap") else int(velocity * 0.8)
                notes.append({"pitch": GM[voice_name], "start": round(t, 6), "duration": step * 0.9, "velocity": vel})
    return notes


def arpeggio(root: int, chord: str, length: float, rate: float = 0.25, octaves: int = 1, pattern: str = "up",
             velocity: int = 95, seed: int | None = None) -> list[dict]:
    if chord not in CHORDS:
        raise ValueError(f"unknown chord {chord!r}; known: {', '.join(CHORDS)}")
    tones = [root + iv + 12 * o for o in range(max(1, octaves)) for iv in CHORDS[chord]]
    if pattern == "down":
        seq = tones[::-1]
    elif pattern == "up_down":
        seq = tones + tones[-2:0:-1]
    elif pattern == "down_up":
        seq = tones[::-1] + tones[1:-1]
    elif pattern == "random":
        seq = tones[:]
        random.Random(seed).shuffle(seq)
    else:
        seq = tones
    notes, t, i = [], 0.0, 0
    while t < length - 1e-9:
        notes.append({"pitch": seq[i % len(seq)], "start": round(t, 6), "duration": rate * 0.9, "velocity": velocity})
        t += rate
        i += 1
    return notes


def bassline(root: int, scale: list[int], length: float, pattern: str = "root_fifth", rate: float = 1.0,
             velocity: int = 100) -> list[dict]:
    pitches = scale_pitches(root, scale, root, root + 12)
    notes, t, i = [], 0.0, 0
    walk = pitches + pitches[-2:0:-1]
    while t < length - 1e-9:
        if pattern == "root_fifth":
            p = root if i % 2 == 0 else root + 7
        elif pattern == "octave":
            p = root if i % 2 == 0 else root + 12
        elif pattern == "walking":
            p = walk[i % len(walk)]
        elif pattern == "arpeggiated":
            p = [pitches[0], pitches[min(2, len(pitches) - 1)], pitches[min(4, len(pitches) - 1)]][i % 3]
        else:
            raise ValueError("pattern is root_fifth, octave, walking or arpeggiated")
        notes.append({"pitch": p, "start": round(t, 6), "duration": rate * 0.9, "velocity": velocity})
        t += rate
        i += 1
    return notes


def scale_run(root: int, scale: list[int], count: int, rate: float = 0.25, octaves: int = 1,
              direction: str = "up", velocity: tuple[int, int] = (80, 110), seed: int | None = None) -> list[dict]:
    rng = random.Random(seed)
    pitches = scale_pitches(root, scale, root, root + 12 * max(1, octaves))
    if direction == "down":
        seq = pitches[::-1]
    elif direction == "pendulum":
        seq = pitches + pitches[-2:0:-1]
    else:
        seq = pitches
    out = []
    for i in range(count):
        p = rng.choice(pitches) if direction == "random" else seq[i % len(seq)]
        out.append({"pitch": p, "start": round(i * rate, 6), "duration": rate * 0.9,
                    "velocity": rng.randint(min(velocity), max(velocity))})
    return out


def polyrhythm(divisions: list[int], pitches: list[int], length: float, velocity: int = 100) -> list[dict]:
    notes = []
    for k, d in enumerate(divisions):
        step = length / d
        p = pitches[k % len(pitches)] if pitches else 60 + 5 * k
        for i in range(d):
            notes.append({"pitch": p, "start": round(i * step, 6), "duration": step * 0.5, "velocity": velocity})
    return notes


def stutter(pitch: int, rate: float, count: int, velocity: int = 100, decay: float = 0.0) -> list[dict]:
    return [{"pitch": pitch, "start": round(i * rate, 6), "duration": rate * 0.8,
             "velocity": max(1, int(velocity * (1 - decay * i / max(1, count))))} for i in range(count)]


def random_notes(low: int, high: int, length: float, rate: float = 0.25, density: float = 0.7,
                 scale: list[int] | None = None, root: int = 60, seed: int | None = None) -> list[dict]:
    rng = random.Random(seed)
    pool = scale_pitches(root, scale, low, high) if scale else list(range(low, high + 1))
    notes, t = [], 0.0
    while t < length - 1e-9:
        if rng.random() < density:
            notes.append({"pitch": rng.choice(pool), "start": round(t, 6), "duration": rate * 0.9,
                          "velocity": rng.randint(70, 115)})
        t += rate
    return notes


def harmonize(notes: list[dict], root: int, scale: list[int], degrees: int, below: bool = False) -> list[dict]:
    pitches = scale_pitches(root, scale)
    out = []
    for n in notes:
        p = snap_to_scale(n["pitch"], root, scale)
        i = pitches.index(p) if p in pitches else min(range(len(pitches)), key=lambda k: abs(pitches[k] - p))
        j = i - degrees if below else i + degrees
        if 0 <= j < len(pitches):
            out.append(dict(n, pitch=pitches[j]))
    return out


KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]


def estimate_key(notes: list[dict]) -> dict:
    hist = [0.0] * 12
    for n in notes:
        hist[n["pitch"] % 12] += float(n.get("duration", 1.0))
    total = sum(hist) or 1.0
    hist = [h / total for h in hist]

    def corr(profile, r):
        prof = profile[-r:] + profile[:-r] if r else profile
        mx, mp = sum(hist) / 12, sum(prof) / 12
        num = sum((a - mx) * (b - mp) for a, b in zip(hist, prof))
        den = (sum((a - mx) ** 2 for a in hist) * sum((b - mp) ** 2 for b in prof)) ** 0.5 or 1.0
        return num / den

    best = max(((corr(KK_MAJOR, r), r, "major") for r in range(12)), key=lambda x: x[0])
    best_m = max(((corr(KK_MINOR, r), r, "minor") for r in range(12)), key=lambda x: x[0])
    score, root, mode = max(best, best_m)
    return {"key": f"{NOTE_NAMES[root]} {mode}", "confidence": round(score, 3)}


# -- grid notation ---------------------------------------------------------------------------------------------------
DRUM_LABELS = {"KK": 36, "K": 36, "BD": 36, "KICK": 36, "SN": 38, "S": 38, "SD": 38, "SNARE": 38, "CL": 39, "CP": 39,
               "CLAP": 39, "SS": 37, "RS": 37, "STICK": 37, "RM": 40, "RIM": 40, "HC": 42, "HH": 42, "CHH": 42,
               "HP": 44, "PHH": 44, "HO": 46, "OH": 46, "OHH": 46, "LT": 45, "MT": 47, "HT": 50, "CR": 49,
               "CRASH": 49, "RD": 51, "RIDE": 51, "CB": 56, "SH": 70}
LABEL_OF = {36: "KK", 37: "SS", 38: "SN", 39: "CL", 40: "RM", 42: "HC", 44: "HP", 45: "LT", 46: "HO", 47: "MT",
            49: "CR", 50: "HT", 51: "RD", 56: "CB", 70: "SH"}
CELLS_PER_BEAT = 4


def parse_grid(text: str, velocity: int = 100) -> list[dict]:
    """Rows like `KK|o-------o-------|` (drums) or `E4|oooo----|` (melodic). 4 cells per beat. In drum rows each
    hit lasts one cell; in melodic rows a run of hit characters is one sustained note. Upper-case O / X = accent."""
    notes = []
    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#") or raw[:1].isspace():
            continue
        if "|" not in raw:
            continue
        label, _, cells = raw.partition("|")
        label = label.strip()
        cells = cells.replace("|", "")
        drum = label.upper() in DRUM_LABELS
        pitch = DRUM_LABELS[label.upper()] if drum else note_number(label)
        k = 0
        while k < len(cells):
            ch = cells[k]
            if ch in "oOxX*":
                vel = min(127, velocity + 20) if ch in "OX" else velocity
                if drum:
                    notes.append({"pitch": pitch, "start": k / CELLS_PER_BEAT, "duration": 1 / CELLS_PER_BEAT, "velocity": vel})
                    k += 1
                    continue
                j = k
                while j < len(cells) and cells[j] in "oOxX*":
                    j += 1
                notes.append({"pitch": pitch, "start": k / CELLS_PER_BEAT, "duration": (j - k) / CELLS_PER_BEAT,
                              "velocity": vel})
                k = j
            else:
                k += 1
    return notes


def to_grid(notes: list[dict], length: float, beats_per_bar: float = 4.0) -> str:
    if not notes:
        return ""
    pitches = sorted({n["pitch"] for n in notes}, reverse=True)
    drumish = sum(1 for p in pitches if 35 <= p <= 81 and p in LABEL_OF) >= max(1, int(0.8 * len(pitches)))
    cells = int(round(length * CELLS_PER_BEAT))
    bar = int(beats_per_bar * CELLS_PER_BEAT)
    rows = []
    for p in pitches:
        row = ["-"] * cells
        for n in (x for x in notes if x["pitch"] == p):
            a = int(round(n["start"] * CELLS_PER_BEAT))
            b = a + 1 if drumish else max(a + 1, int(round((n["start"] + n["duration"]) * CELLS_PER_BEAT)))
            for c in range(max(0, a), min(cells, b)):
                row[c] = "O" if n.get("velocity", 100) >= 115 else "o"
        s = "".join(row)
        s = "|".join(s[i:i + bar] for i in range(0, len(s), bar))
        label = LABEL_OF.get(p) if drumish else NOTE_NAMES[p % 12] + str(p // 12 - 1)
        rows.append(f"{label or p}|{s}|")
    return "\n".join(rows)
