"""The song map (fit.py, his fit2.py) on synthetic onset envelopes: noise-burst clicks at known times through
dsp.onset_env. x is where each onset would sound if the MIDI were right; the audio holds the clicks."""
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import mido
import numpy as np
import pytest
import soundfile as sf

from audial_live.align import dsp, fit

REF = Path(__file__).resolve().parents[2] / "reference" / "alignment" / "src"

SR = dsp.SR
KW = dict(bar_s=2.0, beat_s=0.5)  # 120 BPM, the tempo these tests render at


def _beats(seed, n_beats, p=0.3):
    """A drum-like part: a random 30 % of a 16th-note grid, in beats."""
    rng = np.random.default_rng(seed)
    q = np.arange(int(n_beats * 4)) / 4.0
    return q[rng.random(len(q)) < p]


def _clicks(times, dur, seed):
    """20 kHz noise bursts (sharp attack, 10 ms decay, random level) at `times` over a faint floor."""
    rng = np.random.default_rng(seed + 1000)
    n = int(dur * SR)
    x = rng.standard_normal(n) * 1e-3
    L = int(0.05 * SR)
    dec = np.exp(-np.arange(L) / (0.01 * SR))
    for t in times:
        i = int(round(t * SR))
        if 0 <= i < n:
            m = min(L, n - i)
            x[i:i + m] += rng.standard_normal(m) * dec[:m] * rng.uniform(0.3, 1.0)
    return x.astype(np.float32)


def _env(times, dur, seed):
    return dsp.onset_env(_clicks(times, dur, seed))


def _lead(env, times):
    """Where the onset envelope peaks relative to each click (the flux detector runs a little early): median, s.
    'Already right' means the notes sit on these peaks."""
    d = []
    for t in times:
        i0, i1 = int((t - 0.04) / dsp.HS), int((t + 0.04) / dsp.HS)
        if i0 >= 0 and i1 < len(env):
            d.append((i0 + int(np.argmax(env[i0:i1]))) * dsp.HS - t)
    return float(np.median(d))


def _steady(seed, dur, bpm=120.0, start=1.0):
    """Click times of a steady part filling `dur` seconds."""
    spb = 60.0 / bpm
    q = _beats(seed, (dur - start - 1.0) / spb)
    return start + q * spb


def test_identity_when_already_right():
    dur = 60.0
    t = _steady(1, dur)
    env = _env(t, dur, 1)
    x = t + _lead(env, t)
    m = fit.fit_song([fit.Part("drums", x, env, 1.0, dur)], **KW)
    assert abs(m.scale - 1) < 0.001
    assert abs(m.offset) < 0.005
    assert m.searched == "near"
    assert not m.drift
    assert np.median(np.abs(m.map(x) - x)) < 0.005
    p = m.parts[0]
    assert p["verdict"] == "OK" and p["spans_audio"]
    assert abs(p["dt_ms"]) <= 5
    assert {"dt_ms", "z", "beat_margin", "verdict", "first_note_s", "last_note_s", "audio_len_s",
            "spans_audio"} <= set(p)
    assert m.windows and {"t", "resid_ms", "z", "bpm"} <= set(m.windows[0])


def test_recovers_shift():
    dur = 60.0
    t = _steady(2, dur)
    env = _env(t, dur, 2)
    right = t + _lead(env, t)
    x = right - 0.070  # the MIDI sits 70 ms early
    m = fit.fit_song([fit.Part("drums", x, env, 1.0, dur)], **KW)
    assert abs(m.scale - 1) < 0.001
    assert abs(m.offset - 0.070) < 0.005
    assert m.searched == "near"
    assert np.median(np.abs(m.map(x) - right)) < 0.005


def test_recovers_half_tempo():
    dur = 60.0
    t = _steady(3, dur)
    env = _env(t, dur, 3)
    right = t + _lead(env, t)
    x = 0.5 * right  # the MIDI plays at double speed: every onset at half its time
    m = fit.fit_song([fit.Part("drums", x, env, 1.0, dur)], **KW)
    assert abs(m.scale - 2) < 0.002
    assert m.searched == "near"
    assert np.median(np.abs(m.map(x) - right)) < 0.005


