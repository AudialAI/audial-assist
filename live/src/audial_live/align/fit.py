"""The song map: the author's fit2.py (reference/alignment/src/fit2.py) on the numpy port of his core.c (dsp.py).

His fit2 maps MIDI beats to audio seconds, audio = off + spb·beat, or his DP tempo warp where it clearly fits better.
Here every onset already comes as a time: x = where it would sound if the MIDI were right (`ClipTime.to_analysis`).
So the map is audio = offset + scale·x (+ his warp): x plays his beats and `scale` his spb (≈ 1 when the MIDI is close,
offset ≈ 0). The math is his; only the search starts near the identity (the MIDI was made in place: offset within
±2 bars, scale within 3 %, or about 2× / 0.5×) and runs his full search only when that fit is weak.

Three additions of mine, each one constant (see their comments), because a single part fitted on its own is easier to
fool than his joint songs: LUCK (a fit no better than the luckiest of many random alignments fails), DRIFT_HOLDOUT and
MIN_BETTER_FRAC (sloppy MIDI or noise isn't tempo drift). The near result also gets the benefit of the doubt over his
full search (FULL_GAIN).

In the product (mode="product"), x is counted from the earliest onset of the song (b = x − x0), so the near search's
offsets are where that first onset lands. mode="fit2" is his fit2.py decision for decision, for parity: his frame
(x from 0, i.e. his beats when x is beats and beat_s = 1), his full search only, none of the additions, his rounded
onsets, and core's numbers rounded the way fit2 writes and reads them. A beat (his beat-margin shifts, the DP unit) is
`beat_s` seconds of x. Constants keep his names or say which of his literals they are.
"""
from __future__ import annotations

import math
import statistics as stt
from dataclasses import dataclass, field

import numpy as np

from . import dsp

# --- fit2.py's constants
PH = (-0.25, -0.17, -0.11, -0.07, 0.07, 0.11, 0.17, 0.25)  # null shifts (s): timing z-score vs wrong alignments
BEAT_ALTS = (-8, -4, -2, -1, -0.5, 0.5, 1, 2, 4, 8)  # song beat margin: shifts by whole and half beats
PART_ALTS = (-2, -1, -0.5, 0.5, 1, 2)  # per-part beat margin
COVER, COVER_EXTRA = 0.35, 40.0  # full search: the notes reach past 35 % of the audio and end ≤ 40 s after it
OMIN, OMAX = -40.0, 60.0  # full search: offsets (s)
STEP_S = 0.04  # spb step: the last note moves 40 ms
NREF = 6  # coarse candidates refined on the 5 ms envelope
SPAN, LAM = 5.0, 200.0  # dtw boundary freedom (s) and smoothness (his SPAN / LAM environment defaults)
RES, DLO, DHI, ND = 0.01, 0.85, 1.15, 31  # dtw boundary step (s), unit duration range (× straight line), steps
UNIT_S = 2.0  # dtw unit ≈ 2 s: 2.0 / spb beats, rounded to a power of two (at least 1/4 beat)
CMP_W, CMP_MIN = 16.0, 8  # linear-vs-warp windows (s) and the notes a window needs
WARP_GAIN, WARP_ADD = 1.15, 0.03  # the warp fits clearly better: warp > 1.15 × linear + 0.03
DEV_MS, MIN_BETTER = 8.0, 2  # drift = the warp departs from a line by > 8 ms rms and is clearly better in ≥ 2 windows
# Mine (two guards on his drift rule; both measured on synthetic sloppy MIDI, both keep his three songs' verdicts):
# the windows judge the warp on notes it wasn't fitted to (2-fold, even/odd onsets), so a DP that only follows the
# MIDI's note-by-note sloppiness, or noise, isn't drift; and the clearly-better windows must also be at least a
# quarter of all windows (his Blues 16/20, Classic 11/12, House2 1/24), so two lucky windows in a long song aren't.
# DRIFT_HOLDOUT = False and MIN_BETTER_FRAC = 0 switch them off in the product; mode="fit2" (which ignores all
# three additions) is his fit2 exactly, frame and all.
DRIFT_HOLDOUT = True
MIN_BETTER_FRAC = 0.25
WIN, WIN_STEP, WIN_MIN = 8.0, 4.0, 6  # residual windows: 8 s every 4 s with ≥ 6 notes
WIN_RANGE, WIN_N, WIN_SD = 0.06, 25, 0.05  # their best extra shift within ±60 ms; z denominator floor
BPM_NUDGE = 1e-3  # his windows' local tempo: M(b + 1 + 1e-3) − M(b) per beat
PART_RANGE, PART_N, PART_SD = 0.05, 51, 0.02  # per-part shift within ±50 ms (2 ms steps); z denominator floor
OK_Z, OK_MARGIN = 4.0, 1.15  # verdict OK: z > 4 and margin > 1.15
CHECK_Z, CHECK_MARGIN = 2.0, 1.0  # verdict check: z > 2 and margin > 1.0; else fail
PER_BEAT = 96  # his onsets(): onsets that round to the same 1/96 beat are one
# Mine: luck. The search keeps the best of many thousands of alignments, so even unrelated audio gets a peak that beats
# his PH nulls by ~4σ (z > 4), and a beat margin far above 1 (a ratio of near-zero scores). The envelope is z-scored,
# so a random alignment of n onsets scores about 0 ± 1/√n; `strength` = score·√n counts those standard errors. Below
# LUCK a fit is luck: its verdict is fail, a near fit is weak, and drift isn't judged (his window rule compares scores
# near zero then). Measured luck: noise ≤ 5.5, unrelated clicks 4.3–6.7 (≤ 8.6 with 10–20 onsets); House2's weakest
# real part (Synth Pad, 0.595·√111) is 6.3, its others 20–93.
LUCK = 6.0

