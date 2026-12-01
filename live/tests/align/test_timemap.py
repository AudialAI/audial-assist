import numpy as np
import pytest

from audial_live.align.timemap import ClipTime


def unwarped(**kw):
    info = dict(start_time=8.0, end_time=16.0, start_marker=1.5, end_marker=5.5, loop_start=1.5, loop_end=5.5,
                looping=False, warping=False, marker_units="seconds", sample_rate=44100)
    info.update(kw)
    return info


def test_unwarped_clip():
    c = ClipTime.from_info(unwarped(), 120.0, 0.0)
    assert c.to_analysis(8) == pytest.approx(1.5)
    assert c.to_analysis(10) == pytest.approx(2.5)
    assert c.to_beat(2.5) == pytest.approx(10)


def warped(**kw):
    # warp marker "sample" is read as seconds into the file (Live's WarpMarker.sample_time)
    info = dict(start_time=16.0, end_time=24.0, start_marker=0.0, end_marker=8.0, loop_start=0.0, loop_end=8.0,
                looping=False, warping=True, marker_units="beats", sample_rate=44100,
                warp_markers=[{"beat": 0, "sample": 0.0}, {"beat": 4, "sample": 2.2}, {"beat": 8, "sample": 4.0}])
    info.update(kw)
    return info


def test_warped_clip_follows_markers():
    c = ClipTime.from_info(warped(), 120.0, 0.0)
    assert c.to_analysis(18) == pytest.approx(1.1)
    assert c.to_analysis(22) == pytest.approx(3.1)
    for b in (16, 17.3, 20, 23.9):
        assert c.to_beat(c.to_analysis(b)) == pytest.approx(b, abs=1e-9)


def test_warped_extrapolates_with_nearest_slope():
    c = ClipTime.from_info(warped(start_marker=-2.0, end_time=28.0), 120.0, 0.0)
    assert c.to_analysis(16) == pytest.approx(-2 * 2.2 / 4)
    assert c.to_analysis(28) == pytest.approx(4.0 + 2 * 1.8 / 4)


def test_vectorised():
    c = ClipTime.from_info(warped(), 120.0, 0.0)
    out = c.to_analysis(np.array([18.0, 22.0, 30.0]))
    assert out[:2] == pytest.approx([1.1, 3.1]) and np.isnan(out[2])
    assert c.to_beat(np.array([1.1, 3.1])) == pytest.approx([18, 22])


def test_mp3_pad_direction():
    pad = 2257 / 44100
    c = ClipTime.from_info(unwarped(), 120.0, pad)
    assert c.to_analysis(10) == pytest.approx(2.5 - pad)
    assert c.to_beat(2.5 - pad) == pytest.approx(10)


def test_outside_clip_is_none():
    c = ClipTime.from_info(unwarped(), 120.0, 0.0)
    assert c.to_analysis(7.9) is None and c.to_analysis(16.1) is None


def test_looping_clip_flag():
    one = unwarped(looping=True, end_time=16.0)  # 8 beats, loop 4 s = 8 beats at 120
    assert not ClipTime.from_info(one, 120.0, 0.0).repeats
    assert ClipTime.from_info(unwarped(looping=True, end_time=24.0), 120.0, 0.0).repeats
    assert ClipTime.from_info(warped(looping=True, end_time=40.0), 120.0, 0.0).repeats
    assert not ClipTime.from_info(warped(looping=True), 120.0, 0.0).repeats


def test_loop_wraps_from_the_start_marker():
    """Playback runs from the start marker to the loop end, then wraps: a looping clip whose start marker sits inside
    the loop repeats once the arrangement is longer than loop_end − start_marker (the MIDI clip's rule), even when it
    is shorter than the loop."""
    # warped: loop 0–8 clip beats, playing from beat 4: wraps after 4 beats in the arrangement
    w = dict(looping=True, start_marker=4.0, loop_start=0.0, loop_end=8.0)
    assert ClipTime.from_info(warped(end_time=22.0, **w), 120.0, 0.0).repeats  # 6 beats > 8 − 4
    assert not ClipTime.from_info(warped(end_time=20.0, **w), 120.0, 0.0).repeats  # exactly 4: no wrap
    # un-warped (seconds): loop 1.5–5.5 s, playing from 3.5 s: 2 s = 4 beats at 120 before it wraps
    u = dict(looping=True, start_marker=3.5, loop_start=1.5, loop_end=5.5)
    assert ClipTime.from_info(unwarped(end_time=14.0, **u), 120.0, 0.0).repeats  # 6 beats > 4
    assert not ClipTime.from_info(unwarped(end_time=12.0, **u), 120.0, 0.0).repeats
    # a start marker before the loop start plays into the loop first: longer before it wraps
    assert not ClipTime.from_info(unwarped(end_time=16.0, looping=True, start_marker=0.0, loop_start=1.5, loop_end=5.5),
                                  120.0, 0.0).repeats  # 8 beats (= 4 s) ≤ 5.5 s
