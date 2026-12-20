"""Placing part of a file next to existing music (import_audio with like_clip / end_bar / from_seconds).

The fake does what Live 12 did in the December 20 runs (P04, P06): a clip imported straight into the arrangement comes
in looped at the length Live's auto-warp gives it, overwrites whatever lies under that footprint at once, and keeps
that length when its markers change; a warp marker past the file's last sample isn't added; and a clip can report
its old length for a while after a change. A placement must never change the music around it, and a placement that
didn't land as asked is an error, not a success with a warning."""
import math

import pytest
from fake_live import Clip, Track, write_wav

from audial_live.tools import media

TEMPO = 150.0  # the set; the source song plays at 115.15 bpm in its file, so 10 beats are 5.210595 s of it
SOURCE_SECONDS_PER_BEAT = 0.5210595


def _song(stack, tmp_path):
    """Track 0: the warped source song from beat 0 to 200. Track 1 ("Kick 12"): a clip ending at 160 and a roller at
    [172, 188), like P04's destination."""
    s = stack.song
    s.tempo = TEMPO
    s.create_audio_track(-1)
    s.create_audio_track(-1).name = "Kick 12"
    song = write_wav(str(tmp_path / "song.wav"), seconds=110.0)
    stack.client.call("audio.import", track=0, file=song, position=0.0, warp=True)
    c = s.tracks[0].arrangement_clips[0]
    c.looping, c._arrangement_end = False, None
    c._warp_markers = [(0.0, 0.0), (200.0, 200 * SOURCE_SECONDS_PER_BEAT)]
    c.end_marker = c.loop_end = 200.0
    kick = s.tracks[1]
    for name, start, seconds in (("before", 144.0, 6.4), ("roller", 172.0, 6.4)):
        wav = write_wav(str(tmp_path / f"{name}.wav"), seconds=seconds, freq=60.0)
        stack.client.call("audio.import", track=1, file=wav, position=start, warp=True)
        k = [x for x in kick.arrangement_clips if abs(x.start_time - start) < 1e-9][0]
        k.name = name
    for k in kick.arrangement_clips:  # 6.4 s at 150 bpm = 16 beats: [144, 160) and [172, 188)
        assert k.end_time - k.start_time == pytest.approx(16.0)
    return write_wav(str(tmp_path / "drums.wav"), seconds=110.0, freq=200.0)


def _state(track):
    """Everything about a track's arrangement clips that a placement must leave alone."""
    return sorted((round(c.start_time, 6), round(c.end_time, 6), c.name, c.muted, round(c.start_marker, 6),
                   round(c.end_marker, 6), c.looping, c.file_path) for c in track.arrangement_clips)


def _new_clips(track, before):
    old = {x[:3] for x in before}
    return [c for c in track.arrangement_clips if (round(c.start_time, 6), round(c.end_time, 6), c.name) not in old]


def test_placing_a_stem_between_clips_leaves_its_neighbours_alone(tool, stack, tmp_path):
    # P04: [160, 170) on the kick track, the roller at 172. Live's first insert would cover [160, 176).
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    out = tool("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
               end_beat=170)
    assert "warning" not in out
    new = _new_clips(kick, before)
    assert len(new) == 1
    c = new[0]
    assert (c.start_time, c.end_time) == (pytest.approx(160.0), pytest.approx(170.0))
    assert not c.muted and not c.looping
    # pinned at the start, the bar lines at 164 and 168 and the end: 4 beats = 2.084238 s of the source
    real = c._warp_markers
    assert [b for b, _ in real] == [0.0, 4.0, 8.0, 10.0]
    assert [t for _, t in real] == pytest.approx([0.0, 2.084238, 4.168476, 5.210595], abs=1e-6)
    assert sorted(x for x in _state(kick) if x[2] != c.name) == before  # the roller still starts at 172, at 0
    assert len(stack.song.tracks) == 2  # nothing left behind


