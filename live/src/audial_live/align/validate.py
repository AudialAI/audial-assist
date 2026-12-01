"""Validation of each part (spec step 7; his README leaves it to hand: "validate every part with an independent onset
measure"). Three candidates for the notes' starts: "onset" (the note-by-note pass), "uniform" (the song map plus one
correction for the whole part) and "original" (unchanged).

The measure is independent of the candidates: the peaks of his spectral-flux envelope (dsp.onset_env, z > 1.5).
For each note, the nearest peak within ±50 ms; a candidate's `hits` is how many notes have one, its `mad_ms` the
spread of those note-to-peak offsets (median absolute deviation around their median, which ignores any constant
detector lag).

The rule, in order (the spec's, with the song-map task's refinements):
1. "original" when the part has fewer than 8 onsets, or the fit's verdict is "fail";
2. a candidate is admissible only when the measure finds it no worse than "original" (hits not lower, beyond a
   counting allowance of 5 % of the notes) and, when it moves any note by more than half a beat, only with verdict "OK" (not "check")
   and a clear gain in hits;
3. "onset" wins when admissible, at least 60 % of the note groups found a confident attack, and its spread (on at
   least 8 notes with a peak; a spread on fewer counts for nothing) is at least 15 % below "uniform"'s (and no wider
   than "original"'s);
4. otherwise "original" when the overall correction is under 3 ms;
5. otherwise "uniform" when admissible (verdict OK or check); else "original".
"""
from __future__ import annotations

from collections.abc import Callable

import numpy as np

from . import drums, dsp

PEAK_Z = 1.5  # flux peaks above this z
NEAR = 0.05  # s: a note's peak within ±50 ms
MIN_ONSETS = 8  # fewer distinct starts: too little evidence
MIN_CORRECTION = 0.003  # s: a smaller overall correction isn't worth making without a per-note gain
GROUPS_CONFIDENT = 0.6  # "onset" needs this share of note groups on a confident attack
MAD_GAIN = 0.15  # … and a spread at least 15 % below "uniform"'s
BIG_MOVE_BEATS = 0.5  # a move of more than half a beat needs verdict OK and a clear gain
CLEAR_GAIN, CLEAR_MIN = 0.10, 3  # clear gain: hits up by ≥ 10 % of the notes and by ≥ 3
# "No worse": hits may fall by 5 % of the notes (rounded down, at least 1). Counting noise, not evidence: a candidate
# that is far better note by note still loses a few hits where its notes kept the part's bias (his fallback when the
# ±35/40 ms window misses the attack) or where a soft note's flux peak is masked; measured 2–3 % on sloppy synthetic
# drums whose onset candidate cut the spread from 16 to 1 ms. A real failure loses far more (a wrong correction:
# 26 vs 48 of 48; unrelated audio: 40 vs 53 of 171).
SLACK, SLACK_MIN = 0.05, 1


def slack(n: int) -> int:
    """The counting allowance on n notes: hits that may differ without being evidence (SLACK, at least SLACK_MIN)."""
    return max(SLACK_MIN, int(SLACK * n))


# The clip's current placement (the author's local mode, 2026-11-26). Its position passes its check (placement_passes: the
# gate of local mode and of trying both starting points) when at least REAL_ON_ATTACK of its notes over the audio have
# a flux peak within ±50 ms of where the flux peaks for a note on its attack (FLUX_LEAD_MS before it: measure's frac,
# centred) and at least MIN_ONSETS notes sit over the audio. Measured, centred, where the clip sits on its audio:
# 42–77 % (the author's House2 made in place), 52–88 % (his Afro clips); not on it: 15 % (drum MIDI over a chords stem on
# its grid), 20 % (House2's Synth 2, its fit failed); noise and silence 0.
REAL_ON_ATTACK = 0.3
# Its onset score against the same score at deliberately wrong offsets (placement_z) is reported only, it gates nothing
# (the author, 2026-11-26, "A"): on music on a grid, offsets fixed in seconds land on the grid at some tempo (these within
# 20–40 ms of the 16ths near 120–125 BPM, ±1.9 s within 40 ms of four beats near 123–130 BPM), so clips that sat on
# their audio scored low (House2 drums, Afro drums), each tweak moved the failure, and drum MIDI over a chords stem on
# its grid scored high.
PLACEMENT_SHIFTS_S = (0.7, 1.3, 1.9)  # s: the wrong offsets, each both ways (six baselines)
PLACEMENT_PEAK_MS = 40  # the score is the best mean over shifts within ±40 ms …
PLACEMENT_STEP_MS = 5  # … in 5 ms steps
# The ±40 ms window is centred where each envelope peaks for a note placed exactly on its attack (the author, 2026-11-26),
# so a clip 30 ms late scores as a clip 30 ms early does. Leads (ms the envelope's peak comes before the attack),
# measured on synthetic attacks as the shift that maximises the mean envelope over notes placed exactly on them
# (1 ms steps; tests/align/test_placement.py measures them again):
# - flux (dsp.onset_env, its 51 ms window): 18 on isolated kick, snare and hat hits; 18–20 in random kits at
#   120–128 BPM; 15 on chords, 20 on a melody;
# - each drum band's attack envelope (attack_env: the rises of its dsp.band_env): low 1–2 (kicks), mid 1 (snares),
#   high 1–3 (hats), full 0–1 (any). (The band envelopes themselves, in dB, peak 1–23 ms AFTER the attack.)
FLUX_LEAD_MS = 18
BAND_LEAD_MS = {"low": 1, "mid": 1, "high": 1, "full": 1}
# A drum part is judged on its separate bands (the author's option 1, 2026-11-26): his wrong offsets land 20–40 ms from the
# 16th grid at 120–125 BPM, so dense hats fake a match in the full-band flux; kicks and snares are much sparser. Its z
# is the best of these bands' (each on its own notes, with at least PLACEMENT_BAND_MIN of them over the audio); the
# flux z only when neither has that many. Every band with that many is reported.
PLACEMENT_BANDS = ("low", "mid")
PLACEMENT_BAND_MIN = MIN_ONSETS


