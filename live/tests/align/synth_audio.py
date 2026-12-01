"""Synthetic material for the note-by-note and pipeline tests: a drum kit (kick / snare / hat in their bands) and
harmonic tones, rendered at 44.1 kHz with known attacks and known rings; MIDI made from them, jittered and with
wrong lengths."""
from __future__ import annotations

import numpy as np
import soundfile as sf

from audial_live.align.timemap import ClipTime
from audial_live.align.types import Note

SR44 = 44100
KICK, SNARE, HAT = 36, 38, 42
RING = {KICK: 0.20, SNARE: 0.15, HAT: 0.05}  # s: where each hit has fallen 15 dB below its peak


def _band(x, sr, lo, hi):
    S = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1 / sr)
    S[(f < lo) | (f > hi)] = 0
    return np.fft.irfft(S, len(x))


def hit(pitch, sr, rng, ring=None):
    """One drum hit, its amplitude falling 15 dB by `ring`: kick a 60 Hz sine, snare two tones in the mid band plus a
    little band noise, hat two partials above 7 kHz."""
    ring = RING[pitch] if ring is None else ring
    L = int(ring * 1.8 * sr)
    t = np.arange(L) / sr
    env = 10 ** (-15 * t / (20 * ring))
    if pitch == KICK:
        s = 0.8 * np.sin(2 * np.pi * 60 * t)
    elif pitch == SNARE:
        s = 0.35 * np.sin(2 * np.pi * 420 * t) + 0.25 * np.sin(2 * np.pi * 910 * t + 1.0)
        s += 0.08 * _band(rng.standard_normal(L), sr, 300, 2000)
    else:  # metallic: two high partials (band noise this narrow and short dips at random, so its ring is ill-defined)
        s = 0.2 * np.sin(2 * np.pi * 8200 * t + rng.uniform(0, 6.3)) + 0.12 * np.sin(2 * np.pi * 7300 * t)
    return s * env


def kit(dur, bpm=120.0, seed=0, sr=SR44, floor=1e-4, start=0.5, ring=None, level=True):
    """A random (non-repeating) pattern on a 16th grid: kicks on 8ths (p 0.35), snares on 8ths off the kicks (p 0.3),
    hats on 16ths (p 0.55), random levels. Returns (signal, [(t, pitch, ring)])."""
    rng = np.random.default_rng(seed)
    n = int(dur * sr)
    x = rng.standard_normal(n) * floor
    step = 60.0 / bpm / 4
    ev = []
    for k in range(int((dur - start - 1.0) / step)):
        t0 = start + k * step
        kick = k % 2 == 0 and rng.random() < 0.35
        if kick:
            ev.append((t0, KICK))
        if k % 2 == 0 and not kick and rng.random() < 0.3:
            ev.append((t0, SNARE))
        if rng.random() < 0.55:
            ev.append((t0, HAT))
    out = []
    for t0, p in ev:
        s = hit(p, sr, rng, ring) * (rng.uniform(0.4, 1.0) if level else 1.0)
        i = int(round(t0 * sr))
        m = min(len(s), n - i)
        x[i:i + m] += s[:m]
        out.append((t0, p, RING[p] if ring is None else ring))
    return x.astype(np.float32), out


def house_kit(dur, bpm=120.0, seed=0, sr=SR44, floor=1e-4, start=0.5):
    """A house pattern on a 16th grid: a kick on every beat, a snare on beats 2 and 4, a hat on every 16th, random
    levels. Returns (signal, [(t, pitch)])."""
    rng = np.random.default_rng(seed)
    n = int(dur * sr)
    x = rng.standard_normal(n) * floor
    step = 60.0 / bpm / 4
    ev = []
    for k in range(int((dur - start - 1.0) / step)):
        t0 = start + k * step
        ev += [(t0, KICK)] * (k % 4 == 0) + [(t0, SNARE)] * (k % 8 == 4) + [(t0, HAT)]
    for t0, p in ev:
        s = hit(p, sr, rng) * rng.uniform(0.6, 1.0)
        i = int(round(t0 * sr))
        m = min(len(s), n - i)
        x[i:i + m] += s[:m]
    return x.astype(np.float32), ev


def hits(pitch, n=40, gap=1.0, seed=0, sr=SR44, floor=1e-4):
    """n hits of one drum, `gap` s apart from 1 s on (each a little off the sample grid), random levels. Returns
    (signal, attack times s)."""
    rng = np.random.default_rng(seed)
    x = rng.standard_normal(int((n * gap + 2.0) * sr)) * floor
    ts = []
    for k in range(n):
        i = int(round((1.0 + k * gap + rng.uniform(0, 0.005)) * sr))
        s = hit(pitch, sr, rng) * rng.uniform(0.4, 1.0)
        x[i:i + len(s)] += s[:len(x) - i]
        ts.append(i / sr)
    return x.astype(np.float32), np.array(ts)