def test_a_warp_live_refuses_fails_without_touching_the_destination(tool, stack, tmp_path, monkeypatch):
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    monkeypatch.setattr(Clip, "add_marker_takes", "nothing")
    err = tool.fails("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
                     end_beat=170)
    assert "warp marker" in err and "Nothing was placed" in err
    assert "Live didn't add it" in err  # ignored, not refused or past the end
    assert _state(kick) == before
    assert len(stack.song.tracks) == 2 and all(not s.has_clip for t in stack.song.tracks for s in t.clip_slots)


def test_a_partly_taken_warp_fails_and_names_the_missing_marker(tool, stack, tmp_path, monkeypatch):
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    real_add = Clip.add_warp_marker

    def no_end(self, wm):  # Live keeps the bar lines but not the marker at clip beat 10
        b = wm["beat_time"] if isinstance(wm, dict) else wm.beat_time
        if abs(b - 10.0) < 1e-9:
            raise RuntimeError("Invalid warp marker position")
        return real_add(self, wm)

    monkeypatch.setattr(Clip, "add_warp_marker", no_end)
    err = tool.fails("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
                     end_beat=170)
    assert "beat 10" in err and "Nothing was placed" in err
    assert "Live refused it: Invalid warp marker position" in err  # Live's own words, for this marker only
    assert err.count("Live refused it") == 1
    assert _state(kick) == before and len(stack.song.tracks) == 2


def test_a_clip_that_settles_late_is_waited_for(tool, stack, tmp_path, monkeypatch):
    # P06a: the right length arrived after the first read
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    monkeypatch.setattr(Clip, "settle_ticks", 40)
    out = tool("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
               end_beat=170)
    assert "warning" not in out
    new = _new_clips(kick, before)
    assert len(new) == 1 and (new[0].start_time, new[0].end_time) == (pytest.approx(160.0), pytest.approx(170.0))
    assert sorted(x for x in _state(kick) if x[2] != new[0].name) == before


def test_a_length_that_never_settles_fails_and_says_what_live_reports(tool, stack, tmp_path, monkeypatch):
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    monkeypatch.setattr(Clip, "settle_ticks", math.inf)
    monkeypatch.setattr(media, "SETTLE_S", 0.3)  # quicker than Live's 3 s
    err = tool.fails("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
                     end_beat=170)
    assert "beats long" in err and "Nothing was placed" in err
    assert _state(kick) == before and len(stack.song.tracks) == 2


def test_an_error_while_copying_fails_and_cleans_up(tool, stack, tmp_path, monkeypatch):
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)

    def boom(self, clip, t):
        raise RuntimeError("Live is busy")

    monkeypatch.setattr(Track, "duplicate_clip_to_arrangement", boom)
    err = tool.fails("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
                     end_beat=170)
    assert "Live is busy" in err
    assert _state(kick) == before
    assert len(stack.song.tracks) == 2 and all(not s.has_clip for t in stack.song.tracks for s in t.clip_slots)


def test_a_range_with_music_in_it_is_refused_before_anything_changes(tool, stack, tmp_path):
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    err = tool.fails("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=168,
                     end_beat=176)
    assert "roller" in err and "Nothing was placed" in err
    assert _state(kick) == before and len(stack.song.tracks) == 2


