"""The note-by-note passes (drums.py = his refine_drums.py, pitched.py = his refine_pitched.py) and validation, on
synthetic audio with known attacks; and against his scripts themselves (run from a temporary copy of
reference/alignment/src on the same envelopes)."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import mido
import numpy as np
import pytest
import synth_audio as S

from audial_live.align import drums, dsp, kind, pipeline, pitched, validate

REF = Path(__file__).resolve().parents[2] / "reference" / "alignment" / "src"


def _bands(x, sr=S.SR44):
    return {b: dsp.band_env(dsp.band_signal(x, sr, c, "flt"), w) for b, (c, w) in dsp.BANDS.items()}


def _mono20(x, sr=S.SR44):
    return dsp.resample(dsp.downmix(x), sr, dsp.SR)


def _expected_len(ev):
    """Each hit's rendered ring, capped 5 ms before the next hit on the same key (as the method must)."""
    out = []
    for k, (t, p, ring) in enumerate(ev):
        nxt = [u for u, q, _ in ev[k + 1:] if q == p]
        out.append(min(ring, nxt[0] - t - drums.GAP) if nxt else ring)
    return np.array(out)


@pytest.fixture(scope="module")
def kit():
    x, ev = S.kit(40.0, seed=3)
    return x, ev, _bands(x)


def test_drums_recover_attacks(kit):
    x, ev, bands = kit
    rng = np.random.default_rng(4)
    t = np.array([e[0] for e in ev])
    p = [e[1] for e in ev]
    pred = t + rng.uniform(-0.03, 0.03, len(t))
    durs = np.array([e[2] for e in ev]) * rng.choice([0.5, 1.8], len(t))
    out, st = drums.refine(pred, durs, p, bands, {q: kind.drum_band(q, None) for q in set(p)})
    assert len(out) == len(ev)
    new = np.array([o[0] for o in out])
    err = new - t
    assert np.median(np.abs(err)) < 0.003
    onset = np.array([o[2] == "onset" for o in out])
    assert onset.mean() > 0.9 and st["moved"] == onset.sum() and st["groups_confident"] > 0.9
    assert np.median(np.abs(err[onset])) < 0.003
    # lengths: within 20 % of the rendered ring (capped before the next hit on the key), for the notes on attacks
    L, exp = np.array([o[1] for o in out]), _expected_len(ev)
    ok = np.abs(L - exp) <= 0.2 * exp
    for q in (S.KICK, S.SNARE, S.HAT):
        m = onset & (np.array(p) == q)
        assert ok[m].mean() > 0.85, q
    assert st["bias"] == pytest.approx(np.median([o - u for o, u in zip(new[onset], pred[onset])]), abs=0.01)


def test_drums_pad_names_pick_the_band(kit):
    """A Drum Rack pad named 'Kick' on a non-GM note uses the low band."""
    x, ev, bands = kit
    t = np.array([e[0] for e in ev if e[1] == S.KICK])
    pred = t + 0.02
    out, _ = drums.refine(pred, np.full(len(t), 0.1), [60] * len(t), bands, {60: kind.drum_band(60, "Kick 909")})
    assert np.median(np.abs(np.array([o[0] for o in out]) - t)) < 0.003


@pytest.fixture(scope="module")
def keys():
    ev = S.chords(40)
    x = S.tones(ev, ev[-1][0] + 2.0)
    pitches = sorted({e[1] for e in ev})
    return ev, dsp.pitch_env(_mono20(x), pitches)


@pytest.fixture(scope="module")
def keys1024():
    """Chords whose tones all use the 1024-sample window (one window class)."""
    ev = S.chords(60, seed=3, triads=S.UPPER)
    m = _mono20(S.tones(ev, ev[-1][0] + 2.0))
    return ev, dsp.pitch_env(m, sorted({e[1] for e in ev})), dsp.onset_env(m)


def _flux_lag(attacks, flux):
    """The detector lag measured directly on a synthetic signal: true attack − the nearest flux peak (±50 ms)."""
    return float(np.median(pipeline.detector_lags(np.asarray(attacks), flux)))


