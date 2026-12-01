"""Live vs ffmpeg decode offset (his livepad.py): seconds Live adds at the start of a file. Measured 2026-11-25 with
Live's Crop: MP3 +2257 samples (51.18 ms at 44.1 kHz); M4A/AAC 0; WAV 0. live_time = analysis_time + live_pad(path).

Why 2257: ffmpeg (and soundfile) drop the MP3's encoder delay + the decoder's 529 samples (the LAME tag says how many)
and don't decode the Info frame; Live keeps all three. His files: LAME delay 576 + 529 + one 1152-sample Info frame.

`mp3_header` reads the file, not its name: an M4A named .mp3 starts with an `ftyp` box, not MPEG frames, and gets 0.
`pad_for` gives the pad and whether it is the verified kind (MPEG-1 Layer III at 44.1 kHz with an Info/Xing frame, and
the measured LAME delay when it has a tag); any other MP3 gets its LAME delay + 529 + one frame (0 without a tag),
unverified (the tool flags it: "this MP3's timing in Live isn't verified; check it by ear").
"""
from __future__ import annotations

import os
from dataclasses import dataclass

MP3_PAD_SAMPLES = 2257
DECODER_DELAY = 529  # samples every MP3 decoder adds (LAME's documented decoder delay)
VERIFIED_DELAY = 576  # the LAME encoder delay of the files Live's pad was measured on (576 + 529 + 1152 = 2257)
VERIFIED_RATE = 44100
_SCAN = 1 << 16  # bytes after the ID3 tag searched for the first frame
_NOT_MP3 = (b"RIFF", b"FORM", b"fLaC", b"OggS", b"caff", b"MThd")  # containers that are never MPEG audio

_RATES = {"1": (44100, 48000, 32000), "2": (22050, 24000, 16000), "2.5": (11025, 12000, 8000)}
_KBPS_L3 = {"1": (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320),
            "2": (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)}


@dataclass
class Mp3Header:
    version: str  # "1" | "2" | "2.5" (MPEG version)
    layer: int  # 3 (only Layer III is accepted)
    sample_rate: int
    frame_samples: int  # 1152 (MPEG-1), 576 (MPEG-2/2.5)
    xing: bool  # the first frame is an Info/Xing frame (no audio)
    lame_delay: int | None  # encoder delay from the LAME tag (LAME, Lavc, Lavf), None without one


def _frame(b: bytes, i: int) -> tuple[str, int, int, int] | None:
    """(version, sample rate, channel mode, frame length) of an MPEG-1/2/2.5 Layer III frame header at b[i], or None.
    Free format (bitrate index 0) and Layers I/II are refused: they are where false syncs in other data land (PCM
    `FF FF 00 00` reads as Layer I, and a free-format frame has no length to check the next frame against)."""
    if i + 4 > len(b) or b[i] != 0xFF or (b[i + 1] & 0xE0) != 0xE0:
        return None
    v = {0: "2.5", 2: "2", 3: "1"}.get((b[i + 1] >> 3) & 3)
    layer3 = (b[i + 1] >> 1) & 3 == 1
    bri, sri = b[i + 2] >> 4, (b[i + 2] >> 2) & 3
    if v is None or not layer3 or bri in (0, 15) or sri == 3:
        return None
    sr = _RATES[v][sri]
    kbps = _KBPS_L3["1" if v == "1" else "2"][bri]
    return v, sr, b[i + 3] >> 6, (144 if v == "1" else 72) * kbps * 1000 // sr + ((b[i + 2] >> 1) & 1)


def mp3_header(path: str) -> Mp3Header | None:
    """The first MPEG audio frame of `path` (after any ID3v2 tags), or None when the file isn't MPEG audio."""
    try:
        with open(path, "rb") as f:
            b = f.read(12)
            if len(b) < 12 or b[4:8] == b"ftyp" or b[:4] in _NOT_MP3:
                return None
            start = 0
            while True:  # skip ID3v2 tags (artwork can make them large)
                f.seek(start)
                t = f.read(10)
                if len(t) < 10 or t[:3] != b"ID3":
                    break
                start += 10 + ((t[6] & 127) << 21 | (t[7] & 127) << 14 | (t[8] & 127) << 7 | (t[9] & 127))
                start += 10 if t[5] & 0x10 else 0  # footer
            f.seek(start)
            b = f.read(_SCAN + 4096)
    except OSError:
        return None
    for j in range(0, min(len(b) - 4, _SCAN)):
        h = _frame(b, j)
        if h is None:
            continue
        v, sr, mode, length = h
        nxt = _frame(b, j + length)  # a real stream: the next frame follows, same version and rate
        if nxt is None or nxt[0] != v or nxt[1] != sr:
            continue
        side = (17 if mode == 3 else 32) if v == "1" else (9 if mode == 3 else 17)
        x = j + 4 + side
        xing = b[x:x + 4] in (b"Xing", b"Info")
        delay = None
        if xing:
            flags = int.from_bytes(b[x + 4:x + 8], "big")
            q = x + 8 + 4 * bool(flags & 1) + 4 * bool(flags & 2) + 100 * bool(flags & 4) + 4 * bool(flags & 8)
            if b[q:q + 4] in (b"LAME", b"Lavc", b"Lavf") and q + 24 <= len(b):  # ffmpeg's mp3dec reads these
                delay = b[q + 21] << 4 | b[q + 22] >> 4
        return Mp3Header(v, 3, sr, 1152 if v == "1" else 576, xing, delay)
    return None


def _container(path: str) -> bytes | None:
    """The first 12 bytes when they name a container that is never MPEG audio (MP4/M4A, WAV, AIFF, FLAC, OGG, CAF)."""
    try:
        with open(path, "rb") as f:
            b = f.read(12)
    except OSError:
        return None
    return b if len(b) >= 8 and (b[4:8] == b"ftyp" or b[:4] in _NOT_MP3) else None


def _mpeg_by_name_or_decoder(path: str) -> bool:
    """Named .mp3, or soundfile (libsndfile's mpg123) reads it as MPEG audio."""
    if os.path.splitext(str(path))[1].lower() in (".mp3", ".mp2", ".mpga"):
        return True
    try:
        import soundfile as sf
        return sf.info(str(path)).format == "MP3"
    except Exception:
        return False


def pad_for(path: str) -> tuple[float, bool]:
    """(seconds Live plays `path` later than its decode, verified). Not MPEG audio: (0, True) — M4A/AAC and WAV were
    measured at 0, and AIFF/FLAC/OGG decode without padding. An MP3 (by name or by its decoder) whose frames can't be
    found: (0, False), so the tool says its timing isn't verified rather than trusting 0."""
    h = mp3_header(path)
    if h is None:
        if _container(path) is None and _mpeg_by_name_or_decoder(path):
            return 0.0, False
        return 0.0, True
    if (h.version == "1" and h.layer == 3 and h.sample_rate == VERIFIED_RATE and h.xing
            and h.lame_delay in (None, VERIFIED_DELAY)):
        return MP3_PAD_SAMPLES / VERIFIED_RATE, True
    if h.lame_delay is None:
        return 0.0, False
    return (h.lame_delay + DECODER_DELAY + h.frame_samples) / h.sample_rate, False


def live_pad(path: str, sr: float) -> float:
    """The pad of `path` from its header (pad_for); a path that can't be read keeps his rule by extension."""
    if os.path.isfile(str(path)):
        return pad_for(str(path))[0]
    return MP3_PAD_SAMPLES / sr if os.path.splitext(str(path))[1].lower() == ".mp3" else 0.0