def test_a_marker_at_the_very_end_of_the_file_is_never_asked_for(tool, stack, tmp_path, monkeypatch):
    # whether Live takes a marker exactly at the last sample is unknown: the placement must not depend on it
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    monkeypatch.setattr(Clip, "marker_at_end", "refused")
    tool("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160, end_beat=170)
    new = _new_clips(kick, before)
    assert len(new) == 1 and [b for b, _ in new[0]._warp_markers] == [0.0, 4.0, 8.0, 10.0]


def test_an_unwarped_part_of_a_file_lands_on_an_existing_track_without_overwriting(tool, stack, tmp_path):
    # P06b's preparation (from_seconds, end_beat, warp=false): exactly the bars asked for, and nothing else. Live's
    # first insert of these 9 beats would cover [162, 174), over the roller's start.
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    out = tool("import_audio", files=[drums], track=1, from_seconds=0, beat=162, end_beat=171)
    assert "warning" not in out
    new = _new_clips(kick, before)
    assert len(new) == 1 and not new[0].warping
    assert (new[0].start_time, new[0].end_time) == (pytest.approx(162.0, abs=1e-3), pytest.approx(171.0, abs=1e-3))
    assert sorted(x for x in _state(kick) if x[2] != new[0].name) == before
    assert len(stack.song.tracks) == 2


def test_a_failed_placement_on_a_new_track_takes_the_new_track_away(tool, stack, tmp_path, monkeypatch):
    drums = _song(stack, tmp_path)
    monkeypatch.setattr(Clip, "add_marker_takes", "nothing")
    err = tool.fails("import_audio", files=[drums], like_clip={"track": 0, "arrangement": 0}, beat=160, end_beat=170)
    assert "Nothing was placed" in err
    assert [t.name for t in stack.song.tracks] == ["1-Audio", "Kick 12"]


def test_p06b_replacing_named_chops_keeps_the_clip_after_them(tool, stack, tmp_path):
    # The P06b sequence: a prepared WAV on a temporary track, fitted in its Session slot, the chops deleted, the
    # clip copied in at 144, the temporary track deleted. The clip at 176 must stay as it was.
    s = stack.song
    s.tempo = 127.0
    s.create_audio_track(-1).name = "Kick"
    kick = s.tracks[0]
    for i, (start, beats) in enumerate(((144.0, 12.5), (156.5, 3.5), (160.0, 12.5), (172.5, 3.5), (176.0, 8.0))):
        wav = write_wav(str(tmp_path / f"chop{i}.wav"), seconds=beats * 60.0 / 127.0, freq=80.0)
        stack.client.call("audio.import", track=0, file=wav, position=start, warp=False)
        kick.arrangement_clips[i].name = "No Name Groove" if i < 4 else "after"
    after = [(c.start_time, c.end_time, c.start_marker) for c in kick.arrangement_clips if c.name == "after"]
    drums = write_wav(str(tmp_path / "drums.wav"), seconds=40.0, freq=200.0)
    tmp = tool("create_tracks", tracks=[{"kind": "audio", "name": "TEMP"}])["created"][0]["index"]
    prep = tool("import_audio", files=[drums], track=tmp, from_seconds=0, beat=0, end_beat=36, warp=False)
    assert "warning" not in prep
    tool("import_audio", files=[prep["file"]], track=tmp, slot=0, warp=True)
    tool("warp_markers", clip={"track": tmp, "slot": 0}, action="add", beat=32, sample_time=16.27118644)
    tool("edit_clips", updates=[{"clip": {"track": tmp, "slot": 0}, "looping": False, "loop_start": 0,
                                 "start_marker": 0, "loop_end": 32, "end_marker": 32}])
    tool("delete_clips", clips=[{"track": 0, "arrangement": i} for i in range(4)])
    tool("duplicate_clip", clip={"track": tmp, "slot": 0}, to_track=0, to_beat=144)
    tool("delete_tracks", tracks=[tmp])
    placed = [c for c in kick.arrangement_clips if c.name != "after"]
    assert len(placed) == 1 and (placed[0].start_time, placed[0].end_time) == (144.0, pytest.approx(176.0))
    assert [(c.start_time, c.end_time, c.start_marker) for c in kick.arrangement_clips if c.name == "after"] == after
    assert len(s.tracks) == 1


@pytest.mark.parametrize("tempo,start,end", [(127.0, 144.0, 176.0), (127.0, 160.0, 169.0), (133.0, 32.0, 41.0)])
def test_an_unwarped_part_ending_where_the_next_clip_starts_leaves_it_alone(tool, stack, tmp_path, tempo, start, end):
    # the cut's sample count can't round up past the bars asked for: Live overwrites any overlap at all
    s = stack.song
    s.tempo = tempo
    s.create_audio_track(-1).name = "Kick"
    kick = s.tracks[0]
    wav = write_wav(str(tmp_path / "after.wav"), seconds=8.0 * 60.0 / tempo, freq=80.0)
    stack.client.call("audio.import", track=0, file=wav, position=end, warp=False)
    kick.arrangement_clips[0].name = "after"
    before = _state(kick)
    drums = write_wav(str(tmp_path / "drums.wav"), seconds=60.0, freq=200.0)
    out = tool("import_audio", files=[drums], track=0, from_seconds=0, beat=start, end_beat=end, warp=False)
    new = _new_clips(kick, before)
    assert len(new) == 1 and new[0].end_time <= end
    assert new[0].end_time == pytest.approx(end, abs=1e-3) and "unchanged" in out["checked"]
    assert sorted(x for x in _state(kick) if x[2] != new[0].name) == before


def test_a_neighbour_reaching_a_hair_into_the_bars_is_refused(tool, stack, tmp_path):
    s = stack.song
    s.tempo = 120.0
    s.create_audio_track(-1).name = "Kick"
    kick = s.tracks[0]
    wav = write_wav(str(tmp_path / "before.wav"), seconds=8.0005 * 60.0 / 120.0, freq=80.0)  # ends 0.0005 past 160
    stack.client.call("audio.import", track=0, file=wav, position=152.0, warp=False)
    kick.arrangement_clips[0].name = "before"
    before = _state(kick)
    drums = write_wav(str(tmp_path / "drums.wav"), seconds=60.0, freq=200.0)
    err = tool.fails("import_audio", files=[drums], track=0, from_seconds=0, beat=160, end_beat=168, warp=False)
    assert "'before'" in err and "Nothing was placed" in err
    assert _state(kick) == before and len(s.tracks) == 1


def _wavs(tmp_path):
    return sorted(p.name for p in tmp_path.glob("drums bar*.wav"))


def test_no_copy_appearing_is_not_called_a_change_to_the_music(tool, stack, tmp_path, monkeypatch):
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    before = _state(kick)
    monkeypatch.setattr(Track, "duplicate_clip_to_arrangement", lambda self, clip, t: None)
    err = tool.fails("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
                     end_beat=170)
    assert "didn't copy" in err and "Nothing was placed and nothing else changed" in err
    assert "Undo" not in err and "changed music" not in err
    assert _state(kick) == before and _wavs(tmp_path) == []


def test_when_live_changes_a_neighbour_its_file_is_kept_for_undo(tool, stack, tmp_path, monkeypatch):
    drums = _song(stack, tmp_path)
    kick = stack.song.tracks[1]
    real = Track.duplicate_clip_to_arrangement

    def and_trim(self, clip, t):
        out = real(self, clip, t)
        roller = [c for c in self.arrangement_clips if c.name == "roller"][0]
        roller.end_marker -= 1.0  # what an overlap would do
        return out
    monkeypatch.setattr(Track, "duplicate_clip_to_arrangement", and_trim)
    err = tool.fails("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
                     end_beat=170)
    assert "'roller'" in err and "Undo" in err
    assert sorted(c.name for c in kick.arrangement_clips) == ["before", "roller"]  # the copy was taken away
    assert len(_wavs(tmp_path)) == 1 and _wavs(tmp_path)[0] in err  # the clips Undo brings back still have audio


def test_a_clip_cleanup_couldnt_remove_keeps_its_file(tool, stack, tmp_path, monkeypatch):
    from fake_live import ClipSlot
    drums = _song(stack, tmp_path)

    def boom(self, clip, t):
        raise RuntimeError("Live is busy")

    def stuck(self):
        raise RuntimeError("can't delete")
    monkeypatch.setattr(Track, "duplicate_clip_to_arrangement", boom)
    monkeypatch.setattr(ClipSlot, "delete_clip", stuck)
    err = tool.fails("import_audio", files=[drums], track=1, like_clip={"track": 0, "arrangement": 0}, beat=160,
                     end_beat=170)
    assert "Couldn't take away" in err
    assert len(_wavs(tmp_path)) == 1  # the clip left behind still plays its audio
