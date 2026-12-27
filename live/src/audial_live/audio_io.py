"""Audio file helpers: inspect files for import, cut a recorded take to the exported range, export a clip offline."""
from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import soundfile as sf

from audial_live import undo_store

IMPORTABLE = (".wav", ".aif", ".aiff", ".flac", ".mp3", ".ogg", ".m4a", ".mp4", ".aac", ".caf")
SUBTYPES = {"16": "PCM_16", "24": "PCM_24", "32": "PCM_32", "float": "FLOAT"}


def info(path: str | Path) -> dict:
    """Length and format of an audio file (None fields when libsndfile can't read the format, e.g. m4a)."""
    p = Path(path)
    out = {"file": str(p), "name": p.name, "seconds": None, "sample_rate": None, "channels": None}
    try:
        i = sf.info(str(p))
        out.update(seconds=i.frames / float(i.samplerate), sample_rate=i.samplerate, channels=i.channels,
                   format=i.format, subtype=i.subtype)
    except Exception:
        pass
    return out


def peak_dbfs(data: np.ndarray) -> float | None:
    if data.size == 0:
        return None
    peak = float(np.max(np.abs(data)))
    return None if peak <= 0 else round(20 * np.log10(peak), 2)


def write(path: str | Path, data: np.ndarray, sr: int, bit_depth: str = "24") -> dict:
    path = Path(path)
    undo_store.keep_before_write(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fmt = {".wav": "WAV", ".aif": "AIFF", ".aiff": "AIFF", ".flac": "FLAC"}.get(path.suffix.lower())
    if fmt is None:
        raise ValueError("export to .wav, .aif or .flac")
    subtype = SUBTYPES.get(str(bit_depth), "PCM_24")
    if fmt == "FLAC" and subtype in ("FLOAT", "PCM_32"):
        subtype = "PCM_24"
    sf.write(str(path), data, sr, format=fmt, subtype=subtype)
    return {"file": str(path), "seconds": len(data) / float(sr), "sample_rate": sr,
            "channels": 1 if data.ndim == 1 else data.shape[1], "peak_dbfs": peak_dbfs(data), "bit_depth": str(bit_depth)}


def cut(src: str | Path, dest: str | Path, start_s: float, seconds: float, bit_depth: str = "24",
        sample_rate: int | None = None, at_most: bool = False) -> dict:
    """Copy `seconds` of `src` from `start_s` into `dest` (pads with silence if the take is short, or before the
    file's first sample when `start_s` is negative). at_most: never a sample longer than `seconds` (rounds the length
    down), for a clip that must end where the next one starts."""
    data, sr = sf.read(str(src), always_2d=True, dtype="float32")
    a = int(round(start_s * sr))
    n = int(math.floor(seconds * sr + 1e-6)) if at_most else int(round(seconds * sr))
    if a < 0:
        lead = np.zeros((min(-a, n), data.shape[1]), dtype=data.dtype)
        seg = np.concatenate([lead, data[0:max(0, a + n)]])
    else:
        seg = data[a:a + n]
    if len(seg) < n:
        seg = np.concatenate([seg, np.zeros((n - len(seg), data.shape[1]), dtype=data.dtype)])
    if sample_rate and sample_rate != sr:
        seg = resample(seg, sr, sample_rate)
        sr = sample_rate
    return write(dest, seg, sr, bit_depth)


def gapless_wav(src: str | Path) -> Path:
    """The gapless decode of an MP3 (the encoder's delay and padding taken off, as its LAME tag says), as a 32-bit float
    WAV beside it, for Live to play with no MP3 pad (align/livepad.py). Silence that is part of the audio stays. Named
    after the MP3; a WAV already there is never overwritten: one with this decode is reused, else " (2)", " (3)"...

    Raises ValueError when the decode's length doesn't match the tag (a decoder that isn't gapless), and OSError or
    soundfile's LibsndfileError (a RuntimeError) when the folder can't be written."""
    from audial_live.align import livepad
    src = Path(src)
    data, sr = sf.read(str(src), always_2d=True, dtype="float32")
    h = livepad.mp3_header(str(src))
    if h is not None and h.frames is not None and h.lame_delay is not None and h.lame_padding is not None:
        want = h.frames * h.frame_samples - h.lame_delay - h.lame_padding
        if len(data) != want:
            raise ValueError(f"{src.name} decoded to {len(data)} samples, but its tag says {want}: the decoder "
                             "didn't take the encoder's delay off, so its timing can't be trusted")
    k = 1
    while True:
        dest = src.with_name(f"{src.stem}.wav" if k == 1 else f"{src.stem} ({k}).wav")
        if not dest.exists():
            undo_store.keep_before_write(dest)
            sf.write(str(dest), data, sr, format="WAV", subtype="FLOAT")
            return dest
        try:
            old, old_sr = sf.read(str(dest), always_2d=True, dtype="float32")
            if old_sr == sr and old.shape == data.shape and np.array_equal(old, data):
                return dest
        except Exception:
            pass
        k += 1


def resample(x: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    """Linear-phase-free simple resampler (good enough for previews; exports normally keep Live's rate)."""
    n_out = int(round(len(x) * sr_out / float(sr_in)))
    t_in = np.arange(len(x)) / float(sr_in)
    t_out = np.arange(n_out) / float(sr_out)
    return np.stack([np.interp(t_out, t_in, x[:, c]) for c in range(x.shape[1])], axis=1).astype(np.float32)


BANDS = (31, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000)
FULL_SCALE = 32767 / 32768  # a sample at least this loud (either sign) is at the rail, in 16-bit terms


def full_scale(x: np.ndarray) -> tuple[int, int]:
    """(frames with any channel at full scale, the longest run of them in a row). One isolated rail sample isn't
    sustained overload; both are counts to compare before and after, not a verdict."""
    hot = np.any(np.abs(x) >= FULL_SCALE, axis=1)
    n = int(hot.sum())
    if not n:
        return 0, 0
    edges = np.diff(np.concatenate(([0], hot.astype(np.int8), [0])))
    starts, ends = np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)
    return n, int((ends - starts).max())


def analyze(path: str | Path, start_s: float = 0.0, seconds: float | None = None) -> dict:
    """Loudness and spectrum of a file (or a region of it): peak / RMS dBFS, crest factor, full-scale frames and their
    longest run, energy per octave band, spectral centroid, dominant frequency, stereo correlation."""
    data, sr = sf.read(str(path), always_2d=True, dtype="float32")
    a = max(0, int(start_s * sr))
    b = len(data) if seconds is None else min(len(data), a + int(seconds * sr))
    x = data[a:b]
    if len(x) == 0:
        return {"seconds": 0.0}
    mono = x.mean(axis=1)
    peak = float(np.max(np.abs(x)))
    rms = float(np.sqrt(np.mean(mono.astype(np.float64) ** 2)))

    def db(v):
        return None if v <= 0 else round(20 * np.log10(v), 2)

    n = 1 << int(np.ceil(np.log2(min(len(mono), sr * 8))))
    seg = mono[:n] if len(mono) >= n else np.pad(mono, (0, n - len(mono)))
    spec = np.abs(np.fft.rfft(seg * np.hanning(len(seg)))) ** 2
    freqs = np.fft.rfftfreq(len(seg), 1.0 / sr)
    total = float(spec.sum()) or 1.0
    bands = {}
    for f in BANDS:
        lo, hi = f / np.sqrt(2), f * np.sqrt(2)
        e = float(spec[(freqs >= lo) & (freqs < hi)].sum())
        bands[f"{f} Hz" if f < 1000 else f"{f // 1000} kHz"] = round(10 * np.log10(e / total), 1) if e > 0 else None
    corr = None
    if x.shape[1] >= 2 and np.std(x[:, 0]) > 0 and np.std(x[:, 1]) > 0:
        corr = round(float(np.corrcoef(x[:, 0], x[:, 1])[0, 1]), 3)
    return {"seconds": round(len(x) / sr, 4), "sample_rate": sr, "channels": x.shape[1], "peak_dbfs": db(peak),
            "rms_dbfs": db(rms), "crest_db": round(db(peak) - db(rms), 2) if peak > 0 and rms > 0 else None,
            "centroid_hz": round(float((freqs * spec).sum() / total), 1), "dominant_hz": round(float(freqs[np.argmax(spec)]), 1),
            "bands_db_rel": bands, "stereo_correlation": corr, "silent": peak < 1e-5,
            **dict(zip(("full_scale_frames", "longest_full_scale_run"), full_scale(x)))}
