"""Per-note pass for pitched parts: the author's refine_pitched.py (reference/alignment/src).

Envelopes: per pitch, his harmonic envelope (dsp.pitch_env, 2 ms hop); or, for a single voice on its own stem, one
filtered band envelope (his MONO=…: dsp.band_signal with dsp.MONO, band_env window 160, 1 ms hop) for every pitch.
His steps, in his order:
1. chord groups: notes starting together in the MIDI move together (the caller passes them, his round(beat·480));
2. a part bias: the median offset of the groups' attacks within ±80 ms (rise ≥ 6 dB; median of the group's tones),
   used when at least 5 groups found one, else 0; FIXBIAS replaces it;
3. each group to its attack within ±40 ms of prediction + bias (none with FIXBIAS), else prediction + bias;
4. lengths from the measured sustain: until the envelope stays 12 dB below the note's peak (first 60 ms) for three
   frames, from 20 ms on, searched up to min(2×, +0.5 s) of the current length; then within 0.4×–2× of it (at least
   40 ms), 5 ms before the next note on the same key, at least 20 ms. FIXBIAS keeps the current lengths.

The tempo is the caller's: `pred` and `durs_s` are already analysis seconds (his OFF + SPB·beat + DT and SPB·d).
Additions of mine (not with FIXBIAS, where his uniform path stays as is): same-key notes are kept in order and at
least 20 ms apart, as his drum pass does (two notes snapping onto one attack would otherwise stack), and a length
never runs past the next note on the same key (his 20 ms floor could). mode="fit2" is his script exactly.

`reanchor` (the product's, after the run's correction is known; controller rulings 2026-11-26): his harmonic
envelope's centred windows (1024 / 2048 / 4096 samples) find a clean attack early by a constant that depends on the
window (measured on clean tones: 10–18 ms at 1024, 34–42 ms at 2048 / 4096). Per window class that constant is
measured against the part's own flux peaks and replaced by the run's detector lag; his note-to-note timing stays.
"""
from __future__ import annotations

import statistics as stt

import numpy as np

from . import dsp, validate

FIXBIAS = 0.0146  # s: his uniform correction (House2), the fallback when no part in the run is confident
WIDE, NEAR, VERY_WIDE = 0.08, 0.04, 0.30  # pass 1 / pass 2 / whole-part check: ± s
RISE = 6.0  # dB: an attack (>=)
MIN_BIAS_GROUPS = 5  # pass 1 needs this many groups with an attack, else bias 0
END_DB = 12.0  # a note ends when its envelope stays 12 dB below its peak
PEAK_S, SKIP_S = 0.06, 0.02  # the note's peak: max over its first 60 ms; the end search starts 20 ms in
MIN_RATIO, MAX_RATIO, MAX_EXTRA = 0.4, 2.0, 0.5  # lengths within 0.4×–2× (searched to min(2×, +0.5 s))
MIN_LEN0, MIN_LEN = 0.04, 0.02  # s: floor before / after the next-note cap
GAP = 0.005  # s: before the next note on the same key
SPACING = 0.02  # s (mine, from his drum pass): same-key notes at least 20 ms apart
GROUP_TICKS = 480  # his chord key: round(beat · 480)
MIN_CLASS_GROUPS = 3  # reanchor: a window class needs this many groups on an attack, else the pooled constant


def groups_of(beats: list[float]) -> list[list[int]]:
    """His chord groups: note indices by round(beat · 480), in order of first appearance."""
    g: dict[int, list[int]] = {}
    for k, b in enumerate(beats):
        g.setdefault(round(b * GROUP_TICKS), []).append(k)
    return list(g.values())


def _q(hop: float) -> int:
    return 1 if hop >= 0.002 else 2


