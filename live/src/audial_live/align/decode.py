"""Audio file → the analysis signal: mono float32 at 20 kHz, the same samples as his
`ffmpeg -i FILE -ac 1 -ar 20000 -f f32le` (ffmpeg's stereo downmix and its default swr resampler, `dsp.resample`), so
his envelopes and Live's pad constants carry over unchanged. `load_native` stops before the resampling, for his
filtered envelopes (`ffmpeg -af <chain> -ac 1 -ar 20000`, see `dsp.band_signal`).

soundfile reads WAV/AIFF/FLAC/OGG/MP3 (its MP3 decode matches ffmpeg's sample for sample); macOS `afconvert`
decodes M4A/AAC/MP4, and anything soundfile can't read, to a temporary WAV. The container decides, not the name: an
M4A named .mp3 (an `ftyp` box) goes to afconvert (soundfile's MP3 decoder would resync through it and return noise).
"""
from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

from .dsp import SR, downmix, resample

AFCONVERT = "/usr/bin/afconvert"
AFCONVERT_TYPES = (".m4a", ".mp4", ".aac")
# The sample format ffmpeg's decoder hands its filters, by soundfile subtype: integer PCM takes ffmpeg's integer filter
# path (each stage's output truncated and clipped to that grid, see dsp.band_filter); everything else is float.
FFMPEG_FMT = {"PCM_S8": "s16", "PCM_U8": "s16", "PCM_16": "s16", "ULAW": "s16", "ALAW": "s16", "ALAC_16": "s16",
              "PCM_24": "s32", "PCM_32": "s32", "ALAC_20": "s32", "ALAC_24": "s32", "ALAC_32": "s32",
              "DOUBLE": "dbl"}


def load(path: str) -> tuple[np.ndarray, float]:
    """Decode `path` to mono float32 at 20 kHz; returns (signal, the file's own sample rate)."""
    mono, sr, _ = _read(Path(path), mono=True)
    return resample(mono, sr, SR), float(sr)


def load_native(path: str) -> tuple[np.ndarray, int, str]:
    """Decode `path` at the file's own rate, channels kept: returns ((frames, channels) float32, sample rate, ffmpeg's
    sample format "s16" | "s32" | "flt" | "dbl"). For his filtered envelopes, `dsp.band_signal(x, sr, chain, fmt)`."""
    return _read(Path(path), mono=False)


def _read(p: Path, mono: bool) -> tuple[np.ndarray, int, str]:
    if not p.is_file():
        raise ValueError(f"can't read {p.name}")
    if p.suffix.lower() not in AFCONVERT_TYPES and not _is_mp4(p):
        try:
            return _read_sf(p, mono)
        except (RuntimeError, OSError, ValueError, TypeError):
            pass
    got = _afconvert(p, mono)
    if got is None:
        raise ValueError(f"can't read {p.name}")
    return got


def _is_mp4(p: Path) -> bool:
    """An MP4/M4A container (its first box is `ftyp`), whatever the file is called."""
    try:
        with open(p, "rb") as f:
            return f.read(8)[4:8] == b"ftyp"
    except OSError:
        return False


def _read_sf(p: Path, mono: bool) -> tuple[np.ndarray, int, str]:
    """soundfile decode in blocks; with `mono`, downmixed block by block (a long stereo file never sits in memory whole)."""
    with sf.SoundFile(str(p)) as f:
        sr, fmt, ch = int(f.samplerate), FFMPEG_FMT.get(f.subtype, "flt"), f.channels
        shape = (lambda k: (k,)) if mono else (lambda k: (k, ch))
        out, i = np.empty(shape(max(f.frames, 0)), np.float32), 0
        for b in f.blocks(blocksize=1 << 18, dtype="float32", always_2d=True):
            m = downmix(b) if mono else b
            if i + len(m) > len(out):  # the header undercounted (possible for compressed files)
                out = np.concatenate([out[:i], np.empty(shape(max(len(out), len(m))), np.float32)])
            out[i:i + len(m)] = m
            i += len(m)
    return out[:i], sr, fmt


def _afconvert(p: Path, mono: bool) -> tuple[np.ndarray, int, str] | None:
    """AAC & co. → a temporary float WAV (ffmpeg's AAC decoder is float too)."""
    exe = AFCONVERT if Path(AFCONVERT).exists() else shutil.which("afconvert")
    if not exe:
        return None
    with tempfile.TemporaryDirectory(prefix="audial-align-") as d:
        out = Path(d) / "decoded.wav"
        src = p
        try:
            if _is_mp4(p) and p.suffix.lower() not in AFCONVERT_TYPES:  # afconvert goes by the name: give it .m4a
                src = Path(d) / "source.m4a"
                src.symlink_to(p.resolve())
            r = subprocess.run([exe, "-f", "WAVE", "-d", "LEF32", str(src), str(out)], capture_output=True, timeout=600)  # undo: temp
            if r.returncode != 0 or not out.is_file():
                return None
            return _read_sf(out, mono)
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            return None
