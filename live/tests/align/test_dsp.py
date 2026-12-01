"""The DSP port against the author's C helpers (compiled from reference/alignment/src at test time) and ffmpeg."""
import math
import shutil
import subprocess
import time
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from audial_live.align import decode, dsp

REF = Path(__file__).resolve().parents[2] / "reference" / "alignment" / "src"
SR = 20000
N = 12 * SR
SPB, OFF = 0.5, 0.8
DRUM_BEATS = [b / 2 for b in range(44) if b not in (7, 13, 22, 31, 38)]
TONE_BEATS = [float(b) for b in range(0, 22, 2)]


def _when(b):
    """Audio time of a beat: SPB/OFF with a slow drift, so the DP warp has something to follow."""
    return OFF + SPB * b * (1 + 0.004 * b / 22)


def _bursts(rng):
    x = np.zeros(N)
    L = int(0.06 * SR)
    for k, b in enumerate(DRUM_BEATS):
        i = int(round(_when(b) * SR))
        seg = rng.standard_normal(L) * (0.3 + 0.2 * (k % 3)) * np.exp(-np.arange(L) / (0.012 * SR))
        x[i:i + L] += seg[:max(0, min(L, N - i))]
    return x


def _tone(f0=220.0):
    x = np.zeros(N)
    t = np.arange(int(0.9 * SPB * SR)) / SR
    env = np.minimum(1, t / 0.005) * np.exp(-t / 0.4)
    note = sum(np.sin(2 * np.pi * f0 * h * t) / h for h in (1, 2, 3, 4)) * env * 0.3
    for b in TONE_BEATS:
        i = int(round(_when(b) * SR))
        x[i:i + len(note)] += note[:max(0, min(len(note), N - i))]
    return x


@pytest.fixture(scope="module")
def sig():
    rng = np.random.default_rng(7)
    drums, tone = _bursts(rng), _tone()
    floor = rng.standard_normal(N) * 1e-4
    return {"drums": (drums + floor).astype(np.float32), "tone": (tone + floor).astype(np.float32),
            "mix": (drums + tone + floor).astype(np.float32)}


@pytest.fixture(scope="module")
def cbin(tmp_path_factory):
    if not REF.exists():
        pytest.skip("needs the owner's private reference scripts (reference/alignment, not in the public repo)")
    cc = shutil.which("cc")
    if not cc:
        pytest.skip("needs a C compiler (cc)")
    d = tmp_path_factory.mktemp("cbin")
    for c in sorted(REF.glob("*.c")):
        subprocess.run([cc, "-O3", "-o", str(d / c.stem), str(c), "-lm"], check=True, capture_output=True)
    return d


def _run(cbin, *args):
    return subprocess.run([str(cbin / args[0])] + [str(a) for a in args[1:]], check=True, capture_output=True,
                          text=True).stdout


def _f32(path, x):
    np.asarray(x, dtype="<f4").tofile(path)
    return path


def _rd(path):
    return np.fromfile(path, dtype="<f4")


@pytest.fixture(scope="module")
def stems(cbin, sig, tmp_path_factory):
    """Both stems' C envelopes, as dsp.Stem (port) and as a core.c CFG file (C)."""
    d = tmp_path_factory.mktemp("core")
    out, lines = [], ["2"]
    for name, w, beats in (("drums", 2.0, DRUM_BEATS), ("tone", 1.0, TONE_BEATS)):
        raw, env = _f32(d / f"{name}.f32", sig[name]), d / f"{name}.env"
        _run(cbin, "core", "env", raw, env)
        out.append(dsp.Stem(_rd(env), w, np.array(beats)))
        lines += [f"{env}\t{w!r} {len(beats)}", " ".join(repr(b) for b in beats)]
    cfg = d / "song.cfg"
    cfg.write_text("\n".join(lines) + "\n")
    return out, cfg


def _rows(text):
    return [tuple(float(v) for v in ln.split()) for ln in text.splitlines() if ln.strip()]


