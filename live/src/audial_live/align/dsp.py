"""The author's C helpers ported to numpy (reference/alignment/src), plus the ffmpeg band filters of his House2 session.

- core.c: `onset_env` (env), `Stem` + `score`, `grid`, `coarse`, `dtw`
- bandenv.c: `band_env`;  pitchenv.c: `pitch_env`;  xc.c: `xcorr`
- ffmpeg `-af highpass=…,lowpass=…`: `biquad`, `band_filter`, `band_signal`, `BANDS`, `MONO`
- ffmpeg `-ar 20000` (libswresample's defaults): `resample`

Constants keep his names (SR, HOP, HS, CH, P, K); the per-file W/R/HOP he reuses get a prefix (ENV_W, PITCH_HOP…).
The envelopes work on the 20 kHz mono signal `decode.load` returns; his band envelopes are
`band_env(band_signal(decode.load_native(f)…, chain), win)`. Checked against his C and ffmpeg: tests/align/test_dsp.py.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

SR = 20000   # analysis rate (his `ffmpeg -ar 20000`)
HOP = 100    # core.c: samples per envelope frame
HS = 0.005   # core.c: seconds per envelope frame
ENV_W = 1024  # core.c env: FFT window
ENV_R = 100   # core.c env: local mean over ±1 s
CH = 0.05    # core.c coarse: 50 ms cells
P = 10       # core.c coarse: envelope frames per cell
K = 12       # core.c coarse: candidates kept
BAND_HOP = 20             # bandenv.c: 1 ms hop
PITCH_HOP = 40            # pitchenv.c: 2 ms hop
PITCH_WINDOWS = (4096, 2048, 1024)  # pitchenv.c: f0 < 100 Hz, < 260 Hz, else
Q = 0.707    # ffmpeg highpass/lowpass default width (Q), 2 poles

# Filter chain and band-energy window (samples at 20 kHz) per drum band, from his House2 session's commands.
BANDS = {"low": ([("highpass", 30), ("lowpass", 120), ("lowpass", 120)], 160),
         "mid": ([("highpass", 200), ("lowpass", 2500)], 80),
         "high": ([("highpass", 6000), ("highpass", 6000)], 40),
         "full": ([], 60)}
# Single-voice envelope filters (his MONO=…), used with band_env(…, 160).
MONO = {"bass": [("highpass", 30), ("lowpass", 400)], "vocals": [("highpass", 150), ("lowpass", 5000)]}

_CHUNK = 1 << 22  # samples per STFT block (bounds memory on long files)


def _frames(x: np.ndarray, w: int, hop: int) -> np.ndarray:
    """View of centred frames: frame f covers x[f*hop - w/2 : f*hop + w/2], zeros outside (as his C)."""
    xp = np.concatenate([np.zeros(w // 2, np.float32), x, np.zeros(w // 2, np.float32)])
    return np.lib.stride_tricks.sliding_window_view(xp, w)[::hop]


def _hann(w: int) -> np.ndarray:
    return 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(w) / w)


def onset_env(x: np.ndarray) -> np.ndarray:
    """core.c `env`: 5 ms spectral flux of log(1 + 1000·|X|), 1 s local mean removed, z-scored, clipped to [-1, 6]."""
    x = np.asarray(x, dtype=np.float32)
    F = len(x) // HOP
    if F == 0:
        return np.zeros(0, np.float32)
    frames, win = _frames(x, ENV_W, HOP), _hann(ENV_W)
    e = np.empty(F)
    prev = np.zeros(ENV_W // 2 - 1)
    step = max(1, _CHUNK // ENV_W)
    for a in range(0, F, step):
        b = min(F, a + step)
        m = np.log1p(1000 * np.abs(np.fft.rfft(frames[a:b] * win, axis=1)[:, 1:ENV_W // 2]))
        e[a:b] = np.maximum(np.diff(m, axis=0, prepend=prev[None, :]), 0).sum(axis=1)
        prev = m[-1]
    f = np.arange(F)
    lo, hi = np.maximum(f - ENV_R, 0), np.minimum(f + ENV_R, F - 1)
    cs = np.concatenate([[0.0], np.cumsum(e)])
    o = e - (cs[hi + 1] - cs[lo]) / (hi - lo + 1)
    mu = o.sum() / F
    sd = math.sqrt(max((o * o).sum() / F - mu * mu, 0.0)) + 1e-9
    return np.clip(((o - mu) / sd).astype(np.float32), -1, 6)


@dataclass(eq=False)
class Stem:
    """One part in the song fit (a core.c CFG entry): its onset envelope (5 ms frames), weight, and note beats."""
    env: np.ndarray
    w: float
    b: np.ndarray

    def __post_init__(self):
        self.env = np.asarray(self.env, dtype=np.float32)
        self.b = np.asarray(self.b, dtype=np.float64).ravel()
        if self.b.size == 0:
            raise ValueError("a stem needs at least one beat")
        self._e = self.env.astype(np.float64)


def _ev(s: Stem, t: np.ndarray) -> np.ndarray:
    """core.c `ev`: the envelope at time t (linear interpolation), -0.5 outside it."""
    t = np.asarray(t, dtype=np.float64)
    e = s._e
    if len(e) < 2:
        return np.full(t.shape, -0.5)
    k = t / HS
    i = np.floor(k)
    ok = (i >= 0) & (i + 1 < len(e))
    ii = np.where(ok, i, 0).astype(np.intp)
    fr = k - i
    with np.errstate(invalid="ignore"):
        v = e[ii] * (1 - fr) + e[ii + 1] * fr
    return np.where(ok, v, -0.5)


def _scores(stems: list[Stem], spb: float, offs: np.ndarray) -> np.ndarray:
    tot, wt = np.zeros(len(offs)), 0.0
    for s in stems:
        step = max(1, (1 << 20) // len(s.b))
        a = np.concatenate([_ev(s, offs[c:c + step, None] + spb * s.b[None, :]).sum(axis=1)
                            for c in range(0, len(offs), step)])
        tot += s.w * a / len(s.b)
        wt += s.w
    return tot / wt


def score(stems: list[Stem], spb: float, off: float) -> float:
    """core.c `score`: weighted mean envelope value at every stem's notes (time = off + spb·beat)."""
    return float(_scores(stems, spb, np.array([float(off)]))[0])