def _sloppy(ev, seed):
    """Per-chord jitter ±30 ms and lengths ×0.5 / ×1.8 for known chords: (truth, pred, durs, pitches, groups, jit)."""
    rng = np.random.default_rng(seed)
    t = np.array([e[0] for e in ev])
    groups = pitched.groups_of(list(t))
    jit = np.zeros(len(t))
    for g in groups:
        jit[g] = rng.uniform(-0.03, 0.03)  # a chord is jittered as one
    durs = np.array([e[2] for e in ev]) * np.repeat(rng.choice([0.5, 1.8], len(groups)), 3)
    return t, t + jit, durs, [e[1] for e in ev], groups, jit


def test_pitched_recover_and_chords_move_together(keys1024):
    """fit2 (his script): the jitter is gone but every note sits early by his window's lag. Product: re-anchored per
    window class to the part's own flux peaks plus the detector lag (here the true one), the notes land on the
    attacks wherever the prediction was."""
    ev, envs, flux = keys1024
    t, pred, durs, p, groups, jit = _sloppy(ev, 5)
    true_len = np.array([e[2] for e in ev])
    his, st = pitched.refine(pred, durs, p, groups, envs, dsp.PITCH_HOP / dsp.SR, mode="fit2")
    assert st["groups_confident"] > 0.9 and st["total"] == len(groups)
    for out in (his,):
        new = np.array([o[0] for o in out])
        for g in groups:  # chord tones move together, exactly
            assert len({new[k] for k in g}) == 1 and len({out[k][2] for k in g}) == 1
    err = np.array([o[0] for o in his]) - t
    # his: the jitter is gone (every note at one offset from its attack) …
    assert np.median(np.abs(err - np.median(err))) < 0.002
    assert np.percentile(np.abs(err - np.median(err)), 90) < 0.005
    # … which is his harmonic envelope's lag: its centred 1024-sample window (51 ms) finds a clean attack early
    assert -0.025 < np.median(err) < -0.008
    ratio = np.array([o[1] for o in his]) / true_len
    assert 0.9 < np.median(ratio) < 1.2  # the measured sustain, from ×0.5 / ×1.8 MIDI lengths
    # product: the same pass, re-anchored
    prod, _ = pitched.refine(pred, durs, p, groups, envs, dsp.PITCH_HOP / dsp.SR)
    lag = _flux_lag(t, flux)
    for shift in (0.0, 0.02):  # the uniform candidate (map + dt + correction) may sit anywhere: it doesn't matter
        out, ra = pitched.reanchor(prod, pred, durs, p, groups, validate.peaks(flux), lag, pred + lag + shift)
        new = np.array([o[0] for o in out])
        for g in groups:
            assert len({new[k] for k in g}) == 1
        err = new - t
        assert np.median(np.abs(err)) < 0.0015 and np.percentile(np.abs(err), 90) < 0.003  # within ±3 ms
        assert ra["anchor"] == "flux" and list(ra["groups"]) == ["1024"]
    ratio = np.array([o[1] for o in out]) / true_len
    assert 0.85 < np.median(ratio) < 1.15


def test_reanchor_per_window_class():
    """Each window class loses its own lag (1024 / 2048 / 4096 and mixed chords); a chord keeps one start; a note
    without a clear attack goes to the uniform candidate."""
    tri = [(60, 64, 67), (57, 60, 64), (45, 48, 52), (40, 44, 47), (33, 40, 45)]
    ev = S.chords(80, seed=4, triads=tri)
    m = _mono20(S.tones(ev, ev[-1][0] + 2.0))
    envs, flux = dsp.pitch_env(m, sorted({e[1] for e in ev})), dsp.onset_env(m)
    t = np.array([e[0] for e in ev])
    p = [e[1] for e in ev]
    groups = pitched.groups_of(list(t))
    durs = np.array([e[2] for e in ev])
    out, _ = pitched.refine(t, durs, p, groups, envs, 0.002)
    classes = [pitched.window_class([p[k] for k in g]) for g in groups]
    lagged = {c: np.median([out[g[0]][0] - t[g[0]] for g, cc in zip(groups, classes) if cc == c]) for c in set(classes)}
    assert len(lagged) >= 4 and max(lagged.values()) - min(lagged.values()) > 0.01  # the classes' lags differ
    out = list(out)
    k0 = groups[7][0]
    out[k0] = (out[k0][0] + 0.004, out[k0][1], "uniform")  # pretend one note had no clear attack
    res, ra = pitched.reanchor(out, t, durs, p, groups, validate.peaks(flux), _flux_lag(t, flux), t)
    assert ra["anchor"] == "flux"
    assert res[k0][0] == pytest.approx(t[k0], abs=0.003)  # no clear attack: the part's own measured offset
    errs: dict[str, list[float]] = {}
    for g, c in zip(groups, classes):
        starts = {res[k][0] for k in g if out[k][2] == "onset"}
        assert len(starts) <= 1  # a chord keeps one start
        if starts:
            errs.setdefault(c, []).append(starts.pop() - t[g[0]])
    for c, e in errs.items():  # each class's lag is gone, within ±3 ms: one detector lag for every register's flux
        assert abs(np.median(e)) < 0.003 and np.max(np.abs(e)) < 0.006, c
    assert set(ra["groups"]) == set(lagged)
    # without any flux peak near the starts, the classes go onto the uniform candidate instead
    res, ra = pitched.reanchor(out, t, durs, p, groups, np.zeros(0), 0.018, t)
    assert ra["anchor"] == "uniform"
    for g in groups:
        if out[g[0]][2] == "onset":
            assert abs(res[g[0]][0] - t[g[0]]) < 0.005