# --- the near search (spec step 4; not in fit2)
NEAR_SCALES = (1.0, 0.5, 2.0)  # scale bands: the MIDI's own tempo, and double / half speed
NEAR_RANGE = 0.03  # ± 3 % around each
NEAR_BARS = 2.0  # offsets within ± 2 bars
FULL_GAIN = 1.15  # the full search replaces a weak near fit only when its score is higher by this factor
SPAN_EDGE = 0.10  # spans_audio: first mapped note within the first 10 % and last within the last 10 % of the audio
#                  (of what its clip plays, when the part says: Part.span)
MIN_SPAN = 1.0  # s: floor for the notes' span (a single onset has none)
_EPS = 1e-9  # s: keeps coarse's offset grid on whole 50 ms cells in floating point


def onsets(x: np.ndarray, beat_s: float, rounded: bool = False) -> np.ndarray:
    """His onsets(): one entry per distinct start, sorted. Starts that round to the same 1/96 beat (beat_s seconds of
    x) are one onset. The earliest time of each is kept as is (x is seconds, and his 1/96-beat grid has no anchor in
    analysis time), or with rounded=True his rounded value (fit2 mode). NaN (outside the clip) is dropped."""
    x = np.sort(np.asarray(x, dtype=np.float64).ravel())
    x = x[np.isfinite(x)]
    if not len(x):
        return x
    q, i = np.unique(np.round(x / beat_s * PER_BEAT), return_index=True)
    return q / PER_BEAT * beat_s if rounded else x[i]


@dataclass(eq=False)
class Part:
    """One MIDI part and its audio: x = each onset's predicted analysis time (s) if the MIDI were right; env = the
    audio's onset envelope (dsp.onset_env, 5 ms frames); w = his weight (drums most); audio_len = audio seconds (his
    search's L); span = the analysis seconds (start, end) the audio clip plays, for spans_audio (None: 0–audio_len)."""
    name: str
    x: np.ndarray
    env: np.ndarray
    w: float
    audio_len: float
    span: tuple[float, float] | None = None

    def __post_init__(self):
        x = np.asarray(self.x, dtype=np.float64).ravel()
        self.x = np.sort(x[np.isfinite(x)])
        self.env = np.asarray(self.env, dtype=np.float32)
        if not len(self.x):
            raise ValueError(f"{self.name}: no onsets to fit")