def test_full_search_when_far():
    dur = 70.0
    t = _steady(4, 60.0)
    env = _env(t + 9.0, dur, 4)  # the audio plays everything 9 s later
    x = t + _lead(env, t + 9.0)
    m = fit.fit_song([fit.Part("drums", x, env, 1.0, dur)], **KW)
    assert m.searched == "full"
    assert abs(m.scale - 1) < 0.001
    assert abs(m.offset - 9.0) < 0.005
    assert m.parts[0]["verdict"] == "OK"


def _ramp_times(q, start, bpm0, bpm1):
    """Seconds of beats q when the tempo moves linearly (per beat) from bpm0 to bpm1 over the beats."""
    B = float(q.max())
    fine = np.linspace(0, B, 200001)
    spb = 60.0 / (bpm0 + (bpm1 - bpm0) * fine / B)
    t = np.concatenate([[0.0], np.cumsum((spb[1:] + spb[:-1]) / 2 * np.diff(fine))])
    return start + np.interp(q, fine, t)


def test_drift_detected_only_when_real():
    dur, start, mid = 100.0, 1.0, 151.5
    q = _beats(5, 248)
    # a live player: 145 -> 158 BPM; the MIDI on a steady grid at the middle tempo
    t = _ramp_times(q, start, 145.0, 158.0)
    env = _env(t, dur, 5)
    right = t + _lead(env, t)
    x = start + q * 60.0 / mid
    m = fit.fit_song([fit.Part("drums", x, env, 1.0, dur)], bar_s=4 * 60 / mid, beat_s=60 / mid)
    assert m.drift
    err = np.abs(m.map(x) - right)
    assert np.percentile(err, 90) < 0.020
    # the same part played steadily: no drift
    ts = start + q * 60.0 / mid
    env2 = _env(ts, dur, 6)
    x2 = ts + _lead(env2, ts)
    m2 = fit.fit_song([fit.Part("drums", x2, env2, 1.0, dur)], bar_s=4 * 60 / mid, beat_s=60 / mid)
    assert not m2.drift
    assert np.median(np.abs(m2.map(x2) - x2)) < 0.005


@pytest.mark.parametrize("keep, med, worst", [(1.0, 0.005, 0.015), (0.3, 0.020, 0.045)])
def test_sloppy_midi_is_not_drift(keep, med, worst):
    # the tool's main case: right audio, hand-made MIDI ±30 ms off note by note. That is jitter, not a tempo change:
    # the map stays a straight line near the identity (the note-by-note pass fixes the notes). With few jittered
    # notes (keep 0.3: 76 onsets in 120 s) his line is only this precise.
    dur = 120.0
    t = _steady(13, dur)
    env = _env(t, dur, 13)
    rng = np.random.default_rng(13)
    sel = rng.random(len(t)) < keep
    right = (t + _lead(env, t))[sel]
    x = right + rng.uniform(-0.03, 0.03, len(right))
    m = fit.fit_song([fit.Part("drums", x, env, 1.0, dur)], **KW)
    assert not m.drift
    assert abs(m.scale - 1) < 0.001
    err = np.abs(m.map(right) + m.parts[0]["dt_ms"] / 1000 - right)
    assert np.median(err) < med and err.max() < worst
    assert m.parts[0]["verdict"] in ("OK", "check")


def test_span_flag():
    dur = 100.0
    t = _steady(7, dur)
    env = _env(t, dur, 7)
    right = t + _lead(env, t)
    keep = t < 0.6 * dur  # the MIDI stops at 60 % of the audio
    m = fit.fit_song([fit.Part("drums", right[keep], env, 1.0, dur)], **KW)
    p = m.parts[0]
    assert not p["spans_audio"]
    assert p["last_note_s"] < 0.61 * dur and p["audio_len_s"] == dur
    assert abs(m.scale - 1) < 0.001 and abs(m.offset) < 0.005


