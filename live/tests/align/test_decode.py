"""Decoding to the analysis signal (mono float32 at 20 kHz, as his `ffmpeg -ac 1 -ar 20000`), and Live's MP3 pad."""
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from audial_live.align import decode, dsp, livepad

CLICKS = [0.25, 0.8, 1.333, 2.1, 2.7]


def _clicks(sr, seconds=3.0, ch=2):
    x = np.zeros((int(sr * seconds), ch), np.float32)
    for t in CLICKS:
        i = int(round(t * sr))
        x[i - 10:i + 11] = 0.8 * np.hanning(21)[:, None]
    return x


def _click_times(y, sr):
    m = np.abs(np.asarray(y, np.float64))
    if m.ndim == 2:
        m = m.mean(axis=1)
    out = []
    for t in CLICKS:
        i0, i1 = int((t - 0.05) * sr), int((t + 0.05) * sr)
        out.append((i0 + int(np.argmax(m[i0:i1]))) / sr)
    return np.array(out)


def test_load_wav_resamples_to_20k(tmp_path):
    p = tmp_path / "clicks.wav"
    sf.write(p, _clicks(44100), 44100, subtype="PCM_16")
    y, sr = decode.load(str(p))
    assert sr == 44100.0 and isinstance(sr, float)
    assert y.dtype == np.float32 and y.ndim == 1 and len(y) == 60000
    assert np.max(np.abs(_click_times(y, 20000) - np.array(CLICKS))) < 0.0001