def test_onset_env_matches_core_c(cbin, sig, tmp_path):
    raw, env = _f32(tmp_path / "x.f32", sig["mix"]), tmp_path / "x.env"
    _run(cbin, "core", "env", raw, env)
    c, port = _rd(env), dsp.onset_env(sig["mix"])
    assert port.dtype == np.float32 and len(port) == len(c) == N // 100
    assert np.max(np.abs(port[50:] - c[50:])) < 0.05
    assert port.min() >= -1 and port.max() <= 6


def test_grid_and_coarse_match_core_c(cbin, stems):
    st, cfg = stems
    s0, s1, ns, o0, o1, no = 0.49, 0.51, 61, 0.7, 0.9, 41
    (c_score, c_spb, c_off), = _rows(_run(cbin, "core", "grid", cfg, s0, s1, ns, o0, o1, no))
    score, spb, off = dsp.grid(st, s0, s1, ns, o0, o1, no)
    assert abs(spb - c_spb) <= (s1 - s0) / (ns - 1) + 1e-7
    assert abs(off - c_off) <= (o1 - o0) / (no - 1) + 1e-5
    assert abs(score - c_score) < 1e-3
    assert abs(dsp.score(st, spb, off) - score) < 1e-12

    maxb, L = max(max(s.b) for s in st), N / SR
    smin, smax, sstep = 0.35 * L / maxb, (L + 40) / maxb, 0.04 / maxb
    c_top = sorted(_rows(_run(cbin, "core", "coarse", cfg, smin, smax, sstep, -40, 60)), reverse=True)
    top = dsp.coarse(st, smin, smax, sstep, -40, 60)
    assert len(top) == len(c_top) == 12
    assert top == sorted(top, reverse=True)
    assert abs(top[0][1] - c_top[0][1]) <= sstep + 1e-7 and abs(top[0][2] - c_top[0][2]) <= 0.05 + 1e-4
    for (cq, cs, co) in c_top:  # every C candidate is in the port's list
        assert any(abs(q - cq) < 1e-3 and abs(s - cs) <= sstep + 1e-7 and abs(o - co) <= 0.05 + 1e-4 for q, s, o in top)