def test_wrong_audio_low_confidence():
    dur = 60.0
    t = _steady(8, dur)
    noise = (np.random.default_rng(80).standard_normal(int(dur * SR)) * 0.1).astype(np.float32)
    m = fit.fit_song([fit.Part("drums", t, dsp.onset_env(noise), 1.0, dur)], **KW)
    assert m.parts[0]["verdict"] == "fail"


def test_two_parts_fit_together():
    dur = 60.0
    t1, t2 = _steady(9, dur), _steady(10, dur)
    e1, e2 = _env(t1, dur, 9), _env(t2, dur, 10)
    x1, x2 = t1 + _lead(e1, t1) + 0.03, t2 + _lead(e2, t2) + 0.03  # both parts 30 ms late
    m = fit.fit_song([fit.Part("drums", x1, e1, 2.0, dur), fit.Part("keys", x2, e2, 1.0, dur)], **KW)
    assert [p["name"] for p in m.parts] == ["drums", "keys"]
    assert abs(m.offset + 0.03) < 0.005 and abs(m.scale - 1) < 0.001
    assert all(p["verdict"] == "OK" for p in m.parts)


def test_near_false_runs_the_full_search():
    dur = 60.0
    t = _steady(11, dur)
    env = _env(t, dur, 11)
    x = t + _lead(env, t)
    m = fit.fit_song([fit.Part("drums", x, env, 1.0, dur)], near=False, **KW)
    assert m.searched == "full"
    assert abs(m.scale - 1) < 0.001 and abs(m.offset) < 0.005


def test_onsets_dedupe_like_his():
    # chord tones and notes within the same 1/96 beat are one onset; values are kept, not rounded; NaN dropped
    x = np.array([1.0, 1.0, 1.001, 2.0, np.nan, 1.5])
    assert fit.onsets(x, 0.5).tolist() == [1.0, 1.5, 2.0]
    p = fit.Part("p", np.array([2.0, np.nan, 1.0]), np.zeros(10, np.float32), 1.0, 1.0)
    assert p.x.tolist() == [1.0, 2.0]
    with pytest.raises(ValueError):
        fit.Part("p", np.array([np.nan]), np.zeros(10, np.float32), 1.0, 1.0)


def test_five_minute_song_is_fast():
    dur = 300.0
    t = _steady(12, dur)
    env = _env(t, dur, 12)
    x = t + _lead(env, t)
    part = fit.Part("drums", x, env, 1.0, dur)
    t0 = time.perf_counter()
    m = fit.fit_song([part], **KW)
    near_s = time.perf_counter() - t0
    t0 = time.perf_counter()
    mf = fit.fit_song([part], near=False, **KW)
    full_s = time.perf_counter() - t0
    assert m.searched == "near" and mf.searched == "full"
    assert abs(m.offset) < 0.005 and abs(mf.offset) < 0.005
    assert near_s < 10 and full_s < 30, (near_s, full_s)


def test_degenerate_inputs_fail_without_crashing():
    dur = 60.0
    t = _steady(14, dur)
    env = _env(t, dur, 14)
    right = t + _lead(env, t)
    for x, e in ((right + 200.0, env), (right - 200.0, env), (right, np.zeros_like(env))):  # past / before / silent
        m = fit.fit_song([fit.Part("p", x, e, 1.0, dur)], **KW)
        assert m.parts[0]["verdict"] == "fail"
    m = fit.fit_song([fit.Part("p", np.array([5.0]), env, 1.0, dur)], **KW)  # one onset: no crash
    assert len(m.parts) == 1
    with pytest.raises(ValueError):
        fit.fit_song([], **KW)
    with pytest.raises(ValueError):
        fit.fit_song([fit.Part("p", right, env, 0.0, dur)], **KW)