@dataclass
class SongMap:
    """fit2's report. `map(x)` = analysis seconds of x: offset + scale·x, or his piecewise warp through `anchors`
    ((x, seconds) every `unit` seconds of x) when `drift`. A part sits at map(x) + its dt_ms / 1000."""
    scale: float
    offset: float
    drift: bool
    z: float
    beat_margin: float
    searched: str  # "near" | "full": which search's fit won
    windows: list[dict]  # his residual windows: t, resid_ms, z, bpm (local tempo, beat = beat_s of x)
    parts: list[dict]  # his per-part report (+ name, onsets, strength, spans_audio)
    score: float = 0.0
    strength: float = 0.0  # score·√(onsets): random-alignment standard errors (see LUCK)
    warp_dev_ms: float = 0.0
    warp_vs_linear: list[dict] = field(default_factory=list)
    unit: float = 0.0
    anchors: list[tuple[float, float]] | None = None
    alternatives: list[dict] = field(default_factory=list)

    def map(self, x: np.ndarray) -> np.ndarray:
        x = np.asarray(x, dtype=np.float64)
        if not self.anchors:
            return self.offset + self.scale * x
        a = np.asarray(self.anchors, dtype=np.float64)
        return _anchored(x - a[0, 0], self.unit, a[:, 1])


def _seg(b: np.ndarray, U: float, n: int) -> np.ndarray:
    """His segment index: min(max(int(b // U), 0), n - 2)."""
    return np.clip(np.nan_to_num(np.floor_divide(b, U)), 0, n - 2).astype(np.intp)


def _piecewise(b: np.ndarray, U: float, T: np.ndarray) -> np.ndarray:
    """His Mw(b): the DP boundary times T every U, Tw[k] + (Tw[k+1] − Tw[k])·(b/U − k); the end segments extrapolate."""
    b = np.asarray(b, dtype=np.float64)
    k = _seg(b, U, len(T))
    return T[k] + (T[k + 1] - T[k]) * (b / U - k)


def _anchored(b: np.ndarray, U: float, T: np.ndarray) -> np.ndarray:
    """His M(b) once drift is on: the same segments, t0 + (t1 − t0)·(b − b0)/(b1 − b0) between anchors b0 = U·k."""
    b = np.asarray(b, dtype=np.float64)
    k = _seg(b, U, len(T))
    b0, b1 = U * k, U * (k + 1)
    return T[k] + (T[k + 1] - T[k]) * (b - b0) / (b1 - b0)


class _Core:
    """The calls into dsp (his core.c). his=True sees them as fit2 does: it writes beats and times into its cfg files
    as %.5f and reads core's printed results back (grid "%.5f %.7f %.5f", coarse "%.5f %.7f %.4f", dtw "%.5f")."""

    def __init__(self, his: bool):
        self.his = his

    def stem(self, env: np.ndarray, w: float, b: np.ndarray) -> dsp.Stem:
        b = np.asarray(b, dtype=np.float64)
        if self.his:
            b = np.array([float(f"{v:.5f}") for v in b])
        return dsp.Stem(env, w, b)

    def score(self, stems, s: float, o: float) -> float:
        v = dsp.score(stems, s, o)
        return round(v, 5) if self.his else v

    def grid(self, stems, *a) -> tuple[float, float, float]:
        q, s, o = dsp.grid(stems, *a)
        return (round(q, 5), round(s, 7), round(o, 5)) if self.his else (q, s, o)

    def coarse(self, stems, *a) -> list[tuple[float, float, float]]:
        c = dsp.coarse(stems, *a)
        return sorted(((round(q, 5), round(s, 7), round(o, 4)) for q, s, o in c), reverse=True) if self.his else c

    def dtw(self, stems, *a) -> np.ndarray:
        T = dsp.dtw(stems, *a)
        return np.array([round(float(v), 5) for v in T]) if self.his else T