def rises(e: np.ndarray, hop: float) -> np.ndarray:
    """His rise at every frame i: mean(e[i+q..i+3q]) − mean(e[i−4q..i−2q]), q = 1 at 2 ms, 2 at 1 ms (−inf where it
    isn't defined)."""
    q = _q(hop)
    e = np.asarray(e, dtype=np.float64)
    n = len(e)
    r = np.full(n, -np.inf)
    lo, hi = 4 * q, n - 3 * q  # i with i − 4q >= 0 and i + 3q < n
    if hi > lo:
        i = np.arange(lo, hi)
        a = (e[i + q] + e[i + 2 * q]) + e[i + 3 * q]
        b = (e[i - 4 * q] + e[i - 3 * q]) + e[i - 2 * q]
        r[lo:hi] = a / 3 - b / 3
    return r


def onset(e: np.ndarray, r: np.ndarray, t: float, rng: float, hop: float) -> tuple[float | None, float]:
    """His onset(): the sharpest rise within ±rng of t — (time of its half-rise point, rise dB), or (None, 0)."""
    q = _q(hop)
    i0, i1 = max(10, int((t - rng) / hop)), min(len(e) - 10, int((t + rng) / hop))
    if i1 <= i0:
        return None, 0.0
    bi = i0 + int(np.argmax(r[i0:i1]))  # first maximum, as his `r > best`
    best = float(r[bi])
    lo = (float(e[bi - 4 * q]) + float(e[bi - 3 * q]) + float(e[bi - 2 * q])) / 3
    hi = float(np.max(e[bi:bi + 10 * q]))
    thr = lo + 0.5 * (hi - lo)
    below = np.asarray(e[bi - 4 * q:bi + 8 * q], dtype=np.float64) < thr
    j = bi - 4 * q + (int(np.argmin(below)) if not below.all() else len(below))
    return j * hop, best


def _length(e: np.ndarray, t: float, md: float, hop: float) -> float:
    """His measured sustain (before the 0.4×–2× limits)."""
    n = len(e)
    i = int(t / hop)
    w = int(PEAK_S / hop)
    pk = float(np.max(e[max(i, 0):i + w])) if 0 <= i and i + w < n else -99.0
    j = max(i + int(SKIP_S / hop), 0)
    lim = min(int((t + min(MAX_RATIO * md, md + MAX_EXTRA)) / hop), n - 3)
    if j < lim:
        lo = np.asarray(e[j:lim + 2], dtype=np.float64) < pk - END_DB
        quiet = lo[:-2] & lo[1:-1] & lo[2:]  # e[j], e[j+1], e[j+2] all below
        stop = np.flatnonzero(quiet[:lim - j])
        j = j + int(stop[0]) if len(stop) else lim
    return (j - i) * hop