def test_pitched_fixbias_is_his_uniform_path(keys):
    ev, envs = keys
    t = np.array([e[0] for e in ev])
    p = [e[1] for e in ev]
    durs = np.array([e[2] for e in ev]) * 1.3
    out, st = pitched.refine(t, durs, p, pitched.groups_of(list(t)), envs, 0.002, fixbias=pitched.FIXBIAS)
    assert pitched.FIXBIAS == 0.0146
    assert all(o[2] == "uniform" for o in out) and st["moved"] == 0 and st["bias"] == pitched.FIXBIAS
    assert np.allclose([o[0] for o in out], t + 0.0146)
    # the current lengths, except his cap 5 ms before the next note on the same key (and his 20 ms floor)
    exp = durs.copy()
    for k in range(len(t)):
        later = [t[j] for j in range(len(t)) if p[j] == p[k] and t[j] > t[k]]
        if later:
            exp[k] = max(min(exp[k], min(later) - t[k] - pitched.GAP), pitched.MIN_LEN)
    assert np.allclose([o[1] for o in out], exp)


def test_same_key_spacing():
    """Drums: same-key notes stay ≥ 20 ms apart and in order; no length runs past the next note on the key. Pitched:
    the same (two notes snapping onto one attack don't stack)."""
    x, ev = S.kit(12.0, seed=8)
    bands = _bands(x)
    hats = [e[0] for e in ev if e[1] == S.HAT]
    # three predictions near one hat, and a pair 25 ms apart (his 30 ms floor would overlap the next one)
    pred = np.array([hats[3], hats[3] + 0.008, hats[3] + 0.015, hats[6], hats[6] + 0.025])
    out, st = drums.refine(pred, np.full(5, 0.1), [S.HAT] * 5, bands, {S.HAT: "high"})
    ts = [o[0] for o in out]
    assert st["spaced"] >= 2
    his, _ = drums.refine(pred, np.full(5, 0.1), [S.HAT] * 5, bands, {S.HAT: "high"}, mode="fit2")
    assert his[3][1] == drums.MIN_LEN and his[3][0] + his[3][1] > his[4][0]  # his 30 ms floor overlaps the next hit
    order = np.argsort(ts, kind="stable")
    for a, b in zip(order, order[1:]):
        assert ts[b] - ts[a] >= drums.SPACING - 1e-9
        assert ts[a] + out[a][1] <= ts[b] + 1e-9
    # random notes on a random kit: the rule holds for every key
    rng = np.random.default_rng(9)
    for _ in range(5):
        n = 80
        p = list(rng.choice([S.KICK, S.SNARE, S.HAT, 49], n))
        pr = np.sort(rng.uniform(0.2, 11.0, n))
        out, _ = drums.refine(pr, np.full(n, 0.2), p, bands, {q: kind.drum_band(q, None) for q in set(p)})
        for q in set(p):
            k = sorted((o[0], o[1]) for o, pp in zip(out, p) if pp == q)
            for (t0, L0), (t1, _) in zip(k, k[1:]):
                assert t1 - t0 >= drums.SPACING - 1e-9 and t0 + L0 <= t1 + 1e-9
            assert all(L > 0 for _, L in k)
    # pitched: two notes of one key in different groups, both within reach of one attack
    ev2 = [(1.0, 60, 0.4), (2.0, 60, 0.4), (3.0, 64, 0.4)]
    envs = dsp.pitch_env(_mono20(S.tones(ev2, 4.0)), [60, 64])
    pred = np.array([1.985, 2.005, 3.0])
    out, st = pitched.refine(pred, np.full(3, 0.4), [60, 60, 64], [[0], [1], [2]], envs, 0.002)
    assert st["spaced"] == 1
    assert out[1][0] - out[0][0] >= pitched.SPACING - 1e-9
    assert out[0][0] + out[0][1] <= out[1][0] + 1e-9