def test_his_rule_switches():
    # LUCK = 0, DRIFT_HOLDOUT = False, MIN_BETTER_FRAC = 0 turn the three additions off: real drift is found either way,
    # his in-sample rule calls dense ±30 ms sloppiness drift (why the guards exist), and with LUCK off a fit's verdict
    # and its drift judgement follow his z / margin alone, whatever its score.
    dur, start, mid = 100.0, 1.0, 151.5
    q = _beats(5, 248)
    t = _ramp_times(q, start, 145.0, 158.0)
    env = _env(t, dur, 5)
    x = start + q * 60.0 / mid
    ts = start + q * 60.0 / mid
    env2 = _env(ts, dur, 6)
    rng = np.random.default_rng(5)
    x2 = ts + _lead(env2, ts) + rng.uniform(-0.03, 0.03, len(ts))
    kw = dict(bar_s=4 * 60 / mid, beat_s=60 / mid)
    noise = dsp.onset_env((np.random.default_rng(80).standard_normal(int(60 * SR)) * 0.1).astype(np.float32))
    tn = _steady(8, 60.0)
    saved = fit.LUCK, fit.DRIFT_HOLDOUT, fit.MIN_BETTER_FRAC
    try:
        fit.LUCK, fit.DRIFT_HOLDOUT, fit.MIN_BETTER_FRAC = 0.0, False, 0.0
        assert fit.fit_song([fit.Part("d", x, env, 1.0, dur)], **kw).drift
        assert fit.fit_song([fit.Part("d", x2, env2, 1.0, dur)], **kw).drift
        # LUCK off: no fit is luck, even a negative score; the verdict is his rule on z and margin
        assert fit._credible(-0.5, 100, fit.LUCK) and fit._credible(0.0, 100, fit.LUCK)
        assert fit._verdict(5.0, 2.0, -3.0, fit.LUCK) == "OK" and fit._verdict(3.0, 1.1, -3.0, fit.LUCK) == "check"
        p = fit.fit_song([fit.Part("d", tn, noise, 1.0, 60.0)], **KW).parts[0]
        assert p["strength"] < 6 and p["verdict"] != "fail"  # unrelated noise passes his rule
    finally:
        fit.LUCK, fit.DRIFT_HOLDOUT, fit.MIN_BETTER_FRAC = saved
    assert not fit.fit_song([fit.Part("d", x2, env2, 1.0, dur)], **kw).drift
    assert not fit._credible(0.5, 100, fit.LUCK) and fit._credible(0.7, 100, fit.LUCK)  # 5 vs 7 standard errors
    assert fit._verdict(5.0, 2.0, 5.9, fit.LUCK) == "fail" and fit._verdict(5.0, 2.0, 6.1, fit.LUCK) == "OK"
    assert fit.fit_song([fit.Part("d", tn, noise, 1.0, 60.0)], **KW).parts[0]["verdict"] == "fail"


def test_tempo_is_required():
    p = fit.Part("p", np.array([1.0, 2.0]), np.zeros(1000, np.float32), 1.0, 5.0)
    with pytest.raises(TypeError):
        fit.fit_song([p])
    with pytest.raises(TypeError):
        fit.fit_song([p], True, 2.0, 0.5)  # keyword-only
    with pytest.raises(ValueError):
        fit.fit_song([p], mode="his", **KW)
    # fit2 mode keeps his rounded onsets (1/96 beat), the product the actual times
    x = np.array([1.0, 1.003, 2.0071])
    assert fit.onsets(x, 1.0, rounded=True).tolist() == [96 / 96, round(2.0071 * 96) / 96]
    assert fit.onsets(x, 1.0).tolist() == [1.0, 2.0071]


# --- parity with his fit2.py itself (compiled core.c, ffmpeg): his report vs fit_song(mode="fit2") on his inputs

def _tones(times, pitches, dur, length=0.35):
    x = np.zeros(int(dur * SR))
    tt = np.arange(int(length * SR)) / SR
    shape = np.minimum(1, tt / 0.005) * np.exp(-tt / 0.15)
    for t, p in zip(times, pitches):
        f0 = 440 * 2 ** ((p - 69) / 12)
        note = sum(np.sin(2 * np.pi * f0 * h * tt) / h for h in (1, 2, 3, 4)) * shape * 0.25
        i = int(round(t * SR))
        m = max(0, min(len(note), len(x) - i))
        x[i:i + m] += note[:m]
    return x