def refine(pred: np.ndarray, durs_s: np.ndarray, pitches: list[int], start_groups: list[list[int]],
           envs: dict[int, np.ndarray], hop: float, fixbias: float | None = None, mode: str = "product"
           ) -> tuple[list[tuple[float, float, str]], dict]:
    """pred / durs_s: each note's predicted analysis time and current length (s); pitches: its MIDI pitch;
    start_groups: note indices that start together in the MIDI (groups_of); envs: pitch -> envelope at `hop` s per
    frame (0.002 pitch_env, 0.001 single-voice band envelope). fixbias: his FIXBIAS (s) — every note at prediction +
    fixbias with its current length (how "uniform").
    Returns (t, length, how) per note, in input order — how "onset" (its group on its attack) or "uniform" — and the
    stats: bias (s), confident (pass-1 groups), total (groups), groups_moved, groups_confident (moved / groups),
    moved / kept (notes), spaced, wide_median_ms, move_ms_median, length_ratio_median."""
    if mode not in ("product", "fit2"):
        raise ValueError(f"unknown mode {mode!r}")
    pred = np.asarray(pred, dtype=np.float64)
    durs_s = np.asarray(durs_s, dtype=np.float64)
    n = len(pred)
    R = {p: rises(envs[p], hop) for p in set(pitches)}

    def group_onset(ks: list[int], shift: float, rng: float):
        good = []
        for k in ks:
            o, r = onset(envs[pitches[k]], R[pitches[k]], float(pred[k]) + shift, rng, hop)
            if o is not None and r >= RISE:
                good.append(o)
        return (stt.median(good), len(good)) if good else (None, 0)

    # pass 1: part-level bias (wide search), and a very wide check for whole-part shifts
    res, wide = [], []
    for ks in start_groups:
        o, _ = group_onset(ks, 0.0, WIDE)
        if o is not None:
            res.append(o - float(pred[ks[0]]))
        o2, _ = group_onset(ks, 0.0, VERY_WIDE)
        if o2 is not None:
            wide.append(o2 - float(pred[ks[0]]))
    bias = stt.median(res) if len(res) >= MIN_BIAS_GROUPS else 0.0
    fix = fixbias is not None
    if fix:
        bias = float(fixbias)
    extra = mode == "product" and not fix  # my same-key additions
    # pass 2: per group within ±40 ms of (map + bias)
    newt = [float(v) for v in pred]
    how = ["uniform"] * n
    moved, gmoved, mv = 0, 0, []
    for ks in start_groups:
        for k in ks:
            newt[k] = float(pred[k]) + bias
        if fix:
            continue
        o, _ = group_onset(ks, bias, NEAR)
        if o is not None:
            for k in ks:
                newt[k] = o
                how[k] = "onset"
            moved += len(ks)
            gmoved += 1
            mv.append(abs(o - float(pred[ks[0]]) - bias) * 1000)
    byp: dict[int, list[int]] = {}
    for k in range(n):
        byp.setdefault(pitches[k], []).append(k)
    spaced = 0
    for ks in byp.values():
        ks.sort(key=lambda k: newt[k])
        if extra:  # mine: same-key notes in order, at least 20 ms apart
            for a, b in zip(ks, ks[1:]):
                if newt[b] - newt[a] < SPACING:
                    newt[b] = newt[a] + SPACING
                    spaced += 1
    nxt = {a: newt[b] for ks in byp.values() for a, b in zip(ks, ks[1:])}
    # lengths from measured sustain
    out, ratios = [], []
    for k in range(n):
        t, md = newt[k], float(durs_s[k])
        L = _length(envs[pitches[k]], t, md, hop)
        L = max(L, MIN_RATIO * md, MIN_LEN0)
        L = min(L, MAX_RATIO * md)
        if fix:
            L = md
        if k in nxt:
            L = min(L, nxt[k] - t - GAP)
        L = max(L, MIN_LEN)
        if k in nxt and extra:
            L = min(L, nxt[k] - t - GAP)  # mine: never past the next note on the same key
        if md > 0:
            ratios.append(L / md)
        out.append((t, L, how[k]))
    ng = len(start_groups)
    stats = dict(kind="pitched", bias=bias, confident=len(res), total=ng, groups_moved=gmoved,
                 groups_confident=gmoved / ng if ng else 0.0, moved=moved, kept=n - moved, spaced=spaced,
                 wide_median_ms=round(stt.median(wide) * 1000, 1) if wide else 0.0,
                 move_ms_median=round(stt.median(mv), 1) if mv else None,
                 length_ratio_median=round(stt.median(ratios), 2) if ratios else None)
    return out, stats


def window_class(pitches: list[int]) -> str:
    """The pitch envelope's analysis windows a chord's tones use (dsp.pitch_env: 4096 / 2048 / 1024 samples by f0),
    e.g. "1024" or "1024+2048"."""
    return "+".join(str(w) for w in sorted({dsp._pitch_window(int(p)) for p in pitches}))


def _to_peak(t: float, peaks: np.ndarray) -> float | None:
    """Nearest flux peak − t, when one lies within ±50 ms (validate.NEAR)."""
    if not len(peaks):
        return None
    i = int(np.searchsorted(peaks, t))
    near = [peaks[j] - t for j in (i - 1, i) if 0 <= j < len(peaks)]
    d = min(near, key=abs)
    return float(d) if abs(d) <= validate.NEAR else None


