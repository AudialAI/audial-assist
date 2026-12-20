"""Warp markers at a file's end, and clip ends (review runs P04, P06a): what Live did is told apart in the reply.

P04's internal markers held and its final ones didn't; P06a's unwarped length read 32 beats before it read 35.999988.
Live's rule at the exact last sample isn't known, so the fake can take or refuse it. These tests pin down what the
reply says in each case: refused (with Live's words), past the file's end (by how much), put somewhere else, or an end
Live wouldn't take. Whether the clip then settles is media._settle's job (tests/mcp/test_placement_safety.py).
"""
import pytest
from fake_live import Clip, write_wav

SR = 44100


def _clip(stack, tmp_path, seconds=4.0):
    s, c = stack.song, stack.client
    s.tempo = 120.0
    s.create_audio_track(-1)
    wav = write_wav(str(tmp_path / "x.wav"), seconds=seconds)
    c.call("audio.import", track=0, file=wav, position=0.0, warp=True)
    return {"track": 0, "arrangement": 0}, s.tracks[0].arrangement_clips[0]


def test_inside_markers_and_end_match(stack, tmp_path):
    ref, _ = _clip(stack, tmp_path)
    out = stack.client.call("clip.warp_to", clip=ref, markers=[[0, 0], [4, 2.0], [7, 3.5]], end=7.0)
    assert out["matched"] is True and "missing" not in out and out["end_set"] is True
    assert out["file_seconds"] == pytest.approx(4.0, abs=1e-6)


def test_a_marker_past_the_files_end_says_by_how_much(stack, tmp_path):
    """P04: the last marker asked for 0.24 samples past the file's last sample."""
    ref, _ = _clip(stack, tmp_path)
    past = 4.0 + 0.24 / SR
    out = stack.client.call("clip.warp_to", clip=ref, markers=[[0, 0], [4, 2.0], [8, past]], end=8.0)
    assert out["matched"] is False and out["missing"] == [[8, pytest.approx(past)]]
    why = out["why_missing"][0]
    assert "past the file's end" in why and "0.24 samples" in why and "Invalid warp marker position" in why


def test_a_marker_at_the_exact_end_live_refuses(stack, tmp_path, monkeypatch):
    monkeypatch.setattr(Clip, "marker_at_end", "refused")
    ref, _ = _clip(stack, tmp_path)
    out = stack.client.call("clip.warp_to", clip=ref, markers=[[0, 0], [8, 4.0]], end=8.0)
    why = out["why_missing"][0]
    assert out["matched"] is False and "at the file's last sample" in why and "Live refused it" in why


def test_a_marker_at_the_exact_end_live_takes(stack, tmp_path):
    ref, _ = _clip(stack, tmp_path)
    out = stack.client.call("clip.warp_to", clip=ref, markers=[[0, 0], [8, 4.0]], end=8.0)
    assert out["matched"] is True


def test_a_marker_live_puts_somewhere_else(stack, tmp_path, monkeypatch):
    """Live takes the marker but not where asked: taken out again, and the reply says where it went."""
    ref, c = _clip(stack, tmp_path)
    real = Clip.add_warp_marker

    def shifted(self, wm):
        b, t = (wm["beat_time"], wm["sample_time"]) if isinstance(wm, dict) else (wm.beat_time, wm.sample_time)
        return real(self, {"beat_time": b, "sample_time": t + 0.01})
    monkeypatch.setattr(Clip, "add_warp_marker", shifted)
    out = stack.client.call("clip.warp_to", clip=ref, markers=[[0, 0], [4, 2.0]], end=6.0)
    assert out["matched"] is False and "Live put it at 2.010000 s" in out["why_missing"][0]
    assert all(abs(m["sample"] - 2.01) > 1e-6 for m in out["warp_markers"])  # taken out again


def test_a_marker_live_ignores(stack, tmp_path, monkeypatch):
    monkeypatch.setattr(Clip, "add_marker_takes", "nothing")
    ref, _ = _clip(stack, tmp_path)
    out = stack.client.call("clip.warp_to", clip=ref, markers=[[0, 0], [4, 2.0]], end=6.0)
    assert out["matched"] is False and "Live didn't add it" in out["why_missing"][0]


def test_an_end_live_wont_take_is_reported(stack, tmp_path, monkeypatch):
    ref, c = _clip(stack, tmp_path)

    def stuck(self, name, value):
        if name in ("end_marker", "loop_end") and getattr(self, "_stuck", False):
            raise RuntimeError("Invalid end position")
        object.__setattr__(self, name, value) if name.startswith("_") else Clip.__base_setattr__(self, name, value)
    monkeypatch.setattr(Clip, "__base_setattr__", Clip.__setattr__, raising=False)
    monkeypatch.setattr(Clip, "__setattr__", stuck)
    c._stuck = True
    out = stack.client.call("clip.warp_to", clip=ref, markers=[[0, 0], [4, 2.0]], end=7.0)
    assert out["end_set"] is False and out["end_asked"] == 7.0 and out["end_marker"] != pytest.approx(7.0)
    assert "Invalid end position" in out["end_why"]
