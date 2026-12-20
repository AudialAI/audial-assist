"""MP3 one-shots land exactly where asked (review runs P09a/b, P02b).

Live plays an MP3 later than its gapless decode, by an amount its header doesn't tell: on this Mac's decoding cache
(Live 12.4) every song and stem of 108–412 s measured 2,257 samples, and every 0.1 s sample-pack hit 2,833, with the
same encoder, the same LAME delay (576) and an Info frame. So the tools no longer call a pad "verified" outside the
measured range, and an MP3 whose pad isn't verified goes into Live as a gapless WAV decoded beside it: a WAV has no
offset in Live, whatever Live's MP3 decoder does. Long MP3s in the measured range import as before.
"""
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from audial_live.align import livepad

SR = 44100
LIVE_LEAD = {"short": 2833, "long": 2257}  # what Live's decoder did with each kind (measured, see above)


def _mp3(tmp_path, name, seconds, hit_at=0.0):
    """An MP3 with LAME through libsndfile: the same shape as the sample-pack hits (44.1 kHz stereo, an Info frame,
    LAME delay 576; a 0.1 s file is 5 frames with 774 samples of padding). Silence, then a click at `hit_at` s."""
    n = int(round(seconds * SR))
    x = np.zeros((n, 2), np.float32)
    k = int(round(hit_at * SR))
    x[k:k + 64] = np.hanning(64)[:, None].astype(np.float32) * 0.8
    out = tmp_path / (name + ".mp3")
    sf.write(out, x, SR, format="MP3")
    return str(out)


def _onset(x):
    return int(np.argmax(np.abs(x.mean(axis=1)) > 0.05))


def test_the_header_cant_verify_a_short_mp3(tmp_path):
    """Two MP3s with the same header (encoder, delay, Info frame, rate) that Live decodes with different leads: only
    the one inside the measured range is verified. The estimate itself stays 2,257 samples (not a universal 2,833)."""
    short, long_ = _mp3(tmp_path, "hit", 0.1), _mp3(tmp_path, "song", 120.0)
    hs, hl = livepad.mp3_header(short), livepad.mp3_header(long_)
    assert (hs.version, hs.sample_rate, hs.xing, hs.lame_delay) == (hl.version, hl.sample_rate, hl.xing, hl.lame_delay)
    assert hs.seconds == pytest.approx(0.1, abs=0.03) and hl.seconds == pytest.approx(120.0, abs=0.1)
    assert livepad.pad_for(long_) == pytest.approx((2257 / SR, True))
    assert livepad.pad_for(short) == pytest.approx((2257 / SR, False))
    assert livepad.needs_gapless(short) and not livepad.needs_gapless(long_)
    wav = tmp_path / "x.wav"
    sf.write(wav, np.zeros((100, 2), np.float32), SR)
    assert not livepad.needs_gapless(str(wav))


def _live_start_beat(stack, clip, at_sample=0):
    """Song beat where Live plays sample `at_sample` of the file's gapless decode: after Live's MP3 lead (by the file's
    kind) for an MP3, none for a WAV, less the clip's start marker."""
    path = clip.file_path
    info = sf.info(path)
    lead = 0
    if path.lower().endswith(".mp3"):
        lead = LIVE_LEAD["short"] if info.frames / info.samplerate < 100 else LIVE_LEAD["long"]
    seconds = (lead + at_sample) / info.samplerate - clip.start_marker
    return clip.start_time + seconds * stack.song.tempo / 60.0


def test_a_one_shot_mp3_lands_on_the_beat(tool, stack, tmp_path):
    """P09a/b: claps placed from sample-pack MP3s played 64 ms late (13 ms after a manual 2,257 shift). Now Live gets
    the gapless decode as a WAV beside the MP3: the hit plays on the beat, the clip keeps the MP3's name, and nothing
    shifts its start (no double compensation)."""
    stack.song.tempo = 132.0
    clap = _mp3(tmp_path, "sample_drums_claps_hit105", 0.1)
    stack.song.create_audio_track(-1)
    out = tool("import_audio", files=[clap], track=0, beat=152.5)
    c = stack.song.tracks[0].arrangement_clips[0]
    assert c.file_path.endswith(".wav") and Path(c.file_path).parent == Path(clap).parent
    assert c.name == "sample_drums_claps_hit105" and c.start_marker == 0.0
    placed, _ = sf.read(c.file_path, always_2d=True, dtype="float32")
    gapless, _ = sf.read(clap, always_2d=True, dtype="float32")
    assert placed.shape == gapless.shape and np.array_equal(placed, gapless)  # the gapless decode, sample for sample
    assert _live_start_beat(stack, c) == pytest.approx(152.5, abs=1e-9)
    assert "gapless WAV" in out["note"] and "don't shift" in out["note"]
    assert out["clips"][0]["file_path"] == c.file_path