def reanchor(out: list[tuple[float, float, str]], pred: np.ndarray, durs_s: np.ndarray, pitches: list[int],
             start_groups: list[list[int]], peaks: np.ndarray, correction: float, uniform: np.ndarray
             ) -> tuple[list[tuple[float, float, str]], dict]:
    """The product's pitched note-by-note result without his envelope's lag (for the per-pitch envelope only).

    Per window class (window_class of each chord group, so a chord's tones keep one start): over the groups placed on
    an attack, the median of (the nearest flux peak within ±50 ms − the group's start); those groups move by it plus
    `correction` (the run's detector lag: attack − flux peak), so the class's attacks sit where the audio's attacks
    are, wherever the map put the part. A class with fewer than MIN_CLASS_GROUPS such groups takes the median over
    all of them; with none at all, the groups move onto the uniform candidate instead (its median per class). Notes
    without a clear attack get the part's own measured offset (the median over the moved notes of new start −
    prediction), as his bias. Each measured end stays where it was; then his length limits (0.4×–2×, ≥ 40 ms),
    same-key order and 20 ms spacing, and 5 ms before the next note on the key. peaks: validate.peaks of the part's
    flux envelope; uniform: per note, the uniform candidate's start (s). Returns (t, length, how) per note and stats:
    anchor ("flux" | "uniform"), shift_ms and groups per class, part_offset_ms, spaced."""
    pred = np.asarray(pred, dtype=np.float64)
    u = np.asarray(uniform, dtype=np.float64)
    durs_s = np.asarray(durs_s, dtype=np.float64)
    pk = np.asarray(peaks, dtype=np.float64)
    n = len(out)
    t0 = [o[0] for o in out]
    L0 = [o[1] for o in out]
    how = [o[2] for o in out]
    cls = [window_class([pitches[k] for k in ks]) for ks in start_groups]
    to_flux: dict[str, list[float]] = {}
    to_uni: dict[str, list[float]] = {}
    for c, ks in zip(cls, start_groups):
        on = [k for k in ks if how[k] == "onset"]
        if not on:
            continue
        d = _to_peak(t0[on[0]], pk)
        if d is not None:
            to_flux.setdefault(c, []).append(d)
        to_uni.setdefault(c, []).append(float(np.median(u[on])) - t0[on[0]])
    anchor, per, add = ("flux", to_flux, correction) if to_flux else ("uniform", to_uni, 0.0)
    pooled = stt.median([v for vs in per.values() for v in vs]) if per else 0.0
    shift = {c: (stt.median(per[c]) if len(per.get(c, ())) >= MIN_CLASS_GROUPS else pooled) + add for c in set(cls)}
    newt = list(t0)
    moved = []
    for c, ks in zip(cls, start_groups):
        for k in ks:
            if how[k] == "onset":
                newt[k] = t0[k] + shift[c]
                moved.append(newt[k] - float(pred[k]))
    part = stt.median(moved) if moved else None
    for k in range(n):
        if how[k] != "onset":
            newt[k] = float(pred[k]) + part if part is not None else float(u[k])
    byp: dict[int, list[int]] = {}
    for k in range(n):
        byp.setdefault(pitches[k], []).append(k)
    spaced = 0
    for ks in byp.values():
        ks.sort(key=lambda k: newt[k])
        for a, b in zip(ks, ks[1:]):
            if newt[b] - newt[a] < SPACING:
                newt[b] = newt[a] + SPACING
                spaced += 1
    nxt = {a: newt[b] for ks in byp.values() for a, b in zip(ks, ks[1:])}
    res = []
    for k in range(n):
        md = float(durs_s[k])
        L = t0[k] + L0[k] - newt[k]  # the measured end stays
        L = min(max(L, MIN_RATIO * md, MIN_LEN0), MAX_RATIO * md)
        if k in nxt:
            L = min(L, nxt[k] - newt[k] - GAP)
        L = max(L, MIN_LEN)
        if k in nxt:
            L = min(L, nxt[k] - newt[k] - GAP)
        res.append((newt[k], L, how[k]))
    used = {c: len(v) for c, v in per.items()}
    stats = dict(anchor=anchor, shift_ms={c: round(v * 1000, 1) for c, v in shift.items() if c in used},
                 groups=used, part_offset_ms=round(part * 1000, 1) if part is not None else None, spaced=spaced)
    return res, stats