# --- validation (spec step 7)

def _flux(peaks_s, dur=40.0):
    """A flux envelope with clear peaks (z 4) at the given times."""
    e = np.zeros(int(dur / dsp.HS), np.float32) - 0.3
    for t in peaks_s:
        i = int(round(t / dsp.HS))
        e[i - 1:i + 2] = (1.5, 4.0, 1.5)
    return e


def test_validate_rules():
    rng = np.random.default_rng(1)
    attacks = np.sort(rng.choice(np.arange(1.0, 38.0, 0.125), 120, replace=False))
    flux = _flux(attacks - 0.015)  # the flux peaks ~15 ms before the attacks
    sloppy = attacks + rng.uniform(-0.03, 0.03, len(attacks))
    onset = attacks - 0.001
    uniform = sloppy - 0.008  # the part's notes sit late of the flux peaks; the correction moves them toward them
    kw = dict(beat_s=0.5)
    # the onset candidate cuts the spread: it wins with enough confident groups …
    assert validate.choose(onset, uniform, sloppy, flux, "OK", 0.9, **kw)[0] == "onset"
    assert validate.choose(onset, uniform, sloppy, flux, "check", 0.9, **kw)[0] == "onset"
    # … never below 60 %: then the uniform correction (≥ 3 ms), or the original (< 3 ms)
    w, why = validate.choose(onset, uniform, sloppy, flux, "OK", 0.5, **kw)
    assert w == "uniform" and "50%" in why
    assert validate.choose(onset, sloppy - 0.002, sloppy, flux, "OK", 0.5, **kw)[0] == "original"
    # fit verdict fail: original whatever the candidates
    w, why = validate.choose(onset, uniform, sloppy, flux, "fail", 0.9, **kw)
    assert w == "original" and "fail" in why
    # fewer than 8 onsets: original (a chord is one onset)
    few = np.repeat(attacks[:7], 3)
    w, why = validate.choose(few - 0.001, few + 0.01, few + 0.02, flux, "OK", 1.0, **kw)
    assert w == "original" and "7 onsets" in why
    # a uniform move that puts the notes off the attacks is refused
    w, why = validate.choose(onset, sloppy + 0.2, sloppy, flux, "OK", 0.0, **kw)
    assert w == "original" and "fewer notes" in why
    # more than half a beat: verdict OK and a clear gain needed
    late = attacks + 1.0  # the MIDI sits 1 s (2 beats) late: few of its notes are near an attack
    flux_sparse = _flux(attacks[::2] - 0.015)
    j = validate.judge(late - 1.0, late - 1.0 + 0.012, late, flux_sparse, "check", 0.0, **kw)
    assert j["winner"] == "original" and "half a beat" in j["reason"]
    j = validate.judge(late - 1.0, late - 1.0 + 0.012, late, flux_sparse, "OK", 0.0, **kw)
    assert j["winner"] == "uniform"
    periodic = _flux(np.arange(1.0, 39.0, 0.5))  # a strict 2-beat-shift look-alike: no clear gain
    grid = np.arange(2.0, 30.0, 0.5)
    j = validate.judge(grid - 1.0, grid - 1.0, grid, periodic, "OK", 0.0, **kw)
    assert j["winner"] == "original" and "clear gain" in j["reason"]