def attack_env(band_env: np.ndarray) -> np.ndarray:
    """A drum band's attack envelope for placement_z (1 ms frames): the drum pass's rise (drums.rises: dB gained over
    ~6 ms) of the band envelope, its rising part only (0 where it falls or isn't defined), as the flux keeps only rises.
    The band envelope itself is energy: it stays high through a hit's decay, so notes just after the attacks would
    score nearly as high as notes on them."""
    r = drums.rises(band_env)
    r[~np.isfinite(r)] = 0.0
    return np.maximum(r, 0.0, out=r)


def _placement_peak(e: np.ndarray, t: np.ndarray, hop: float, lead_ms: float) -> float | None:
    """The best mean envelope value (linear between frames of `hop` s) at t + a shift within ±PLACEMENT_PEAK_MS of
    −lead_ms (where the envelope peaks for a note on its attack), over the notes the shifted time keeps inside the
    envelope; None when no shift keeps any."""
    best = None
    for d in range(-PLACEMENT_PEAK_MS, PLACEMENT_PEAK_MS + 1, PLACEMENT_STEP_MS):
        k = (t + (d - lead_ms) / 1000) / hop
        i = np.floor(k)
        ok = (i >= 0) & (i + 1 < len(e))
        if not ok.any():
            continue
        ii = i[ok].astype(np.intp)
        fr = k[ok] - ii
        v = float(np.mean(e[ii] * (1 - fr) + e[ii + 1] * fr))
        best = v if best is None else max(best, v)
    return best


def placement_z(env: np.ndarray, times, *, hop: float = dsp.HS, lead_ms: float = FLUX_LEAD_MS) -> float:
    """How clearly notes at `times` (analysis s: the clip's current placement) sit on the audio's attacks: the peak
    score (_placement_peak) at the notes, against the same score with every note moved by ±PLACEMENT_SHIFTS_S —
    (peak − mean of the six) / their standard deviation. env: an onset envelope of the audio with frames of `hop` s
    that peaks lead_ms before an attack — by default dsp.onset_env (validate.measure's envelope; FLUX_LEAD_MS), or a
    drum band's attack_env (drums.HOP, BAND_LEAD_MS). Notes outside the audio count for nothing; 0.0 when there is
    nothing to tell (no notes, a flat envelope)."""
    e = np.asarray(env, dtype=np.float64)
    t = np.asarray(times, dtype=np.float64).ravel()
    t = t[np.isfinite(t)]
    if len(e) < 2 or not len(t):
        return 0.0
    peak = _placement_peak(e, t, hop, lead_ms)
    base = [b for o in PLACEMENT_SHIFTS_S for sign in (1, -1)
            if (b := _placement_peak(e, t + sign * o, hop, lead_ms)) is not None]
    if peak is None or len(base) < 2:
        return 0.0
    sd = float(np.std(base))
    if not sd > 1e-9:
        return 0.0
    return (peak - float(np.mean(base))) / sd