def _lin(a: float, b: float, n: int, i: int) -> float:
    return a + (b - a) * i / (n - 1) if n > 1 else a


def grid(stems: list[Stem], spb0: float, spb1: float, nspb: int, off0: float, off1: float, noff: int
         ) -> tuple[float, float, float]:
    """core.c `grid`: the best (score, spb, off) on an nspb × noff grid (first best on ties, as his loop)."""
    offs = np.array([_lin(off0, off1, noff, j) for j in range(noff)])
    best, bs, bo = -1e9, 0.0, 0.0
    for i in range(nspb):
        spb = _lin(spb0, spb1, nspb, i)
        q = _scores(stems, spb, offs)
        j = int(np.argmax(q))
        if q[j] > best:
            best, bs, bo = float(q[j]), spb, float(offs[j])
    return best, bs, bo


def _lround(v: np.ndarray) -> np.ndarray:
    """C lround: round half away from zero."""
    r = np.trunc(v)
    return (r + np.where(np.abs(v - r) >= 0.5, np.sign(v), 0)).astype(np.int64)


def _coarse_env(e: np.ndarray) -> np.ndarray:
    """core.c coarse: 50 ms max-pool of the 5 ms envelope, then a [1/4, 1/2, 1/4] blur (edges repeated)."""
    cn = len(e) // P
    if cn == 0:
        return np.zeros(0, np.float32)
    m = np.maximum(e[:cn * P].reshape(cn, P).max(axis=1), np.float32(-1)).astype(np.float64)
    a, d = np.concatenate([m[:1], m[:-1]]), np.concatenate([m[1:], m[-1:]])
    return (0.25 * a + 0.5 * m + 0.25 * d).astype(np.float32)