def test_dtw_matches_core_c(cbin, stems):
    st, cfg = stems
    maxb = max(max(s.b) for s in st)
    U = 2.0 ** round(math.log2(max(0.25, 2.0 / SPB)))
    KU = int(maxb // U) + 2
    args = (U, SPB, OFF, 5.0, 0.01, 0.85, 1.15, 31, 200.0, KU)
    c = np.array([r[0] for r in _rows(_run(cbin, "core", "dtw", cfg, *args))])
    port = dsp.dtw(st, *args)
    assert port.shape == (KU + 1,)
    assert np.max(np.abs(port - c)) < 0.001


@pytest.mark.parametrize("win", [160, 80, 40, 60])
def test_band_env_matches_bandenv_c(cbin, sig, tmp_path, win):
    raw, out = _f32(tmp_path / "x.f32", sig["mix"]), tmp_path / "x.db"
    _run(cbin, "bandenv", raw, out, win)
    c, port = _rd(out), dsp.band_env(sig["mix"], win)
    assert port.dtype == np.float32 and len(port) == len(c) == math.ceil(N / 20)
    assert np.max(np.abs(port - c)) < 0.1


def test_pitch_env_matches_pitchenv_c(cbin, sig, tmp_path):
    pitches = [33, 45, 52, 57, 64, 69, 81, 100]  # all three windows (4096 / 2048 / 1024)
    raw = _f32(tmp_path / "x.f32", sig["mix"])
    _run(cbin, "pitchenv", raw, tmp_path / "p", *pitches)
    port = dsp.pitch_env(sig["mix"], pitches)
    assert sorted(port) == pitches
    for p in pitches:
        c = _rd(tmp_path / f"p_{p}.db")
        assert port[p].dtype == np.float32 and len(port[p]) == len(c) == N // 40
        assert np.max(np.abs(port[p] - c)) < 0.2, p


def test_xcorr_matches_xc_c(cbin, sig, tmp_path):
    rng = np.random.default_rng(11)
    a = sig["mix"]
    for lag, maxlag_s, center in ((37, 0.01, 0), (-55, 0.001, -50)):
        b = np.roll(a, lag) * 0.8 + rng.standard_normal(N).astype(np.float32) * 1e-3
        fa, fb = _f32(tmp_path / "a.f32", a), _f32(tmp_path / "b.f32", b)
        (c_lag, c_score), = _rows(_run(cbin, "xc", fa, fb, SR, 1.0, 6.0, maxlag_s, center))
        got, score = dsp.xcorr(a, b.astype(np.float32), SR, 1.0, 6.0, maxlag_s, center)
        assert got == int(c_lag) == lag
        assert abs(score - c_score) < 1e-3


def _level_db(y):
    return 20 * np.log10(np.sqrt(np.mean(np.asarray(y[4000:], np.float64) ** 2)))


def test_band_filter_bands():
    t = np.arange(SR) / SR
    for f, keep, cut in ((60, "low", "high"), (9000, "high", "low")):
        x = (0.5 * np.sin(2 * np.pi * f * t)).astype(np.float32)
        ref = _level_db(x)
        assert _level_db(dsp.band_filter(x, dsp.BANDS[keep][0])) > ref - 3, (f, keep)
        assert _level_db(dsp.band_filter(x, dsp.BANDS[cut][0])) <= ref - 30, (f, cut)
    assert dsp.band_filter(x, dsp.BANDS["full"][0]).dtype == np.float32


def _ffmpeg():
    return shutil.which("ffmpeg") or next((p for p in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg") if Path(p).exists()), None)


def test_biquad_matches_ffmpeg(tmp_path):
    ff = _ffmpeg()
    if not ff:
        pytest.skip("needs ffmpeg")
    # 4 s: longer than one of the port's 65 536-sample passes, so the carried filter state is checked too
    x = (np.random.default_rng(5).standard_normal(4 * SR) * 0.2).astype(np.float32)
    src, out = tmp_path / "noise.wav", tmp_path / "out.f32"
    sf.write(src, x, SR, subtype="FLOAT")
    subprocess.run([ff, "-nostdin", "-v", "error", "-y", "-i", str(src), "-af", "highpass=f=200,lowpass=f=2500",
                    "-ac", "1", "-ar", str(SR), "-f", "f32le", str(out)], check=True)
    want = _rd(out)
    got = dsp.band_filter(x, [("highpass", 200), ("lowpass", 2500)])
    assert got.dtype == np.float32 and len(got) == len(want) == len(x)
    assert np.max(np.abs(got - want)) < 1e-3


HITS = np.arange(0.5, 11.5, 0.37)


@pytest.fixture(scope="module")
def stereo_44k(tmp_path_factory):
    """A 44.1 kHz stereo song excerpt as float, 24-bit and 16-bit WAV and as MP3: drum hits (peaks past full scale, so
    the integer formats clip), a bass line on the left, a tone on the right, a faint noise floor."""
    ff = _ffmpeg()
    if not ff:
        pytest.skip("needs ffmpeg")
    sr, n = 44100, 44100 * 12
    rng = np.random.default_rng(4)
    x = np.zeros((n, 2))
    L = int(0.08 * sr)
    for k, t in enumerate(HITS):
        i = int(t * sr)
        x[i:i + L] += rng.standard_normal((L, 2)) * (0.15 + 0.1 * (k % 3)) * np.exp(-np.arange(L) / (0.015 * sr))[:, None]
    tt = np.arange(n) / sr
    x[:, 0] += 0.1 * np.sin(2 * np.pi * 82.4 * tt) * (np.sin(2 * np.pi * 0.5 * tt) > 0)
    x[:, 1] += 0.05 * np.sin(2 * np.pi * 330 * tt)
    x += rng.standard_normal((n, 2)) * 1e-4
    d = tmp_path_factory.mktemp("stereo44k")
    files = {}
    for kind, subtype in (("float", "FLOAT"), ("pcm24", "PCM_24"), ("pcm16", "PCM_16")):
        files[kind] = d / f"{kind}.wav"
        sf.write(files[kind], x.astype(np.float32), sr, subtype=subtype)
    files["mp3"] = d / "song.mp3"
    subprocess.run([ff, "-nostdin", "-v", "error", "-y", "-i", str(files["float"]), "-c:a", "libmp3lame", "-b:a", "256k",
                    str(files["mp3"])], check=True)
    return ff, files


def _attacks(e):
    """His refine_drums onset(): the sharpest 3-ms rise within ±30 ms of each hit, then the half-rise point (1 ms).
    Returns (attack ms, rise dB) per hit; he acts only on rises above 6 dB."""
    out, rises = [], []
    for t in HITS:
        i0, i1 = int((t - 0.03) * 1000), int((t + 0.03) * 1000)
        rise = [(e[i + 2] + e[i + 3] + e[i + 4]) / 3 - (e[i - 4] + e[i - 3] + e[i - 2]) / 3 for i in range(i0, i1)]
        bi = i0 + int(np.argmax(rise))
        lo = (e[bi - 4] + e[bi - 3] + e[bi - 2]) / 3
        thr = lo + 0.5 * (max(e[bi:bi + 15]) - lo)
        j = bi - 4
        while j < bi + 10 and e[j] < thr:
            j += 1
        out.append(j)
        rises.append(max(rise))
    return np.array(out), np.array(rises)


@pytest.mark.parametrize("kind,fmt", [("float", "flt"), ("mp3", "flt"), ("pcm24", "s32"), ("pcm16", "s16")])
def test_band_signal_matches_ffmpeg_bandenv(cbin, stereo_44k, tmp_path, kind, fmt):
    """End to end, every chain in BANDS and MONO: file → band_signal → band_env vs his
    `ffmpeg -i FILE -af <chain> -ac 1 -ar 20000` → bandenv. ffmpeg's float filters keep float32 state (the port
    float64), so the low chains differ by ~1e-4 in quiet frames; integer sources take ffmpeg's integer path."""
    ff, files = stereo_44k
    x, sr, got_fmt = decode.load_native(str(files[kind]))
    assert (sr, got_fmt, x.shape[1]) == (44100, fmt, 2)
    raw, db = tmp_path / "ff.f32", tmp_path / "ff.db"
    chains = {**dsp.BANDS, **{f"mono {k}": (v, 160) for k, v in dsp.MONO.items()}}
    for name, (chain, win) in chains.items():
        af = ["-af", ",".join(f"{k}=f={v}" for k, v in chain)] if chain else []
        subprocess.run([ff, "-nostdin", "-v", "error", "-y", "-i", str(files[kind])] + af +
                       ["-ac", "1", "-ar", str(SR), "-f", "f32le", str(raw)], check=True)
        _run(cbin, "bandenv", raw, db, win)
        want = _rd(db)
        got = dsp.band_env(dsp.band_signal(x, sr, chain, got_fmt), win)
        assert len(got) == len(want), name
        diff = np.abs(got - want)
        assert np.median(diff) < 0.01 and diff.max() < 0.5, (name, float(np.median(diff)), float(diff.max()))
        (at_got, rise_got), (at_want, rise_want) = _attacks(got), _attacks(want)
        sure = rise_want > 6  # the attacks his drum pass would use
        assert np.array_equal(rise_got > 6, sure), name
        moved = (at_got - at_want)[sure]
        if name == "high":
            assert sure.sum() >= len(HITS) // 2 and not moved.any(), (name, moved)
        assert np.abs(moved).max(initial=0) <= 1 and np.count_nonzero(moved) <= 1, (name, moved)


def test_long_stem_is_fast(tmp_path):
    sr, n = 48000, 8 * 60 * 48000
    rng = np.random.default_rng(3)
    path = tmp_path / "long.wav"
    with sf.SoundFile(path, "w", sr, 2, subtype="PCM_16") as f:
        for i in range(0, n, 30 * sr):
            f.write((rng.standard_normal((min(30 * sr, n - i), 2)) * 0.1).astype(np.float32))
    pitches = [28, 33, 36, 40, 43, 45, 48, 52, 57, 60, 64, 72]  # all three pitchenv windows
    t0 = time.perf_counter()
    x, file_sr = decode.load(str(path))
    env = dsp.onset_env(x)
    pe = dsp.pitch_env(x, pitches)
    took = time.perf_counter() - t0
    assert file_sr == sr and len(x) == 8 * 60 * SR
    assert len(env) == len(x) // 100 and all(len(v) == len(x) // 40 for v in pe.values())
    assert took < 20, f"load + onset_env + pitch_env took {took:.1f} s"
