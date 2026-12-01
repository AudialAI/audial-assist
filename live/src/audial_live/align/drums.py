"""Per-note drum pass: the author's refine_drums.py (reference/alignment/src) on his band envelopes (dsp.band_env, 1 ms hop).

Every note is kept (same pitch, velocity, count); only start and length change. His steps, in his order:
1. a part bias: the median offset of the confident attacks (rise > 8 dB) within ±60 ms of each note's prediction;
2. each note to its sharpest attack (the half-rise point) within ±35 ms of prediction + bias, when it rises > 6 dB;
   otherwise prediction + bias;
3. same-key notes kept in order and at least 20 ms apart;
4. lengths: until the band falls 15 dB below the hit's peak (at most 2 s), capped 5 ms before the next hit on the
   same key, at least 30 ms.

His script read the notes at a fixed tempo (t = beat·60/122) with no song map; here `pred` is each note's predicted
analysis time (the song map plus the part's shift, see pipeline.py), so the tempo comes from the inputs.
Additions of mine (product only; mode="fit2" is his script exactly, for parity): a length never runs past the next
note on the same key (his 30 ms floor could, when two hits on one key are 20–35 ms apart); and, given `anchor` (the
notes' current times), a note without a confident attack goes to its current time + the part's own measured shift
(the median of attack − current time over the notes on attacks) instead of prediction + bias, so a song map that is
a little off (a tilt over the song) doesn't carry into those notes (controller ruling).
"""
from __future__ import annotations

import statistics as stt

import numpy as np

HOP = 0.001  # bandenv: 1 ms per frame
WIDE, NEAR = 0.06, 0.035  # pass 1 / pass 2 search: ± s around the prediction (pass 2: + bias)
RISE_BIAS, RISE = 8.0, 6.0  # dB: a confident attack for the bias (>), for a note (>)
SPACING = 0.02  # s: same-key notes at least 20 ms apart
END_DB = 15.0  # a hit ends when its band falls 15 dB below its peak
PEAK_FRAMES = 20  # the hit's peak: max over its first 20 ms (and the length search starts there)
MAX_FRAMES = 2000  # lengths at most 2 s
GAP = 0.005  # s: a length stops 5 ms before the next hit on the same key
MIN_LEN = 0.03  # s


def rises(e: np.ndarray) -> np.ndarray:
    """His rise at every frame i: mean(e[i+2..i+4]) − mean(e[i−4..i−2]) in his float arithmetic (−inf where it isn't
    defined)."""
    e = np.asarray(e, dtype=np.float64)
    r = np.full(len(e), -np.inf)
    if len(e) >= 9:
        a = (e[6:-2] + e[7:-1]) + e[8:]
        b = (e[:-8] + e[1:-7]) + e[2:-6]
        r[4:-4] = a / 3 - b / 3
    return r


def onset(e: np.ndarray, r: np.ndarray, t: float, rng: float) -> tuple[float | None, float]:
    """His onset(): the sharpest log-energy rise within ±rng of t (s) — (time of its half-rise point, rise dB), or
    (None, 0) when the window is empty. `r` = rises(e)."""
    i0, i1 = max(6, int((t - rng) * 1000)), min(len(e) - 7, int((t + rng) * 1000))
    if i1 <= i0:
        return None, 0.0
    bi = i0 + int(np.argmax(r[i0:i1]))  # first maximum, as his `r > best`
    best = float(r[bi])
    lo = (float(e[bi - 4]) + float(e[bi - 3]) + float(e[bi - 2])) / 3
    hi = float(np.max(e[bi:bi + 15]))
    thr = lo + 0.5 * (hi - lo)
    below = np.asarray(e[bi - 4:bi + 10], dtype=np.float64) < thr
    j = bi - 4 + (int(np.argmin(below)) if not below.all() else len(below))
    return j / 1000, best


def _length(e: np.ndarray, t: float) -> float:
    """His length: from the hit until its band falls END_DB below the peak of its first 20 ms (≤ 2 s)."""
    n = len(e)
    i = min(max(int(t * 1000), 0), max(n - 1, 0))
    pk = float(np.max(e[i:i + PEAK_FRAMES])) if i + PEAK_FRAMES < n else -99.0
    j0, j1 = i + PEAK_FRAMES, min(n - 1, i + MAX_FRAMES)  # his loop: j from i + 20 while j < len − 1 and j − i < 2000
    stop = np.flatnonzero(np.asarray(e[j0:j1], dtype=np.float64) <= pk - END_DB) if j1 > j0 else []
    j = j0 + int(stop[0]) if len(stop) else max(j0, j1)
    return (j - i) / 1000