def drum_placement_z(times, bands, band_env: Callable[[str], np.ndarray], flux_env: np.ndarray
                     ) -> tuple[float, str, dict[str, float]]:
    """A drum part's placement z, judged by band (PLACEMENT_BANDS above). times: the notes' analysis starts (NaN
    outside the audio); bands: each note's band (kind.drum_band); band_env(band): that band's dsp.band_env (the drum
    pass's, cached by the caller). Per band with at least PLACEMENT_BAND_MIN notes over the audio: placement_z of
    those notes on its attack_env (drums.HOP frames, BAND_LEAD_MS). Returns (the part's z: the best of the
    PLACEMENT_BANDS present, else the flux z of every note; where it came from: the band or "flux"; z per band)."""
    t = np.asarray(times, dtype=np.float64).ravel()
    b = np.asarray(bands, dtype=object).ravel()
    ok = np.isfinite(t)
    per: dict[str, float] = {}
    for name in dsp.BANDS:
        m = ok & (b == name)
        if int(m.sum()) >= PLACEMENT_BAND_MIN:
            per[name] = placement_z(attack_env(band_env(name)), t[m], hop=drums.HOP, lead_ms=BAND_LEAD_MS[name])
    have = [name for name in PLACEMENT_BANDS if name in per]
    if not have:
        return placement_z(flux_env, t[ok]), "flux", per
    best = max(have, key=lambda name: per[name])
    return per[best], best, per


def peaks(env: np.ndarray, z: float = PEAK_Z) -> np.ndarray:
    """Times (s) of the flux envelope's local maxima above z: a plateau counts once, at its centre; each peak is
    refined by a parabola through its neighbours."""
    e = np.asarray(env, dtype=np.float64)
    if len(e) < 3:
        return np.zeros(0)
    d = np.diff(e)
    nz = np.flatnonzero(d != 0)
    if not len(nz):
        return np.zeros(0)
    # a peak is a run of equal values entered rising and left falling
    up = d[nz] > 0
    turn = np.flatnonzero(up[:-1] & ~up[1:])
    out = []
    for k in turn:
        a, b = nz[k] + 1, nz[k + 1]  # the run e[a..b]
        if e[a] <= z:
            continue
        c = (a + b) / 2
        if a == b and 0 < a < len(e) - 1:
            y0, y1, y2 = e[a - 1], e[a], e[a + 1]
            den = y0 - 2 * y1 + y2
            if den < 0:
                c = a + 0.5 * (y0 - y2) / den
        out.append(c * dsp.HS)
    return np.asarray(out)


def measure(times, pk: np.ndarray) -> dict:
    """hits (notes with a peak within ±50 ms), n, frac, mad_ms (spread of the offsets), med_ms (their median)."""
    t = np.asarray(times, dtype=np.float64)
    n = len(t)
    if not n or not len(pk):
        return dict(n=n, hits=0, frac=0.0, mad_ms=None, med_ms=None)
    i = np.clip(np.searchsorted(pk, t), 1, len(pk)) if len(pk) > 1 else np.zeros(n, dtype=np.intp)
    if len(pk) > 1:
        left, right = pk[i - 1], pk[np.minimum(i, len(pk) - 1)]
        near = np.where(np.abs(left - t) <= np.abs(right - t), left, right)
    else:
        near = np.full(n, pk[0])
    off = near - t
    ok = np.abs(off) <= NEAR
    h = int(ok.sum())
    if not h:
        return dict(n=n, hits=0, frac=0.0, mad_ms=None, med_ms=None)
    o = off[ok]
    med = float(np.median(o))
    return dict(n=n, hits=h, frac=h / n, mad_ms=float(np.median(np.abs(o - med))) * 1000, med_ms=med * 1000)


def placement_passes(times, flux_env: np.ndarray) -> tuple[bool, float]:
    """The clip's current position passes its check: (passes, share). times: the notes' analysis starts where they
    sit (NaN: not over the audio, not counted); flux_env: dsp.onset_env of the audio. share: measure's frac, the notes
    with a flux peak (z > PEAK_Z) within ±50 ms of where the flux peaks for a note on its attack (FLUX_LEAD_MS before
    it), so a clip late counts as one early does; passes: share ≥ REAL_ON_ATTACK on at least MIN_ONSETS notes. A
    dense part displaced onto its own grid passes too: no onset check can tell."""
    t = np.asarray(times, dtype=np.float64).ravel()
    t = t[np.isfinite(t)]
    if not len(t):
        return False, 0.0
    share = float(measure(t - FLUX_LEAD_MS / 1000, peaks(flux_env))["frac"])
    return bool(len(t) >= MIN_ONSETS and share >= REAL_ON_ATTACK), share


def _onsets(t: np.ndarray) -> int:
    return len(np.unique(np.round(t * 1000)))  # distinct starts, to the ms (a chord is one)