def _write_mid(path, beats, pitches, ppq=480):
    ev = []
    for b, p in zip(beats, pitches):
        tick = int(round(b * ppq))
        ev += [(tick, 1, int(p)), (tick + ppq // 4, 0, int(p))]
    ev.sort(key=lambda e: (e[0], e[1]))  # note-offs before note-ons on the same tick
    mf = mido.MidiFile(ticks_per_beat=ppq)
    tr = mido.MidiTrack()
    mf.tracks.append(tr)
    tr.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(97)))  # made up; fit2 ignores it
    last = 0
    for tick, on, p in ev:
        tr.append(mido.Message("note_on" if on else "note_off", note=p, velocity=90 if on else 0, time=tick - last))
        last = tick
    mf.save(path)
    return [int(round(b * ppq)) / ppq for b in beats]  # what his parser reads: ticks / ppq


@pytest.fixture(scope="module")
def fit2_dir(tmp_path_factory):
    if not REF.exists():
        pytest.skip("needs the owner's private reference scripts (reference/alignment, not in the public repo)")
    cc, ffmpeg = shutil.which("cc"), shutil.which("ffmpeg")
    if not cc or not ffmpeg:
        pytest.skip("needs a C compiler (cc) and ffmpeg")
    d = tmp_path_factory.mktemp("fit2") / "src"
    shutil.copytree(REF, d)
    subprocess.run([cc, "-O3", "-o", str(d / "core"), str(d / "core.c"), "-lm"], check=True, capture_output=True)
    return d


def _song(root, name, parts):
    """parts: (file stem, weight, beats, pitches, audio seconds per beat, kind). Writes stems, .mid files and
    songs.json; returns (songs.json, [(midi name, audio name, weight, his beats)])."""
    (root / "samples").mkdir(exist_ok=True)
    (root / "midi").mkdir(exist_ok=True)
    dur = max(float(np.max(t)) for _, _, _, _, t, _ in parts) + 2.0
    out, cfg = [], []
    for k, (stem, w, beats, pitches, times, kind) in enumerate(parts):
        x = _clicks(times, dur, 300 + k).astype(np.float64) if kind == "clicks" else _tones(times, pitches, dur)
        x += np.random.default_rng(400 + k).standard_normal(len(x)) * 1e-4
        sf.write(root / "samples" / f"{name}_{stem}.wav", x.astype(np.float32), SR, subtype="FLOAT")
        hb = _write_mid(root / "midi" / f"{name}_{stem}.mid", beats, pitches)
        out.append((f"{name}_{stem}.mid", f"{name}_{stem}.wav", w, np.array(hb)))
        cfg.append({"midi": f"{name}_{stem}.mid", "audio": f"{name}_{stem}.wav", "w": w})
    songs = root / f"songs_{name}.json"
    songs.write_text(json.dumps({name: {"parts": cfg}}))
    return songs, out


def _run_both(fit2_dir, name, parts):
    songs, mine = _song(fit2_dir.parent, name, parts)
    env = dict(os.environ, ALIGN_SAMPLES=str(fit2_dir.parent / "samples"), ALIGN_MIDI=str(fit2_dir.parent / "midi"))
    subprocess.run([sys.executable, "-I", "fit2.py", str(songs), name], cwd=fit2_dir, env=env, check=True,
                   capture_output=True, text=True)
    his = json.loads((fit2_dir / f"report_{name}.json").read_text())
    ps = []
    for midi, audio, w, beats in mine:
        e = np.fromfile(fit2_dir / "cache" / (audio + ".env"), dtype="<f4")  # his own envelope
        ps.append(fit.Part(midi, beats, e, w, len(e) * dsp.HS))
    return his, fit.fit_song(ps, mode="fit2", bar_s=4.0, beat_s=1.0)