def _refine(C: _Core, stems: list[dsp.Stem], cands: list[tuple[float, float, float]], step: float):
    """His step 2: each of the best few coarse candidates on the 5 ms envelope, a 61 × 41 grid then a 21 × 13 one."""
    ref = []
    for _, s, o in cands[:NREF]:
        a = C.grid(stems, s - 3 * step, s + 3 * step, 61, o - 0.1, o + 0.1, 41)
        a = C.grid(stems, a[1] - step / 10, a[1] + step / 10, 21, a[2] - 0.006, a[2] + 0.006, 13)
        ref.append(a)
    return sorted(ref, reverse=True)


def _near_cands(C: _Core, stems, x0: float, step: float, bar_s: float):
    """Coarse candidates around the identity: the first onset within ±NEAR_BARS bars of x0, each scale band."""
    lo = math.floor((x0 - NEAR_BARS * bar_s) / dsp.CH)
    hi = math.ceil((x0 + NEAR_BARS * bar_s) / dsp.CH)
    out = []
    for c in NEAR_SCALES:
        out += C.coarse(stems, c * (1 - NEAR_RANGE), c * (1 + NEAR_RANGE), step,
                        lo * dsp.CH + _EPS, hi * dsp.CH + dsp.CH / 2)
    return sorted(out, reverse=True)


def _full_cands(C: _Core, parts: list[Part], ons: list[np.ndarray], L: float, x0: float):
    """His full search, in his frame (x from the audio's start, like his beats from the song's start): every scale
    that keeps the notes over the audio, offsets −40…60 s. Returned in the frame that starts at x0."""
    maxb = max(max(float(o[-1]) for o in ons), MIN_SPAN)
    stems = [C.stem(p.env, p.w, o) for p, o in zip(parts, ons)]
    cands = C.coarse(stems, COVER * L / maxb, (L + COVER_EXTRA) / maxb, STEP_S / maxb, OMIN, OMAX)
    return [(sc, s, o + s * x0) for sc, s, o in cands] if x0 else cands


def _held_out(C: _Core, parts: list[Part], bs: list[np.ndarray], U: float, s: float, off: float, span: float,
              lam: float, KU: int) -> list[np.ndarray]:
    """Where the DP warp puts each onset when that onset took no part in the warp: two warps, one from the even and
    one from the odd onsets of every part, each placing the other half. A real tempo change moves the held-out notes
    too; fitting the notes' own jitter (or noise) doesn't."""
    out = [np.empty(len(b)) for b in bs]
    for h in (0, 1):
        fit_on = [(p, b[1 - h::2]) for p, b in zip(parts, bs) if len(b[1 - h::2])]
        if not fit_on:  # one onset in all: the other half's warp is the line itself
            for o, b in zip(out, bs):
                o[h::2] = off + s * b[h::2]
            continue
        Th = C.dtw([C.stem(p.env, p.w, b) for p, b in fit_on], U, s, off, span, RES, DLO, DHI, ND, lam, KU)
        for o, b in zip(out, bs):
            o[h::2] = _piecewise(b[h::2], U, Th)
    return out


def _confidence(C: _Core, stems, best: float, s: float, o: float, beat_s: float, his: bool) -> tuple[float, float]:
    """His song-level timing z (best vs the PH shifts) and beat margin (vs shifts by BEAT_ALTS beats). fit2 divides by
    the raw best alternative; the product guards a zero or negative one."""
    null = [C.score(stems, s, o + d) for d in PH]
    z = (best - stt.mean(null)) / (stt.pstdev(null) + 1e-9)
    alt = max(C.score(stems, s, o + s * beat_s * k) for k in BEAT_ALTS)
    if his:
        return float(z), (best / alt if alt else math.copysign(math.inf, best))
    return float(z), float(best / max(alt, 1e-6))


def _verdict(z: float, margin: float, strength: float, luck: float) -> str:
    if luck > 0 and strength < luck:
        return "fail"
    if z > OK_Z and margin > OK_MARGIN:
        return "OK"
    if z > CHECK_Z and margin > CHECK_MARGIN:
        return "check"
    return "fail"


def _credible(score: float, n_eff: float, luck: float) -> bool:
    """Above luck (always, with luck off): only then is drift judged."""
    return luck <= 0 or score * math.sqrt(n_eff) >= luck