def judge(onset, uniform, original, flux_env: np.ndarray, fit_verdict: str, groups_confident: float, *,
          beat_s: float) -> dict:
    """The rule (module doc) with its evidence: winner, reason, measures (original/uniform/onset), shift_ms (the
    overall correction, median uniform − original), move_ms (largest move of uniform / onset), onsets."""
    o, u, s = (np.asarray(v, dtype=np.float64) for v in (original, uniform, onset))
    n_on = _onsets(o)
    out = dict(winner="original", reason="", measures={}, shift_ms=None, move_ms={}, onsets=n_on)
    if n_on < MIN_ONSETS:  # first: with this few, the fit's verdict means little either way
        out["reason"] = f"only {n_on} onsets — too little evidence to move them, so the timing was kept"
        return out
    if fit_verdict == "fail":
        out["reason"] = "the audio doesn't match this MIDI with confidence (fit verdict fail), so nothing was moved"
        return out
    pk = peaks(flux_env)
    m = {"original": measure(o, pk), "uniform": measure(u, pk), "onset": measure(s, pk)}
    out["measures"] = m
    shift = float(np.median(u - o))
    out["shift_ms"] = shift * 1000
    n = len(o)
    allow = slack(n)
    half = BIG_MOVE_BEATS * beat_s

    def admissible(name: str, c: np.ndarray) -> tuple[bool, str]:
        mc, mo = m[name], m["original"]
        move = float(np.max(np.abs(c - o))) if n else 0.0
        out["move_ms"][name] = move * 1000
        if mc["hits"] < mo["hits"] - allow:
            return False, f"fewer notes land on the audio's attacks ({mc['hits']} vs {mo['hits']} of {n})"
        if move > half:
            gain = mc["hits"] - mo["hits"]
            if fit_verdict != "OK":
                return False, (f"it would move notes by up to {move * 1000:.0f} ms (over half a beat) and the fit is "
                               "only fair")
            if gain < max(CLEAR_MIN, CLEAR_GAIN * n):
                return False, (f"it would move notes by up to {move * 1000:.0f} ms (over half a beat) without a "
                               f"clear gain ({mc['hits']} vs {mo['hits']} of {n} notes on attacks)")
        return True, ""

    ok_u, why_u = admissible("uniform", u)
    ok_s, why_s = admissible("onset", s)
    # a spread counts only on enough notes: with fewer than MIN_ONSETS hits it can't win or set the bar
    mad = {k: (v["mad_ms"] if v["hits"] >= MIN_ONSETS else None) for k, v in m.items()}
    if ok_s and groups_confident >= GROUPS_CONFIDENT and mad["onset"] is not None:
        ref_u = mad["uniform"] if mad["uniform"] is not None else np.inf
        ref_o = mad["original"] if mad["original"] is not None else np.inf
        if mad["onset"] <= (1 - MAD_GAIN) * ref_u and mad["onset"] <= ref_o:
            out["winner"] = "onset"
            out["reason"] = (f"{groups_confident:.0%} of the note groups found a clear attack and the spread around "
                             f"the audio's attacks fell from {_ms(ref_u)} to {mad['onset']:.1f} ms")
            return out
    if abs(shift) < MIN_CORRECTION:
        out["reason"] = (f"the overall correction is under {MIN_CORRECTION * 1000:.0f} ms ({shift * 1000:+.1f} ms) "
                         "and note-by-note placement didn't do better, so the timing was kept")
        return out
    if ok_u:
        out["winner"] = "uniform"
        why = (f"only {groups_confident:.0%} of the note groups found a clear attack"
               if groups_confident < GROUPS_CONFIDENT else "note-by-note placement didn't beat it")
        out["reason"] = f"one correction of {shift * 1000:+.1f} ms for the whole part; {why}"
        return out
    out["reason"] = f"the overall correction ({shift * 1000:+.1f} ms) was not kept: {why_u}"
    return out


def _ms(v: float) -> str:
    return f"{v:.1f} ms" if np.isfinite(v) else "none"


def choose(onset: list[float], uniform: list[float], original: list[float], flux_env: np.ndarray, fit_verdict: str,
           groups_confident: float, *, beat_s: float) -> tuple[str, str]:
    """(winner, reason): "onset" | "uniform" | "original", by the rule in the module doc. The lists are the notes'
    starts (analysis s) under each candidate, in one order; flux_env: dsp.onset_env of the audio; fit_verdict: the
    part's verdict from the song map; groups_confident: the share of note groups the note-by-note pass put on a
    confident attack; beat_s: seconds per beat (for the half-beat rule)."""
    j = judge(onset, uniform, original, flux_env, fit_verdict, groups_confident, beat_s=beat_s)
    return j["winner"], j["reason"]
