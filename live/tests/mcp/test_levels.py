"""Level claims tie to measured audio (review runs P09a/b, P02b, P20, P05b).

The runs claimed "clear in the mix without clipping" from fader settings and from meters read while Live was stopped.
The rendered audio said otherwise: P09a/b added 1,614 and 4,339 full-scale stereo frames, P02b 124, and P20 went from
193 (saturation already in the original) to about 30,000. P05b's before and after each had one isolated rail sample:
not overload. So analyze_audio counts full-scale frames and their longest run, and meters read while Live is stopped
are marked as no measurement. No threshold is imposed: the numbers are reported and compared, before and after.
"""
import numpy as np
import soundfile as sf

from audial_live import audio_io

SR = 44100


def _write(tmp_path, name, x):
    p = tmp_path / name
    sf.write(p, x.astype(np.float32), SR, subtype="FLOAT")
    return str(p)


def _tone(seconds=1.0, amp=0.5):
    t = np.arange(int(seconds * SR)) / SR
    s = amp * np.sin(2 * np.pi * 220 * t)
    return np.stack([s, s], axis=1)


def test_no_full_scale_frames_in_a_clean_mix(tmp_path):
    a = audio_io.analyze(_write(tmp_path, "clean.wav", _tone()))
    assert a["full_scale_frames"] == 0 and a["longest_full_scale_run"] == 0


def test_one_isolated_rail_sample_is_not_sustained_overload(tmp_path):
    """P05b: one rail sample before and after."""
    x = _tone()
    x[1000] = [1.0, 1.0]
    a = audio_io.analyze(_write(tmp_path, "rail.wav", x))
    assert a["full_scale_frames"] == 1 and a["longest_full_scale_run"] == 1


def test_sustained_overload_is_counted_and_its_run_measured(tmp_path):
    """P20-like: a hit driven into the rails for 300 frames, on top of 193 frames of existing saturation."""
    before = _tone()
    before[5000:5193] = 1.0  # what the original already had
    after = before.copy()
    after[20000:20300] = 1.0  # the new hit, held at the rail
    b = audio_io.analyze(_write(tmp_path, "before.wav", before))
    a = audio_io.analyze(_write(tmp_path, "after.wav", after))
    assert b["full_scale_frames"] == 193 and b["longest_full_scale_run"] == 193  # existing saturation, reported
    assert a["full_scale_frames"] == 493 and a["longest_full_scale_run"] == 300  # the addition, comparable


def test_full_scale_counts_either_channel_and_negative_rails(tmp_path):
    x = _tone()
    x[100, 1] = -1.0  # right channel only, negative rail
    x[200:203, 0] = 1.0
    a = audio_io.analyze(_write(tmp_path, "lr.wav", x))
    assert a["full_scale_frames"] == 4 and a["longest_full_scale_run"] == 3


def test_meters_read_while_live_is_stopped_are_not_levels(tool, stack):
    s = stack.song
    s.create_audio_track(-1)
    s.tracks[0].output_meter_left = s.tracks[0].output_meter_right = 0.0
    assert s.is_playing is False
    out = tool("get_set", include=["meters"])
    assert "stopped" in out["meters_note"] and "not" in out["meters_note"]
    t = tool("get_track", track=0, include=["meters"])
    assert t["meters_note"] == out["meters_note"]
    s.start_playing()
    assert "meters_note" not in tool("get_set", include=["meters"])
    assert "meters_note" not in tool("get_set")  # not asked for meters: nothing said


def test_a_stopped_read_doesnt_hide_a_measured_peak(tool, stack):
    """Reading while stopped says nothing about a level: the note is there even when the meter shows a value
    (Live holds the last one)."""
    s = stack.song
    s.create_audio_track(-1)
    s.tracks[0].output_meter_left = 0.93
    assert "meters_note" in tool("get_track", track=0, include=["meters"])