def _assert_parity(his, m, maxb):
    """Same decisions as his report: spb and offset within one step of his final grid (spb step/100 with
    step = 0.04/maxb, offset 1 ms; his report prints 7 / 4 decimals), drift, verdicts, z and margins within 0.05."""
    step = 0.04 / maxb
    assert abs(m.scale - his["spb"]) <= step / 100 + 5e-8, (m.scale, his["spb"])
    assert abs(m.offset - his["offset_s"]) <= 0.001 + 5e-5, (m.offset, his["offset_s"])
    assert m.drift == his["drift"]
    assert abs(m.z - his["z"]) <= 0.05 + 1e-9 and abs(m.beat_margin - his["beat_margin"]) <= 0.05, \
        (m.z, his["z"], m.beat_margin, his["beat_margin"])
    assert len(m.parts) == len(his["parts"])
    for mine, ref in zip(m.parts, his["parts"]):
        assert mine["name"] == ref["midi"] and mine["verdict"] == ref["verdict"], (mine, ref)
        assert abs(mine["z"] - ref["z"]) <= 0.05 + 1e-9 and abs(mine["beat_margin"] - ref["beat_margin"]) <= 0.05
        assert mine["dt_ms"] == ref["dt_ms"]
    # the windows behind drift and "check these bars": same windows, same numbers to his printed precision
    assert [(w["t"], w["resid_ms"]) for w in m.windows] == [(w["t"], w["resid_ms"]) for w in his["windows"]]
    assert all(abs(a["z"] - b["z"]) <= 0.1 + 1e-9 for a, b in zip(m.windows, his["windows"]))
    assert len(m.warp_vs_linear) == len(his["warp_vs_linear"])
    assert all(abs(a["linear"] - b["linear"]) <= 0.001 + 1e-9 and abs(a["warp"] - b["warp"]) <= 0.001 + 1e-9
               for a, b in zip(m.warp_vs_linear, his["warp_vs_linear"]))
    if his["drift"]:
        assert np.allclose(np.array(m.anchors)[:, 1], np.array(his["anchors"])[:, 1], atol=1e-5)


def _grid_part(seed, b0, b1, every, p, pitches):
    rng = np.random.default_rng(seed)
    q = np.arange(b0, b1, every)
    q = q[rng.random(len(q)) < p]
    return q, rng.choice(pitches, len(q))


def test_fit2_parity_late_first_note(fit2_dir):
    # three parts, the first notes ~5.9 s in (his beat-0 frame keeps those leading units), steady 128 BPM audio
    spb, off = 0.46875, 0.31
    parts = []
    for k, (stem, w, every, p, pitches, kind) in enumerate((("drums", 2, 0.25, 0.3, (36, 38, 42), "clicks"),
                                                            ("keys", 1, 0.5, 0.4, (57, 60, 64, 67), "tones"),
                                                            ("bass", 0.5, 1.0, 0.6, (40, 43, 45), "tones"))):
        q, ps = _grid_part(50 + k, 12.0, 108.0, every, p, pitches)
        parts.append((stem, w, q, ps, off + spb * q, kind))
    his, m = _run_both(fit2_dir, "Late", parts)
    _assert_parity(his, m, max(float(pt[2][-1]) for pt in parts))
    assert min(p["first_note_s"] for p in his["parts"]) > 5.5


def test_fit2_parity_gentle_drift(fit2_dir):
    # two parts, a live-ish 120 -> 123 BPM ramp: his DP warp and window rule on a real drift
    parts = []
    for k, (stem, w, every, p, pitches, kind) in enumerate((("drums", 2, 0.25, 0.3, (36, 38, 42), "clicks"),
                                                            ("keys", 1, 0.5, 0.4, (57, 60, 64, 67), "tones"))):
        q, ps = _grid_part(60 + k, 1.0, 121.0, every, p, pitches)
        parts.append((stem, w, q, ps, _ramp_times(np.concatenate([[0.0], q, [121.0]]), 0.4, 120.0, 123.0)[1:-1], kind))
    his, m = _run_both(fit2_dir, "Drift", parts)
    _assert_parity(his, m, max(float(pt[2][-1]) for pt in parts))