def test_create_tracks_places_one_shots_the_same_way(tool, stack, tmp_path):
    """P09a placed its kicks and claps with create_tracks."""
    stack.song.tempo = 132.0
    kick, clap = _mp3(tmp_path, "kick", 0.1), _mp3(tmp_path, "clap", 0.1)
    out = tool("create_tracks", tracks=[{"kind": "audio", "name": "Kick", "audio": [{"file": kick, "beat": 152},
                                                                                     {"file": kick, "beat": 156}]},
                                        {"kind": "audio", "name": "Clap", "audio": [{"file": clap, "beat": b}
                                                                                    for b in (152.5, 153.5)]}])
    clips = [c for t in stack.song.tracks for c in t.arrangement_clips]
    assert [round(_live_start_beat(stack, c), 9) for c in clips] == [152.0, 156.0, 152.5, 153.5]
    assert {Path(c.file_path).name for c in clips} == {"kick.wav", "clap.wav"}  # one WAV per MP3, reused
    assert "gapless WAV" in out["note"]


def test_deliberate_leading_silence_is_kept(tool, stack, tmp_path):
    """A one-shot whose hit comes 30 ms in keeps those 30 ms: only the encoder's padding is gone."""
    stack.song.tempo = 120.0
    late = _mp3(tmp_path, "late", 0.2, hit_at=0.03)
    stack.song.create_audio_track(-1)
    tool("import_audio", files=[late], track=0, beat=8)
    c = stack.song.tracks[0].arrangement_clips[0]
    data, _ = sf.read(c.file_path, always_2d=True, dtype="float32")
    src, _ = sf.read(late, always_2d=True, dtype="float32")
    assert _onset(data) == _onset(src) and abs(_onset(data) - int(0.03 * SR)) <= 40  # still 30 ms in
    assert c.start_marker == 0.0
    assert _live_start_beat(stack, c, _onset(data)) == pytest.approx(8 + _onset(src) / SR * 2, abs=1e-9)


def test_an_existing_wav_beside_it_is_never_overwritten(tool, stack, tmp_path):
    clap = _mp3(tmp_path, "clap", 0.1)
    mine = tmp_path / "clap.wav"
    sf.write(mine, np.ones((10, 2), np.float32) * 0.5, SR)
    before = mine.read_bytes()
    stack.song.create_audio_track(-1)
    tool("import_audio", files=[clap], track=0, beat=0)
    c = stack.song.tracks[0].arrangement_clips[0]
    assert mine.read_bytes() == before and Path(c.file_path).name == "clap (2).wav"
    tool("import_audio", files=[clap], track=0, beat=8)  # the same decode again: reused, not a third file
    assert sorted(p.name for p in tmp_path.glob("clap*.wav")) == ["clap (2).wav", "clap.wav"]


def test_a_long_mp3_in_the_measured_range_imports_as_before(tool, stack, tmp_path):
    song = _mp3(tmp_path, "song", 120.0)
    stack.song.create_audio_track(-1)
    out = tool("import_audio", files=[song], track=0, beat=0)
    c = stack.song.tracks[0].arrangement_clips[0]
    assert c.file_path == song and "note" not in out
    assert not list(tmp_path.glob("song*.wav"))


def test_a_wav_imports_as_it_is(tool, stack, tmp_path):
    wav = tmp_path / "hit.wav"
    sf.write(wav, np.zeros((4410, 2), np.float32), SR)
    stack.song.create_audio_track(-1)
    out = tool("import_audio", files=[str(wav)], track=0, beat=0)
    assert stack.song.tracks[0].arrangement_clips[0].file_path == str(wav) and "note" not in out


def test_a_refused_decode_into_a_new_group_leaves_no_group(tool, stack, tmp_path, monkeypatch):
    from audial_live import audio_io
    s = stack.song
    s.create_group_for_test(0, "Template", ["audio"])
    clap = _mp3(tmp_path, "clap", 0.1)

    def refuse(src):
        raise ValueError("clap.mp3 decoded to 1 samples, but its tag says 2")
    monkeypatch.setattr(audio_io, "gapless_wav", refuse)
    names = [t.name for t in s.tracks]
    err = tool.fails("import_audio", files=[clap], group="Claps", bar=1)
    assert "Nothing was placed" in err
    assert [t.name for t in s.tracks] == names


def test_a_folder_that_cant_be_written_says_so(tool, stack, tmp_path):
    import os
    stack.song.create_audio_track(-1)
    pack = tmp_path / "pack"
    pack.mkdir()
    clap = _mp3(pack, "clap", 0.1)
    os.chmod(pack, 0o555)
    try:
        err = tool.fails("import_audio", files=[clap], track=0, bar=1)
    finally:
        os.chmod(pack, 0o755)
    assert "folder you can write to" in err and "Nothing was placed" in err
    assert not stack.song.tracks[0].arrangement_clips