def tone(pitch, length, sr, attack=0.005, release=0.01, level=0.2):
    """A harmonic tone (harmonics 1–4 at 1/h) held for `length` s, then released."""
    f0 = 440 * 2 ** ((pitch - 69) / 12)
    m = int((length + 6 * release) * sr)
    t = np.arange(m) / sr
    env = np.minimum(1, t / attack) * np.where(t < length, 1.0, np.exp(-(t - length) / release))
    return sum(np.sin(2 * np.pi * f0 * h * t) / h for h in (1, 2, 3, 4)) * env * level


def tones(events, dur, sr=SR44, floor=1e-3, seed=0, attack=0.005):
    """events: [(t, pitch, length)]; a faint noise floor (a stem is never silent)."""
    rng = np.random.default_rng(seed)
    n = int(dur * sr)
    x = rng.standard_normal(n) * floor
    for t0, p, L in events:
        s = tone(p, L, sr, attack)
        i = int(round(t0 * sr))
        m = min(len(s), n - i)
        x[i:i + m] += s[:m]
    return x.astype(np.float32)


UPPER = [(60, 64, 67), (62, 65, 69), (64, 67, 71), (65, 69, 72), (67, 71, 74)]  # every tone ≥ 260 Hz (1024 window)


def chords(n_chords, start=1.0, seed=0, low=False, triads=None):
    """Triads at random 8th-grid times (0.5–1.25 s apart), held 0.3–0.9 × the gap: [(t, pitch, length)]."""
    rng = np.random.default_rng(seed + 50)
    tri = triads or ([(40, 44, 47), (41, 45, 48), (43, 47, 50), (45, 48, 52)] if low else
                     [(60, 64, 67), (62, 65, 69), (64, 67, 71), (65, 69, 72), (57, 60, 64)])
    ev, t = [], start
    for _ in range(n_chords):
        gap = 0.25 * rng.integers(2, 6)
        c = tri[rng.integers(len(tri))]
        L = gap * rng.uniform(0.3, 0.9)
        for p in c:
            ev.append((t, p, L))
        t += gap
    return ev


def melody(n, start=1.0, seed=0, pitches=(33, 36, 38, 40, 43, 45, 47, 48)):
    """One note at a time at random 8th-grid times (0.25–1 s apart), each held 0.3–0.6 × the gap."""
    rng = np.random.default_rng(seed + 70)
    ev, t = [], start
    for _ in range(n):
        gap = 0.25 * rng.integers(1, 5)
        ev.append((t, int(pitches[rng.integers(len(pitches))]), gap * rng.uniform(0.3, 0.6)))
        t += gap
    return ev


def midi(events, bpm=120.0, jitter=0.03, scale=(0.5, 1.8), seed=1, group=True, offset=0.0):
    """Sloppy MIDI from known events [(t, pitch, length)]: starts jittered ±jitter s (one jitter per chord when
    group), lengths × one of `scale`, in song beats (the clip starts at beat 0 = 0 s). Returns notes."""
    rng = np.random.default_rng(seed)
    by_t: dict[float, float] = {}
    notes = []
    for k, (t, p, L) in enumerate(events):
        j = by_t.setdefault(t, rng.uniform(-jitter, jitter)) if group else rng.uniform(-jitter, jitter)
        f = scale[rng.integers(len(scale))] if scale else 1.0
        notes.append(Note(id=1000 + k, pitch=int(p), velocity=float(60 + (k * 7) % 60), beat=(t + j + offset) * bpm / 60,
                          dur_beats=L * f * bpm / 60))
    return notes


def clip(dur, bpm=120.0, start_beat=0.0, start_marker=0.0, pad=0.0):
    """An un-warped audio clip at song beat start_beat playing the file from start_marker s for dur s."""
    info = dict(start_time=start_beat, end_time=start_beat + (dur - start_marker) * bpm / 60, start_marker=start_marker,
                end_marker=dur, loop_start=start_marker, loop_end=dur, looping=False, warping=False,
                marker_units="seconds", sample_rate=SR44)
    return ClipTime.from_info(info, bpm, pad)


def write(path, x, sr=SR44, stereo=True):
    """A float WAV (stereo: the same signal in both channels, slightly attenuated on the right)."""
    data = np.stack([x, 0.9 * x], axis=1) if stereo else x
    sf.write(str(path), data, sr, subtype="FLOAT")
    return str(path)