def test_spread_needs_eight_notes():
    """A spread on fewer than 8 notes with a peak counts for nothing: a candidate can't win on it, even when the
    original has no hits at all (where "no worse" is trivially true)."""
    rng = np.random.default_rng(3)
    attacks = np.sort(rng.choice(np.arange(1.0, 38.0, 0.125), 60, replace=False))
    original = attacks + 0.3  # nowhere near an attack: 0 hits
    flux = _flux(attacks[:5] - 0.015)  # the audio's flux has peaks for 5 notes only
    onset = attacks - 0.001
    kw = dict(beat_s=2.0)  # half a beat = 1 s: the 0.3 s move isn't a big one, so only the spread rule decides
    j = validate.judge(onset, original + 0.001, original, flux, "OK", 0.9, **kw)
    assert j["measures"]["original"]["hits"] == 0 and j["measures"]["onset"]["hits"] == 5
    assert j["move_ms"]["onset"] < 1000 and j["measures"]["onset"]["mad_ms"] is not None  # a spread on 5 notes …
    assert j["winner"] != "onset"  # … counts for nothing
    flux = _flux(attacks[:12] - 0.015)  # 12 notes with a peak: now its spread counts, and onset wins
    j = validate.judge(onset, original + 0.001, original, flux, "OK", 0.9, **kw)
    assert j["measures"]["onset"]["hits"] == 12 and j["winner"] == "onset"


def test_flux_peaks():
    e = np.array([0, 1, 3, 1, 0, 2, 6, 6, 6, 2, 0, 1.4, 0], np.float32)
    pk = validate.peaks(e)
    assert len(pk) == 2  # 1.4 is below z 1.5; the 6-plateau counts once, at its centre
    assert pk[0] == pytest.approx(2 * dsp.HS) and pk[1] == pytest.approx(7 * dsp.HS)
    m = validate.measure([0.0101, 0.035, 0.5], pk)
    assert m["hits"] == 2 and m["n"] == 3


# --- his scripts, on the same envelopes

@pytest.fixture()
def his(tmp_path):
    """A copy of his src (refine_*.py exec part of fit2.py from their own folder), with a cache/ for envelopes."""
    if not REF.exists():
        pytest.skip("needs the owner's private reference scripts (reference/alignment, not in the public repo)")
    d = tmp_path / "src"
    shutil.copytree(REF, d)
    (d / "cache").mkdir()
    return d


def _write_mid(path, notes, ppq=960):
    """notes: (beat, dur_beats, pitch, vel); ticks rounded as a DAW export would; note-offs before note-ons on a tick."""
    mf = mido.MidiFile(ticks_per_beat=ppq)
    tr = mido.MidiTrack()
    mf.tracks.append(tr)
    ev = []
    for b, d, p, v in notes:
        s = round(b * ppq)
        ev += [(s, 1, p, v), (s + max(1, round(d * ppq)), 0, p, 0)]
    last = 0
    for t, on, p, v in sorted(ev, key=lambda e: (e[0], e[1])):
        tr.append(mido.Message("note_on" if on else "note_off", note=p, velocity=v, time=t - last))
        last = t
    mf.save(str(path))


def _read_mid(path):
    """(start tick, length ticks, pitch, vel), sorted (his midi_notes, in ticks)."""
    mf = mido.MidiFile(str(path))
    out, on = [], {}
    for tr in mf.tracks:
        t = 0
        for m in tr:
            t += m.time
            if m.type == "note_on" and m.velocity > 0:
                on.setdefault((m.channel, m.note), []).append((t, m.velocity))
            elif m.type in ("note_off", "note_on"):
                if on.get((m.channel, m.note)):
                    t0, v = on[(m.channel, m.note)].pop(0)
                    out.append((t0, t - t0, m.note, v))
    return sorted(out)


def _as_his(path, raw, ppq=960):
    """Write the notes, then read them back as his midi_notes does (same-key overlaps paired first in, first out;
    sorted by start, length, pitch, velocity), in beats."""
    _write_mid(path, raw, ppq)
    return [(s / ppq, L / ppq, p, v) for s, L, p, v in _read_mid(path)]


def _ticks(out, notes, pad, spb, ppq=960):
    """His SMF arithmetic on our (t, length) per note."""
    res = []
    for (t, L, _), (_, _, p, v) in zip(out, notes):
        s = round((t + pad) / spb * ppq)
        e = max(s + 1, round((t + pad + L) / spb * ppq))
        res.append((s, e - s, p, int(v)))
    return sorted(res)