def coarse(stems: list[Stem], smin: float, smax: float, sstep: float, omin: float, omax: float
           ) -> list[tuple[float, float, float]]:
    """core.c `coarse`: FFT cross-correlation of the notes with the 50 ms envelopes for every spb from smin to smax
    (step sstep) and offset omin..omax (50 ms), minus his out-of-range penalty. Returns his top-12 list (near-duplicate
    candidates merged as in his loop), best first."""
    if sstep <= 0:
        raise ValueError("sstep must be positive")
    S = len(stems)
    ce = [_coarse_env(s.env) for s in stems]
    maxn = max(len(c) for c in ce)
    oz = math.ceil(-omin / CH)
    N = 1
    while N < 4 * maxn + 2 * oz:
        N <<= 1
    spbs = []
    spb = smin
    while spb <= smax:  # his loop accumulates spb += sstep
        spbs.append(spb)
        spb += sstep
    nd = min(int((omax - omin) / CH), N - 1)
    # His circular correlation has size N; any size that holds every note (k) plus every lag (d) gives the same
    # numbers, and a smaller one is ~4x faster.
    kmax = max(int(_lround(np.array([spbs[-1] * float(s.b.max()) / CH]))[0]) for s in stems) if spbs else 0
    Nf = 1
    while Nf < max(kmax + nd + 1, oz + maxn):
        Nf <<= 1
    Nf = min(Nf, N)
    w = np.array([s.w for s in stems], dtype=np.float64)
    wt = w.sum()
    E = np.zeros((S, Nf))
    for si, c in enumerate(ce):
        k = np.arange(len(c)) + oz
        ok = (k >= 0) & (k < Nf)
        E[si, k[ok]] = c[ok]
    Ehat = np.fft.rfft(E, axis=1) * w[:, None]
    offs = omin + np.arange(nd + 1) * CH
    lens = np.array([len(s.env) * HS for s in stems])[None, :, None]
    blast = np.array([s.b[-1] for s in stems])[None, :, None]
    ts, tp, to = [-1e9] * K, [0.0] * K, [0.0] * K
    B = max(1, (1 << 22) // (S * Nf))
    for a0 in range(0, len(spbs), B):
        sp = np.array(spbs[a0:a0 + B])
        flat, wts = [], []
        for si, s in enumerate(stems):
            k = _lround(sp[:, None] * s.b[None, :] / CH)
            ok = (k >= 0) & (k < N)
            rows = np.broadcast_to(np.arange(len(sp))[:, None], k.shape)
            flat.append(((rows * S + si) * Nf + k)[ok])
            wts.append(np.full(int(ok.sum()), 1.0 / len(s.b)))
        T = np.bincount(np.concatenate(flat), np.concatenate(wts), minlength=len(sp) * S * Nf).reshape(len(sp), S, Nf)
        A = (np.conj(np.fft.rfft(T, axis=2)) * Ehat[None]).sum(axis=1)
        q = np.fft.irfft(A, n=Nf, axis=1)[:, :nd + 1] / wt
        t0 = offs[None, None, :]
        t1 = t0 + sp[:, None, None] * blast
        out = np.where(t0 < 0, -t0, 0) + np.where(t1 > lens, t1 - lens, 0)
        pen = (w[None, :, None] * 0.5 * np.minimum(1, out / (t1 - t0 + 1e-9))).sum(axis=1)
        q -= pen / wt
        for bi in range(len(sp)):  # his top-K update, in his order; only candidates above the current minimum matter
            spb, row = float(sp[bi]), q[bi]
            for d in np.flatnonzero(row > min(ts)):
                qd, off = float(row[d]), float(offs[d])
                mi = ts.index(min(ts))
                if qd > ts[mi]:
                    dup = -1
                    for i in range(K):
                        if abs(tp[i] - spb) < sstep * 20 and abs(to[i] - off) < 0.3 and ts[i] > -1e8:
                            dup = i
                    if dup >= 0:
                        if qd > ts[dup]:
                            ts[dup], tp[dup], to[dup] = qd, spb, off
                    else:
                        ts[mi], tp[mi], to[mi] = qd, spb, off
    return sorted(((ts[i], tp[i], to[i]) for i in range(K) if ts[i] > -1e8), reverse=True)


def dtw(stems: list[Stem], U: float, spb: float, off: float, span: float, res: float, dlo: float, dhi: float,
        nd: int, lam: float, KU: int) -> np.ndarray:
    """core.c `dtw`: dynamic-programming tempo warp. KU units of U beats; each unit boundary may sit within ±span
    (step res) of the straight line off + spb·U·k; unit durations from dlo..dhi × spb·U (nd steps, log-spaced),
    rewarded by the envelope at the notes and penalised by lam·log(d/d_prev)² and 0.02·lam·log(d/D0)².
    Returns the KU+1 boundary times."""
    NT = int(2 * span / res) + 1
    D0 = spb * U
    dur = np.array([D0 * math.exp(math.log(dlo) + (math.log(dhi) - math.log(dlo)) * j / (nd - 1)) for j in range(nd)])
    pen = np.array([[lam * math.log(dur[dj] / dur[pj]) * math.log(dur[dj] / dur[pj]) for pj in range(nd)]
                    for dj in range(nd)])
    pull = np.array([0.02 * lam * math.log(d / D0) * math.log(d / D0) for d in dur])
    wt = sum(s.w for s in stems)
    units = []  # per stem: unit index and fractional position of each note
    for s in stems:
        u = s.b / U
        k = np.floor(u)
        ok = (k >= 0) & (k < KU)
        units.append((k[ok].astype(np.int64), u[ok] - k[ok]))
    tis = np.arange(NT)
    V = np.zeros((NT, nd))
    bp = np.zeros((KU + 1, NT, nd), dtype=np.int64)
    for k in range(KU):
        pk, pk1 = off + D0 * k, off + D0 * (k + 1)
        tk = pk + tis * res - span
        r = np.zeros((NT, nd))
        for si, s in enumerate(stems):
            uf = units[si][1][units[si][0] == k]
            if not len(uf):
                continue
            a = np.zeros((NT, nd))
            for c in range(0, len(uf), 32):
                a += _ev(s, tk[:, None, None] + dur[None, :, None] * uf[None, None, c:c + 32]).sum(axis=2)
            r += s.w * a / len(s.b) * KU
        r /= wt
        val3 = ((V[:, None, :] + r[:, :, None]) - (pen[None] if k > 0 else 0.0)) - pull[None, :, None]
        arg = val3.argmax(axis=2)
        val = np.take_along_axis(val3, arg[..., None], 2)[..., 0]
        src = tis[:, None] * nd + arg
        ti1 = _lround(((tk[:, None] + dur[None, :]) - pk1 + span) / res)
        ok = (ti1 >= 0) & (ti1 < NT)
        V2 = np.full((NT, nd), -1e18)
        for dj in range(nd):
            rows = np.flatnonzero(ok[:, dj])
            tgt, vv = ti1[rows, dj], val[rows, dj]
            if len(tgt) > 1 and np.any(np.diff(tgt) <= 0):  # two starts landing on one boundary: his loop order
                for ti, q, v in zip(rows, tgt, vv):
                    if v > V2[q, dj]:
                        V2[q, dj], bp[k + 1, q, dj] = v, src[ti, dj]
            else:
                better = vv > V2[tgt, dj]
                V2[tgt[better], dj] = vv[better]
                bp[k + 1, tgt[better], dj] = src[rows[better], dj]
        V = V2
    q = int(np.argmax(V.ravel()))
    T = np.empty(KU + 1)
    for k in range(KU, -1, -1):
        T[k] = off + D0 * k + (q // nd) * res - span
        if k > 0:
            q = int(bp[k].ravel()[q])
    return T


def band_env(x: np.ndarray, win: int) -> np.ndarray:
    """bandenv.c: mean energy in dB over a centred window of `win` samples, every 1 ms."""
    x = np.asarray(x, dtype=np.float32)
    n = len(x)
    cs = np.zeros(n + 1)
    np.cumsum(x.astype(np.float64) ** 2, out=cs[1:])
    c = np.arange(0, n, BAND_HOP)
    a, b = np.maximum(c - win // 2, 0), np.minimum(c + win // 2, n)
    return (10 * np.log10((cs[b] - cs[a]) / (b - a + 1e-9) + 1e-12)).astype(np.float32)


def _pitch_window(p: int) -> int:
    f0 = 440 * math.pow(2, (p - 69) / 12.0)
    return PITCH_WINDOWS[0] if f0 < 100 else (PITCH_WINDOWS[1] if f0 < 260 else PITCH_WINDOWS[2])


def _pitch_bins(p: int, W: int) -> dict[int, float]:
    """pitchenv.c: FFT bins within ±50 cents of harmonics 1–4 (below 9 kHz), each weighted 1/h."""
    f0 = 440 * math.pow(2, (p - 69) / 12.0)
    out: dict[int, float] = {}
    for h in range(1, 5):
        fh = f0 * h
        if fh > 9000:
            break
        k0 = math.floor(fh * math.pow(2, -50 / 1200.0) / SR * W)
        k1 = math.ceil(fh * math.pow(2, 50 / 1200.0) / SR * W)
        for k in range(max(k0, 1), min(k1, W // 2 - 1) + 1):
            out[k] = out.get(k, 0.0) + 1.0 / h
    return out


def pitch_env(x: np.ndarray, pitches: list[int]) -> dict[int, np.ndarray]:
    """pitchenv.c: per MIDI pitch, dB energy every 2 ms at its harmonics (window 4096 / 2048 / 1024 by f0)."""
    x = np.asarray(x, dtype=np.float32)
    F = len(x) // PITCH_HOP
    uniq = list(dict.fromkeys(int(p) for p in pitches))
    out: dict[int, np.ndarray] = {}
    for W in PITCH_WINDOWS:
        ps = [p for p in uniq if _pitch_window(p) == W]
        if not ps:
            continue
        bins = [_pitch_bins(p, W) for p in ps]
        cols = sorted(set().union(*bins))
        e = np.zeros((F, len(ps)))
        if cols and F:
            wm = np.zeros((len(cols), len(ps)))
            for j, bm in enumerate(bins):
                for k, v in bm.items():
                    wm[cols.index(k), j] = v
            idx = np.array(cols)
            frames, win = _frames(x, W, PITCH_HOP), _hann(W)
            step = max(1, _CHUNK // W)
            for a in range(0, F, step):
                b = min(F, a + step)
                spec = np.fft.rfft(frames[a:b] * win, axis=1)[:, idx]
                e[a:b] = (spec.real ** 2 + spec.imag ** 2) @ wm
        for j, p in enumerate(ps):
            out[p] = (10 * np.log10(e[:, j] + 1e-9)).astype(np.float32)
    return {p: out[p] for p in uniq}


def xcorr(a: np.ndarray, b: np.ndarray, rate: float, t0: float, t1: float, maxlag_s: float, center: int
          ) -> tuple[int, float]:
    """xc.c: the lag (samples, b relative to a: b[i + lag] ≈ a[i]) within center ± maxlag_s that maximises the
    normalised correlation over a's span t0..t1; returns (lag, score)."""
    a, b = np.asarray(a, dtype=np.float64), np.asarray(b, dtype=np.float64)
    i0, i1 = max(int(t0 * rate), 0), min(int(t1 * rate), len(a))
    L, C = int(maxlag_s * rate), int(center)
    seg = a[i0:max(i0, i1)]
    La, nl = len(seg), 2 * L + 1
    if La == 0:
        return C - L, 0.0
    lo, nb = i0 + C - L, La + 2 * L
    bseg = np.zeros(nb)
    s0, s1 = max(lo, 0), min(lo + nb, len(b))
    if s1 > s0:
        bseg[s0 - lo:s1 - lo] = b[s0:s1]
    n = 1 << (nb - 1).bit_length()
    s = np.fft.irfft(np.conj(np.fft.rfft(seg, n)) * np.fft.rfft(bseg, n), n)[:nl]
    cs = np.concatenate([[0.0], np.cumsum(bseg * bseg)])
    eb = np.maximum(cs[La:La + nl] - cs[:nl], 0)
    sc = s / np.sqrt(float(seg @ seg) * eb + 1e-12)
    m = int(np.argmax(sc))
    return C - L + m, float(sc[m])


def biquad(x: np.ndarray, kind: str, f: float, sr: int = SR, out: np.ndarray | None = None) -> np.ndarray:
    """ffmpeg's `highpass`/`lowpass` at their defaults: 2-pole RBJ-cookbook biquad, Q 0.707, direct form, causal,
    zero initial state. Exact recursion, evaluated block-wise (no Python loop per sample). `out` (float32, len(x)) may
    be x itself: each pass reads its input chunk before writing it."""
    w0 = 2 * math.pi * f / sr
    alpha, cw = math.sin(w0) / (2 * Q), math.cos(w0)
    if kind == "highpass":
        b0, b1, b2 = (1 + cw) / 2, -(1 + cw), (1 + cw) / 2
    elif kind == "lowpass":
        b0, b1, b2 = (1 - cw) / 2, 1 - cw, (1 - cw) / 2
    else:
        raise ValueError(f"unknown filter kind {kind!r}")
    a0, a1, a2 = 1 + alpha, -2 * cw, 1 - alpha
    b0, b1, b2, c1, c2 = b0 / a0, b1 / a0, b2 / a0, -a1 / a0, -a2 / a0
    x = np.asarray(x)
    out = np.empty(len(x), np.float32) if out is None else out
    kern = _ar2_kernels(c1, c2)
    x1 = x2 = y1 = y2 = 0.0  # x[-1], x[-2], y[-1], y[-2] carried between chunks
    for a in range(0, len(x), _AR_CHUNK):
        xc = np.asarray(x[a:a + _AR_CHUNK], dtype=np.float64)
        w = b0 * xc
        w[1:] += b1 * xc[:-1]
        w[2:] += b2 * xc[:-2]
        w[0] += b1 * x1 + b2 * x2
        if len(xc) > 1:
            w[1] += b2 * x1
        x1, x2 = float(xc[-1]), (float(xc[-2]) if len(xc) > 1 else x1)
        y, y1, y2 = _ar2(w, kern, y1, y2)
        out[a:a + len(xc)] = y
    return out


_AR_BLOCK = 256           # recursion block (samples)
_AR_CHUNK = 256 * _AR_BLOCK  # samples per pass (bounds memory)


def _ar2_kernels(c1: float, c2: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """For y[n] = w[n] + c1·y[n-1] + c2·y[n-2] over one block: the Toeplitz matrix of the impulse response, and the
    responses g1 / g2 to the starting states y[-1] = 1 / y[-2] = 1."""
    B = _AR_BLOCK
    h, g1, g2 = np.zeros(B), np.zeros(B), np.zeros(B)
    sh, s1, s2 = (0.0, 0.0), (1.0, 0.0), (0.0, 1.0)  # (y[m-1], y[m-2]) of each sequence
    for m in range(B):
        v = (1.0 if m == 0 else 0.0) + c1 * sh[0] + c2 * sh[1]
        h[m], sh = v, (v, sh[0])
        v = c1 * s1[0] + c2 * s1[1]
        g1[m], s1 = v, (v, s1[0])
        v = c1 * s2[0] + c2 * s2[1]
        g2[m], s2 = v, (v, s2[0])
    i = np.arange(B)
    toep = np.where(i[:, None] >= i[None, :], h[np.maximum(i[:, None] - i[None, :], 0)], 0.0)
    return toep, g1, g2


def _ar2(w: np.ndarray, kern: tuple[np.ndarray, np.ndarray, np.ndarray], y1: float, y2: float
         ) -> tuple[np.ndarray, float, float]:
    """The recursion over w from the state (y[-1], y[-2]), exactly: per block, the zero-state response plus the
    starting state's response, the state carried block to block. Returns (y, y[-1], y[-2]) for the next pass."""
    toep, g1, g2 = kern
    n, B = len(w), _AR_BLOCK
    nb = -(-n // B)
    wp = np.zeros(nb * B)
    wp[:n] = w
    yzs = wp.reshape(nb, B) @ toep.T
    last1, last2 = yzs[:, B - 1].tolist(), yzs[:, B - 2].tolist()
    G11, G12, G21, G22 = g1[B - 1], g2[B - 1], g1[B - 2], g2[B - 2]
    s1, s2 = np.empty(nb), np.empty(nb)
    for j in range(nb):
        s1[j], s2[j] = y1, y2
        y1, y2 = last1[j] + G11 * y1 + G12 * y2, last2[j] + G21 * y1 + G22 * y2
    yzs += s1[:, None] * g1[None, :]
    yzs += s2[:, None] * g2[None, :]
    return yzs.ravel()[:n], y1, y2


_INT_GRID = {"s16": 32768.0, "s32": 2.0 ** 31}  # ffmpeg's integer sample formats, full scale


def band_filter(x: np.ndarray, chain: list[tuple[str, float]], sr: int = SR, fmt: str = "flt") -> np.ndarray:
    """Apply a filter chain like ("highpass", 30), ("lowpass", 120) in order (his `-af` string) to one channel at rate
    sr. For integer sources (fmt "s16"/"s32", see `decode.load_native`) each stage's output is truncated toward zero and
    clipped to that integer grid, as ffmpeg's integer biquads write it; "flt"/"dbl" stay float (no clipping)."""
    y = np.asarray(x, dtype=np.float32)
    s = _INT_GRID.get(fmt)
    for n, (kind, f) in enumerate(chain):
        y = biquad(y, kind, f, sr, out=y if n else None)  # later stages in place (y is ours by then)
        if s:  # in place, in float32: scaling by a power of two, truncating and clipping are exact there
            y *= s
            np.trunc(y, out=y)
            np.clip(y, -s, s - 1, out=y)
            y /= s
    return y if chain else y.copy()


_SQRT1_2 = np.float32(math.sqrt(0.5))


def downmix(x: np.ndarray) -> np.ndarray:
    """ffmpeg's `-ac 1` for float output: stereo → (L + R)·√½; mono as is; other layouts → the channel mean."""
    x = np.asarray(x, dtype=np.float32)
    if x.ndim == 1:
        return x
    if x.shape[1] == 1:
        return x[:, 0]
    if x.shape[1] == 2:
        return x[:, 0] * _SQRT1_2 + x[:, 1] * _SQRT1_2
    return x.mean(axis=1, dtype=np.float32)


def band_signal(x: np.ndarray, sr: int, chain: list[tuple[str, float]], fmt: str = "flt") -> np.ndarray:
    """His `ffmpeg -i FILE -af <chain> -ac 1 -ar 20000`, in ffmpeg's order: the chain runs on each channel at the file's
    own rate (`decode.load_native` gives x, sr, fmt), then the channels are downmixed and resampled to 20 kHz.
    Feed the result to `band_env`. A mono x (1-D) is one channel."""
    x = np.asarray(x, dtype=np.float32)
    chans = x[:, None] if x.ndim == 1 else x
    if chans.shape[1] == 2:  # one channel at a time keeps memory down; same arithmetic as downmix()
        y = band_filter(chans[:, 0], chain, sr, fmt)
        y *= _SQRT1_2
        r = band_filter(chans[:, 1], chain, sr, fmt)
        r *= _SQRT1_2
        y += r
        del r
    else:
        y = downmix(np.stack([band_filter(chans[:, c], chain, sr, fmt) for c in range(chans.shape[1])], axis=1))
    return resample(y, sr, SR)


# ffmpeg's swr defaults (aresample): filter_size 32, phase_shift 10, cutoff 0.97, Kaiser window beta 9, exact rational.
FILTER_SIZE, PHASE_COUNT, CUTOFF, KAISER_BETA = 32, 1 << 10, 0.97, 9.0


def _bank(phases: int, taps: int, factor: float) -> np.ndarray:
    """swr's Kaiser-windowed sinc filter bank (resample.c build_filter), normalised by phase 0's sum."""
    center = (taps - 1) // 2
    x = np.pi * ((np.arange(taps)[None, :] - center) - np.arange(phases)[:, None] / phases) * factor
    y = np.ones_like(x)
    nz = x != 0
    y[nz] = np.sin(x[nz]) / x[nz]
    w = 2.0 * x / (factor * taps * np.pi)
    y *= np.i0(KAISER_BETA * np.sqrt(np.maximum(1 - w * w, 0)))
    return (y / y[0].sum()).astype(np.float32)


def _out_len(n: int, L: int, M: int, taps: int, center: int) -> tuple[int, int]:
    """swr's output length and end reflection: outputs while the whole filter fits the input; at the flush it mirrors
    (min(samples left, taps) + 1) // 2 more samples and finishes."""
    def count(last_pos: int) -> int:  # outputs k with floor(k·M/L) <= last_pos
        return 0 if last_pos < 0 else -(-(last_pos + 1) * L // M)
    k1 = count(n - taps + center)
    left = n - ((k1 * M) // L - center)
    refl = (min(left, taps) + 1) // 2
    return count(n + refl - taps + center), refl


def resample(x: np.ndarray, sr_in: int, sr_out: int = SR) -> np.ndarray:
    """ffmpeg's default resampler (libswresample, exact-rational polyphase), on a mono float32 signal."""
    x = np.asarray(x, dtype=np.float32)
    sr_in, sr_out = int(round(sr_in)), int(round(sr_out))
    if sr_in == sr_out or len(x) == 0:
        return x.copy()
    g = math.gcd(sr_in, sr_out)
    L, M = sr_out // g, sr_in // g
    factor = min(sr_out * CUTOFF / sr_in, 1.0)
    taps = max(math.ceil(FILTER_SIZE / factor), 1)
    taps += taps % 2 if taps > 1 else 0
    center = (taps - 1) // 2
    n, (n_out, refl) = len(x), _out_len(len(x), L, M, taps, center)
    if n_out <= 0:
        return np.zeros(0, np.float32)
    exact = L <= PHASE_COUNT
    span = (L - 1) * M // L + taps
    need = (-(-n_out // L) - 1) * M + span if exact else (n_out - 1) * M // L + taps
    # x̃ with xp[0] = x̃[-center]: mirrored start (x̃[-m] = x[m]), the flush's mirrored end (x̃[n+j] = x[n-1-j]), zeros
    xp = np.zeros(max(center + n + refl, need), np.float32)
    xp[center:center + n] = x
    if n > center:
        xp[:center] = x[center:0:-1]
    tail = x[::-1][:refl]
    xp[center + n:center + n + len(tail)] = tail
    bank = _bank(L, taps, factor)
    return _polyphase(xp, bank, L, M, taps, n_out) if exact else _gather(xp, bank, L, M, taps, n_out)


def _polyphase(xp: np.ndarray, bank: np.ndarray, L: int, M: int, taps: int, n_out: int) -> np.ndarray:
    """Outputs in groups of L (one per phase) per M input samples: out[jL + r] = G[r] · xp[jM : jM + span]."""
    span = (L - 1) * M // L + taps
    G = np.zeros((L, span), np.float32)
    for r in range(L):
        s = r * M // L
        G[r, s:s + taps] = bank[r * M % L]
    J = -(-n_out // L)
    rows = np.lib.stride_tricks.sliding_window_view(xp, span)[::M][:J]
    out = np.empty((J, L), np.float32)
    step = max(1, (1 << 22) // span)
    for a in range(0, J, step):
        out[a:a + step] = np.ascontiguousarray(rows[a:a + step]) @ G.T
    return out.ravel()[:n_out]


def _gather(xp: np.ndarray, bank: np.ndarray, L: int, M: int, taps: int, n_out: int) -> np.ndarray:
    """Unusual rate pairs (more than 1024 phases): same filter, one exact phase per output (ffmpeg would interpolate
    between 1024 phases here; the difference is far below the analysis' resolution)."""
    out = np.empty(n_out, np.float32)
    tap = np.arange(taps)
    step = max(1, (1 << 20) // taps)
    for a in range(0, n_out, step):
        k = np.arange(a, min(n_out, a + step), dtype=np.int64)
        pos = k * M // L
        out[a:a + len(k)] = np.einsum("ij,ij->i", xp[pos[:, None] + tap], bank[k * M % L])
    return out