def fit_song(parts: list[Part], near: bool = True, *, bar_s: float, beat_s: float, span: float = SPAN,
             lam: float = LAM, mode: str = "product") -> SongMap:
    """His fit2 for one song: all parts fitted together against their own audio (weights `w`). `bar_s` / `beat_s`:
    seconds of x per bar / beat at the song tempo (the near search's ±2 bars; his beat-margin shifts and DP unit).
    `near=False` runs only his full search. `span` / `lam`: his SPAN / LAM for the DP warp.
    mode="fit2": his fit2.py exactly (see the module doc; `near` and bar_s are not used). With his MIDI beats as x and
    beat_s = 1, scale is his spb and the report his report_<song>.json."""
    if mode not in ("product", "fit2"):
        raise ValueError(f"unknown mode {mode!r}")
    if not parts:
        raise ValueError("no parts to fit")
    if any(not p.w > 0 for p in parts):
        raise ValueError("part weights must be positive")
    his = mode == "fit2"
    C = _Core(his)
    luck, holdout, frac = (0.0, False, 0.0) if his else (LUCK, DRIFT_HOLDOUT, MIN_BETTER_FRAC)
    ons = [onsets(p.x, beat_s, rounded=his) for p in parts]
    x0 = 0.0 if his else min(float(o[0]) for o in ons)
    L = max(float(p.audio_len) for p in parts)
    bs = [o - x0 for o in ons] if x0 else ons
    maxb = max(max(float(b[-1]) for b in bs), MIN_SPAN)
    stems = [C.stem(p.env, p.w, b) for p, b in zip(parts, bs)]
    step = STEP_S / maxb
    W = sum(p.w for p in parts)
    n_eff = W * W / sum(p.w * p.w / len(b) for p, b in zip(parts, bs))  # a weighted score's 1/σ² under luck

    # --- 1-2. search: near the identity first; his full search when that is weak (or near=False, or fit2)
    ref, searched, z, margin = [], "full", 0.0, 0.0
    if near and not his:
        ref = _refine(C, stems, _near_cands(C, stems, x0, step, bar_s), step)
        searched = "near"
        z, margin = _confidence(C, stems, *ref[0], beat_s, his)
    if not ref or z < OK_Z or margin < OK_MARGIN or not _credible(ref[0][0], n_eff, luck):
        full = _refine(C, stems, _full_cands(C, parts, ons, L, x0), step)
        n0 = ref[0][0] if ref else -math.inf
        if full and (not ref or full[0][0] > n0 + (FULL_GAIN - 1) * abs(n0)):
            ref, searched = full, "full"
            z, margin = _confidence(C, stems, *ref[0], beat_s, his)
    if not ref:
        raise ValueError("no alignment candidates")
    sc, s, off = ref[0]

    # --- 3. tempo tracking: DP warp over units of ~2 s; used only where it clearly beats the straight line
    spb = s * beat_s  # audio seconds per MIDI beat (his spb)
    U = beat_s * 2.0 ** round(math.log2(max(0.25, UNIT_S / spb)))
    KU = int(maxb // U) + 2
    T = C.dtw(stems, U, s, off, span, RES, DLO, DHI, ND, lam, KU)
    xs = [U * k for k in range(len(T))]  # his line fit, in his arithmetic
    Tl = [float(v) for v in T]
    n = len(xs)
    mx, my = sum(xs) / n, sum(Tl) / n
    sl = sum((a - mx) * (b - my) for a, b in zip(xs, Tl)) / sum((a - mx) ** 2 for a in xs)
    ic = my - sl * mx
    inner = [b - (ic + sl * a) for a, b in zip(xs, Tl) if a <= maxb]
    dev_rms = math.sqrt(sum(d * d for d in inner) / len(inner)) * 1000
    placed = _held_out(C, parts, bs, U, s, off, span, lam, KU) if holdout else [_piecewise(b, U, T) for b in bs]
    cmp = []
    t = 0.0
    while t < L:
        lin, warp = [], []
        for p, b, wb in zip(parts, bs, placed):
            tl = off + s * b
            sel = (t <= tl) & (tl < t + CMP_W)
            if sel.any():
                lin.append(C.stem(p.env, p.w, tl[sel]))
                warp.append(C.stem(p.env, p.w, wb[sel]))
        if sum(len(st.b) for st in lin) >= CMP_MIN:
            cmp.append((t, C.score(lin, 1, 0), C.score(warp, 1, 0)))
        t += CMP_W
    better = [c for c in cmp if c[2] > c[1] * WARP_GAIN + WARP_ADD]
    drift = _credible(sc, n_eff, luck) and dev_rms > DEV_MS and len(better) >= max(MIN_BETTER, frac * len(cmp))

    def M(b):
        return _anchored(b, U, T) if drift else off + s * np.asarray(b, dtype=np.float64)

    # --- residual check: 8 s windows, best extra shift within ±60 ms of the map, and its confidence
    mapped = [M(b) for b in bs]
    win = []
    t = 0.0
    while t < L:
        sub = []
        for p, tt in zip(parts, mapped):
            sel = (t <= tt) & (tt < t + WIN)
            if sel.any():
                sub.append(C.stem(p.env, p.w, tt[sel]))
        if sum(len(st.b) for st in sub) >= WIN_MIN:
            g = C.grid(sub, 1, 1, 1, -WIN_RANGE, WIN_RANGE, WIN_N)
            nl = [C.score(sub, 1, g[2] + d) for d in PH]
            bc = (t + WIN / 2 - off) / s
            bpm = 60 / float(M(BPM_NUDGE * beat_s + bc + beat_s) - M(bc)) if drift else 60 / spb
            wz = (g[0] - stt.mean(nl)) / (stt.pstdev(nl) + WIN_SD)
            win.append(dict(t=t + WIN / 2, resid_ms=round(g[2] * 1000), z=round(wz, 1), bpm=round(bpm, 2)))
        t += WIN_STEP

    # --- 4. per-part refinement (±50 ms) and score vs. null
    rep = []
    for p, b, tt in zip(parts, bs, mapped):
        st = [C.stem(p.env, 1, tt)]
        g = C.grid(st, 1, 1, 1, -PART_RANGE, PART_RANGE, PART_N)
        nl = [C.score(st, 1, g[2] + d) for d in PH]
        pz = (g[0] - stt.mean(nl)) / (stt.pstdev(nl) + PART_SD)
        alts = [C.score([C.stem(p.env, 1, M(b + k * beat_s))], 1, g[2]) for k in PART_ALTS]
        pm = g[0] / max(1e-6, max(alts))
        first, last = float(tt[0]) + g[2], float(tt[-1]) + g[2]
        a0, a1 = (float(v) for v in p.span) if p.span is not None else (0.0, float(p.audio_len))
        edge = SPAN_EDGE * (a1 - a0)
        strength = g[0] * math.sqrt(len(b))
        rep.append(dict(name=p.name, onsets=len(b), dt_ms=round(g[2] * 1000, 1), score=round(g[0], 3), z=round(pz, 1),
                        beat_margin=round(pm, 2), best_shift_beats=PART_ALTS[alts.index(max(alts))],
                        first_note_s=round(first, 2), last_note_s=round(last, 2), audio_len_s=round(a1 - a0, 1),
                        audio_span_s=[round(a0, 2), round(a1, 2)],
                        spans_audio=bool(last >= a1 - edge and first <= a0 + edge),
                        strength=round(strength, 1), verdict=_verdict(pz, pm, strength, luck)))

    return SongMap(scale=float(s), offset=float(off - s * x0), drift=bool(drift), z=float(z), beat_margin=float(margin),
                   searched=searched, windows=win, parts=rep, score=float(sc), strength=float(sc * math.sqrt(n_eff)),
                   warp_dev_ms=round(dev_rms, 1),
                   warp_vs_linear=[dict(t=c[0], linear=round(c[1], 3), warp=round(c[2], 3)) for c in cmp], unit=float(U),
                   anchors=[(float(x0 + a), b) for a, b in zip(xs, Tl)] if drift else None,
                   alternatives=[dict(scale=float(a[1]), offset=float(a[2] - a[1] * x0), score=float(a[0])) for a in ref[1:4]])