def _run(his, script, *args, env=None):
    r = subprocess.run([sys.executable, "-I", str(his / script), *map(str, args)], capture_output=True, text=True,
                       env={**os.environ, **(env or {})}, timeout=120)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout.strip().splitlines()[-1])


T_HIS = 122.00013732910156  # his scripts' hard-coded tempo
SPB_HIS = 60 / T_HIS


def test_drums_match_his_refine_drums(his, tmp_path):
    x, ev = S.kit(30.0, bpm=T_HIS, seed=11)
    bands = _bands(x)
    for b, e in bands.items():
        e.astype(np.float32).tofile(his / "cache" / f"kit_{b}.db")
    rng = np.random.default_rng(12)
    raw = [((t + rng.uniform(-0.03, 0.03)) / SPB_HIS, 0.25, p, int(rng.integers(40, 127))) for t, p, _ in ev]
    notes = _as_his(tmp_path / "in.mid", raw)
    pad = 2257 / 44100
    rep = _run(his, "refine_drums.py", tmp_path / "in.mid", tmp_path / "out.mid", "kit", pad)
    pred = np.array([b * SPB_HIS for b, _, _, _ in notes])
    pitches = [p for _, _, p, _ in notes]
    out, st = drums.refine(pred, np.array([d * SPB_HIS for _, d, _, _ in notes]), pitches, bands,
                           {p: kind.drum_band(p, None) for p in set(pitches)}, mode="fit2")
    assert _ticks(out, notes, pad, SPB_HIS) == _read_mid(tmp_path / "out.mid")
    assert rep["notes_out"] == len(out) and rep["moved_to_onset"] == st["moved"]
    assert rep["global_bias_ms"] == round(st["bias"] * 1000, 1)


@pytest.mark.parametrize("mode", ["pitch", "mono", "fixbias"])
def test_pitched_match_his_refine_pitched(his, tmp_path, mode):
    ev = S.chords(30, seed=13) if mode != "mono" else S.melody(60, seed=13)
    x = S.tones(ev, ev[-1][0] + 2.0)
    pitches = sorted({e[1] for e in ev})
    env = {}
    if mode == "mono":
        mono = dsp.band_env(dsp.band_signal(x, S.SR44, dsp.MONO["bass"], "flt"), 160)
        mono.astype(np.float32).tofile(his / "cache" / "p_mono.db")
        envs, hop = {p: mono for p in pitches}, 0.001
        env["MONO"] = "highpass=f=30,lowpass=f=400"
    else:
        envs, hop = dsp.pitch_env(_mono20(x), pitches), 0.002
        for p, e in envs.items():
            e.astype(np.float32).tofile(his / "cache" / f"p_{p}.db")
    if mode == "fixbias":
        env["FIXBIAS"] = "0.0146"
    rng = np.random.default_rng(14)
    spb, off, dt, pad = 0.49, 0.031, -0.004, 2257 / 44100  # his SPB OFF DT PAD arguments (map: OFF + SPB·b + DT)
    jit = {}
    raw = [((t - off - dt + jit.setdefault(t, rng.uniform(-0.03, 0.03))) / spb, L * rng.choice([0.5, 1.8]) / spb, p,
            int(rng.integers(40, 127))) for t, p, L in ev]
    notes = _as_his(tmp_path / "in.mid", raw)
    rep = _run(his, "refine_pitched.py", tmp_path / "in.mid", tmp_path / "none.wav", tmp_path / "out.mid", "p", spb, off,
               dt, pad, env=env)
    beats = [b for b, _, _, _ in notes]
    pred = np.array([off + spb * b + dt for b in beats])
    durs = np.array([spb * d for _, d, _, _ in notes])
    out, st = pitched.refine(pred, durs, [p for _, _, p, _ in notes], pitched.groups_of(beats), envs, hop,
                             fixbias=0.0146 if mode == "fixbias" else None, mode="fit2")
    assert _ticks(out, notes, pad, SPB_HIS) == _read_mid(tmp_path / "out.mid")
    assert rep["moved_notes"] == st["moved"] and rep["confident_groups"] == st["confident"]
    assert rep["bias_ms"] == round(st["bias"] * 1000, 1) and rep["onset_groups"] == st["total"]