def _ffmpeg():
    return shutil.which("ffmpeg") or next((p for p in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg") if Path(p).exists()), None)


def test_load_matches_ffmpeg(tmp_path):
    """Same samples as his `ffmpeg -i F -ac 1 -ar 20000 -f f32le` (swr's default resampler, stereo downmix)."""
    ff = _ffmpeg()
    if not ff:
        pytest.skip("needs ffmpeg")
    rng = np.random.default_rng(2)
    files = []
    # lengths chosen so swr's end-of-stream count is exercised (an off-by-one there shows up as a length mismatch)
    for name, sr, n, ch, subtype in (("a.wav", 44100, 96004, 2, "FLOAT"), ("b.wav", 48000, 96005, 1, "PCM_24"),
                                     ("c.wav", 96000, 96001, 2, "PCM_16"), ("d.aiff", 22050, 50001, 2, "PCM_16"),
                                     ("e.wav", 20000, 40000, 2, "PCM_16"), ("g.flac", 24000, 96001, 2, "PCM_16"),
                                     ("h.wav", 44056, 50001, 1, "PCM_16")):
        files.append(tmp_path / name)
        sf.write(files[-1], (rng.standard_normal((n, ch)) * 0.1).astype(np.float32), sr, subtype=subtype)
    files.append(tmp_path / "f.mp3")
    subprocess.run([ff, "-nostdin", "-v", "error", "-y", "-i", str(files[0]), "-c:a", "libmp3lame", "-b:a", "192k",
                    str(files[-1])], check=True)
    for f in files:
        raw = tmp_path / (f.name + ".f32")
        subprocess.run([ff, "-nostdin", "-v", "error", "-y", "-i", str(f), "-ac", "1", "-ar", "20000", "-f", "f32le",
                        str(raw)], check=True)
        want = np.fromfile(raw, dtype="<f4")
        got, _ = decode.load(str(f))
        assert len(got) == len(want), f.name
        assert np.max(np.abs(got - want)) < 1e-5, f.name


def test_load_native_keeps_rate_channels_and_format(tmp_path):
    x = _clicks(48000)
    for subtype, fmt in (("PCM_16", "s16"), ("PCM_24", "s32"), ("FLOAT", "flt")):
        p = tmp_path / f"{subtype}.wav"
        sf.write(p, x, 48000, subtype=subtype)
        y, sr, got = decode.load_native(str(p))
        assert (sr, got, y.dtype, y.shape) == (48000, fmt, np.float32, x.shape)
        assert np.max(np.abs(y - x)) < 1e-4
    mono, _ = decode.load(str(p))
    assert np.array_equal(mono, dsp.resample(dsp.downmix(y), 48000))


def test_load_m4a_via_afconvert(tmp_path):
    if sys.platform != "darwin" or not Path("/usr/bin/afconvert").exists():
        pytest.skip("afconvert is macOS-only")
    wav, m4a = tmp_path / "clicks.wav", tmp_path / "clicks.m4a"
    sf.write(wav, _clicks(44100), 44100, subtype="PCM_16")
    subprocess.run(["/usr/bin/afconvert", "-f", "m4af", "-d", "aac", str(wav), str(m4a)], check=True, capture_output=True)
    y, sr = decode.load(str(m4a))
    ref, _ = decode.load(str(wav))
    assert sr == 44100.0 and y.dtype == np.float32 and abs(len(y) - len(ref)) <= 1
    assert np.max(np.abs(_click_times(y, 20000) - _click_times(ref, 20000))) < 0.001


def test_live_pad():
    assert livepad.live_pad("/x/Stem.mp3", 44100) == 2257 / 44100
    assert livepad.live_pad("/x/Stem.MP3", 48000) == 2257 / 48000
    assert livepad.live_pad("/x/Stem.m4a", 44100) == 0.0
    assert livepad.live_pad("/x/Stem.wav", 44100) == 0.0


def _lame_like(path, frame: bytes, info: bytes | None, id3: int = 0):
    """A minimal MPEG audio file: an optional ID3v2 tag, then a frame (header + side info + an Info/Xing tag with a
    LAME extension when given), then a second frame, so the stream checks out."""
    h = int.from_bytes(frame[:4], "big")
    v1, sr_i, bri = (h >> 19) & 3 == 3, (h >> 10) & 3, (h >> 12) & 15
    sr = {True: (44100, 48000, 32000), False: (22050, 24000, 16000)}[v1][sr_i]
    kbps = ((0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320) if v1 else
            (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160))[bri]
    n = (144 if v1 else 72) * kbps * 1000 // sr
    side = (17 if (h >> 6) & 3 == 3 else 32) if v1 else (9 if (h >> 6) & 3 == 3 else 17)
    f = bytearray(n)
    f[:4] = frame[:4]
    if info is not None:
        f[4 + side:4 + side + len(info)] = info
    tag = b""
    if id3:
        size = bytes(((id3 >> 21) & 127, (id3 >> 14) & 127, (id3 >> 7) & 127, id3 & 127))
        tag = b"ID3\x04\x00\x00" + size + b"\x00" * id3
    Path(path).write_bytes(tag + bytes(f) + frame[:4] + b"\x00" * (n - 4))
    return str(path)


def _info(delay: int, frames: int = 5000) -> bytes:
    """An Info tag (frames + bytes + TOC + quality) counting `frames` (5000: 131 s, in the range Live's pad was
    measured on) and a LAME tag carrying `delay` (12 bits) and padding 0."""
    lame = b"LAME3.100" + b"\x00" * 12 + bytes((delay >> 4, (delay & 15) << 4, 0))
    return b"Info" + (15).to_bytes(4, "big") + frames.to_bytes(4, "big") + b"\x00" * (4 + 100 + 4) + lame


def test_mp3_pad_from_the_header(tmp_path):
    """His 2257 for the verified kind (MPEG-1 Layer III, 44.1 kHz, an Info frame, LAME delay 576, at least 100 s long);
    the same header on a shorter file: 2257, unverified; other MP3s: LAME delay + 529 + one frame, flagged unverified,
    or 0 without a LAME tag; an M4A named .mp3 gets 0 (its container)."""
    v1_44, v1_48, v2_22 = b"\xff\xfb\x90\x64", b"\xff\xfb\x94\x64", b"\xff\xf3\x80\x64"  # 128/128/64 kbps, stereo
    cases = [
        (_lame_like(tmp_path / "a.mp3", v1_44, _info(576), id3=300), 2257 / 44100, True),
        # the same header on a 0.1 s file: Live measured 2833 on those, so 2257 is only an estimate there
        (_lame_like(tmp_path / "a5.mp3", v1_44, _info(576, frames=5)), 2257 / 44100, False),
        (_lame_like(tmp_path / "a90.mp3", v1_44, _info(576, frames=3445)), 2257 / 44100, False),  # 90 s
        (_lame_like(tmp_path / "b.mp3", v1_44, _info(1105)), (1105 + 529 + 1152) / 44100, False),
        (_lame_like(tmp_path / "c.mp3", v1_48, _info(576)), (576 + 529 + 1152) / 48000, False),
        (_lame_like(tmp_path / "d.mp3", v2_22, _info(576)), (576 + 529 + 576) / 22050, False),
        (_lame_like(tmp_path / "e.mp3", v1_44, None), 0.0, False),
    ]
    for path, pad, verified in cases:
        assert livepad.pad_for(path) == pytest.approx((pad, verified)), path
        assert livepad.live_pad(path, 44100) == pytest.approx(pad)
    h = livepad.mp3_header(cases[0][0])
    assert (h.version, h.layer, h.sample_rate, h.frame_samples, h.xing, h.lame_delay) == ("1", 3, 44100, 1152, True, 576)
    wav = tmp_path / "x.wav"
    sf.write(wav, _clicks(44100), 44100)
    assert livepad.pad_for(str(wav)) == (0.0, True) and livepad.mp3_header(str(wav)) is None
    if Path("/usr/bin/afconvert").exists():
        m4a = tmp_path / "x.mp3"  # an M4A named .mp3
        subprocess.run(["/usr/bin/afconvert", "-f", "m4af", "-d", "aac", str(wav), str(m4a)], check=True, capture_output=True)
        assert livepad.pad_for(str(m4a)) == (0.0, True) and livepad.live_pad(str(m4a), 44100) == 0.0


def test_mp3_header_refuses_false_syncs(tmp_path):
    """Only Layer III with a real bitrate, followed by a second frame: PCM `FF FF 00 00` (Layer I), free format and
    a lone frame aren't MP3 headers. A file named .mp3 without one is unverified at 0 (the tool flags it)."""
    pcm = tmp_path / "pcm.raw"
    pcm.write_bytes(b"\xff\xff\x00\x00" * 5000)
    free = tmp_path / "free.bin"
    free.write_bytes((b"\xff\xfb\x04\x64" + b"\x00" * 413) * 4)  # bitrate index 0
    layer2 = tmp_path / "l2.bin"
    layer2.write_bytes((b"\xff\xfd\x90\x64" + b"\x00" * 413) * 4)
    lone = tmp_path / "lone.bin"
    lone.write_bytes(b"\xff\xfb\x90\x64" + b"\x00" * 200)  # no second frame where the first one ends
    jpeg_icc = tmp_path / "art.bin"
    jpeg_icc.write_bytes(b"\xff\xd8\xff\xe2\x0c\x58ICC_PROFILE" + bytes(range(256)) * 8)
    for f in (pcm, free, layer2, lone, jpeg_icc):
        assert livepad.mp3_header(str(f)) is None, f.name
        # free format is real MPEG audio (soundfile's decoder reads it), just without a pad we can read: unverified
        assert livepad.pad_for(str(f)) == (0.0, f is not free), f.name
    junk = tmp_path / "broken.mp3"
    junk.write_bytes(b"\x00\x01" * 4000)
    assert livepad.mp3_header(str(junk)) is None and livepad.pad_for(str(junk)) == (0.0, False)
    real = _lame_like(tmp_path / "ok.bin", b"\xff\xfb\x90\x64", _info(576))  # the name doesn't matter
    assert livepad.pad_for(real) == pytest.approx((2257 / 44100, True))


@pytest.mark.skipif(not Path("/usr/bin/afconvert").exists(), reason="needs macOS afconvert")
def test_m4a_named_mp3_decodes_as_m4a(tmp_path):
    """The container decides: soundfile's MP3 decoder would resync through an MP4 file and return a few ms of noise."""
    wav, m4a, fake = tmp_path / "c.wav", tmp_path / "c.m4a", tmp_path / "c.mp3"
    sf.write(wav, _clicks(44100), 44100, subtype="PCM_16")
    subprocess.run(["/usr/bin/afconvert", "-f", "m4af", "-d", "aac", str(wav), str(m4a)], check=True, capture_output=True)
    shutil.copy(m4a, fake)
    y, sr = decode.load(str(fake))
    ref, _ = decode.load(str(m4a))
    assert sr == 44100.0 and len(y) == len(ref) and np.array_equal(y, ref)


def test_unreadable_file_raises(tmp_path):
    junk = tmp_path / "junk.wav"
    junk.write_bytes(b"not audio at all" * 64)
    with pytest.raises(ValueError, match="can't read junk.wav"):
        decode.load(str(junk))
    with pytest.raises(ValueError, match="can't read missing.mp3"):
        decode.load(str(tmp_path / "missing.mp3"))
    bad = tmp_path / "bad.m4a"
    bad.write_bytes(b"\x00" * 512)
    with pytest.raises(ValueError, match="can't read bad.m4a"):
        decode.load(str(bad))