def refine(pred: np.ndarray, durs_s: np.ndarray, pitches: list[int], bands: dict[str, np.ndarray],
           band_of: dict[int, str], mode: str = "product", anchor: np.ndarray | None = None
           ) -> tuple[list[tuple[float, float, str]], dict]:
    """pred: each note's predicted analysis time (s); durs_s: its current length (s, for the stats); pitches: its MIDI
    pitch; bands: band name -> band envelope (1 ms hop); band_of: pitch -> band name (kind.drum_band).
    anchor (product): the notes' current times (s), for the unconfident notes (module doc).
    Returns (t, length, how) per note, in input order — how "onset" (on its own attack) or "uniform" (prediction +
    the part's bias; with anchor, current time + the part's shift) — and the stats: bias (s), confident (pass-1
    attacks), total, moved, kept, fallback_shift_ms, groups_confident (moved / total), spaced (notes pushed to keep
    20 ms on a key), move_ms, length_s."""
    if mode not in ("product", "fit2"):
        raise ValueError(f"unknown mode {mode!r}")
    pred = np.asarray(pred, dtype=np.float64)
    n = len(pred)
    E = {p: bands[band_of[p]] for p in set(pitches)}
    R = {b: rises(bands[b]) for b in set(band_of[p] for p in set(pitches))}

    def hit(p: int, t: float, rng: float):
        b = band_of[p]
        return onset(bands[b], R[b], t, rng)

    # pass 1: residuals at the prediction, wide search, confident only
    res = []
    for k in range(n):
        t = float(pred[k])
        o, r = hit(pitches[k], t, WIDE)
        if o is not None and r > RISE_BIAS:
            res.append((o - t) * 1000)
    bias = stt.median(res) if res else 0.0
    # pass 2: per note, ±35 ms around prediction + bias
    t_new, how, dev = [], [], []
    for k in range(n):
        t = float(pred[k]) + bias / 1000
        o, r = hit(pitches[k], t, NEAR)
        if o is not None and r > RISE:
            dev.append((o - t) * 1000)
            t = o
            how.append("onset")
        else:
            how.append("uniform")
        t_new.append(t)
    shift = None
    if anchor is not None and mode == "product":  # mine: unconfident notes at current time + the part's own shift
        a = np.asarray(anchor, dtype=np.float64)
        on = [k for k in range(n) if how[k] == "onset"]
        if on:
            shift = stt.median(t_new[k] - float(a[k]) for k in on)
            for k in range(n):
                if how[k] != "onset":
                    t_new[k] = float(a[k]) + shift
    # same-pitch collisions: keep order, at least 20 ms apart
    by: dict[int, list[int]] = {}
    for k in sorted(range(n), key=lambda k: (t_new[k], float(durs_s[k]), k)):
        by.setdefault(pitches[k], []).append(k)
    spaced = 0
    for ks in by.values():
        for a, c in zip(ks, ks[1:]):
            if t_new[c] - t_new[a] < SPACING:
                t_new[c] = t_new[a] + SPACING
                spaced += 1
    # lengths: until the band falls 15 dB below the hit's peak, before the next hit on the same key, 30 ms min
    lens = [0.0] * n
    for p, ks in by.items():
        for i, k in enumerate(ks):
            L = _length(E[p], t_new[k])
            nxt = t_new[ks[i + 1]] - t_new[k] - GAP if i + 1 < len(ks) else L
            L = max(MIN_LEN, min(L, nxt))
            if i + 1 < len(ks) and mode == "product":
                L = min(L, nxt)  # mine: never past the next note on the same key
            lens[k] = L
    moved = how.count("onset")
    ad = sorted(abs(x) for x in dev)
    stats = dict(kind="drums", bias=bias / 1000, confident=len(res), total=n, moved=moved, kept=n - moved,
                 fallback_shift_ms=round(shift * 1000, 2) if shift is not None else None,
                 groups_confident=moved / n if n else 0.0, spaced=spaced,
                 move_ms=dict(median_abs=round(stt.median(ad), 1) if ad else None,
                              p90=round(ad[int(0.9 * len(ad))], 1) if ad else None),
                 length_s=dict(median=round(stt.median(lens), 3) if lens else None,
                               old_median=round(float(np.median(durs_s)), 3) if n else None))
    return [(t_new[k], lens[k], how[k]) for k in range(n)], stats
