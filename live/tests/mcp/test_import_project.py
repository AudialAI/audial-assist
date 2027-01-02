"""import_audio with `project`: a Live project's audio tracks (clips, warping), tempo and locators brought into the
open set as new tracks, in one History action. Every project here is synthetic, built in the test."""
import gzip
import json
import time
from pathlib import Path
from xml.sax.saxutils import quoteattr

import numpy as np
import pytest
import soundfile as sf
from fake_live import CuePoint, Song, Track, write_wav

from audial_live import server as srv
from audial_live import undo_store
from audial_live.client import LiveClient
from audial_live.tools import project as project_mod
from audial_live.tools._common import then

SR = 8000
SAVE_NOTE = "Save the set with File › Collect All and Save to keep these files with it."
# Two audio tracks: a beat warped from its file's start, and a vocal whose first marker sits at clip beat 2 (as Live
# writes a clip whose downbeat isn't the file's start), transposed.
BEAT = {"kind": "AudioTrack", "name": "Beat", "clips": [{
    "file": "Samples/Imported/beat.wav", "start": 8.0, "end": 24.0, "name": "beat", "warped": True, "mode": 4,
    "markers": [(0.0, 0.0), (8.0, 4.0), (16.0, 8.2)], "loop": (0.0, 16.0), "pitch": (0, 0.0)}]}
VOCAL = {"kind": "AudioTrack", "name": "Vocal", "clips": [{
    "file": "Samples/Imported/vocal.flac", "start": 0.0, "end": 16.0, "name": "vocal", "warped": True, "mode": 6,
    "markers": [(2.0, 0.0), (10.0, 4.1), (18.0, 8.0)], "loop": (2.0, 18.0), "pitch": (-2, 10.0)}]}
LOCATORS = (("Intro", 0.0), ("Drop", 16.0))


def _attr(v):
    return quoteattr(str(v))


def _clip_xml(c, i):
    ls, le = c["loop"]
    markers = "".join("<WarpMarker Id=%s SecTime=%s BeatTime=%s/>" % (_attr(k), _attr(s), _attr(b))
                      for k, (b, s) in enumerate(c["markers"]))
    return (
        "<AudioClip Id=%s Time=%s><CurrentStart Value=%s/><CurrentEnd Value=%s/>" % (
            _attr(i), _attr(c["start"]), _attr(c["start"]), _attr(c["end"]))
        + "<Loop><LoopStart Value=%s/><LoopEnd Value=%s/><StartRelative Value=\"0\"/><LoopOn Value=%s/>" % (
            _attr(ls), _attr(le), _attr("true" if c.get("looping") else "false"))
        + "<OutMarker Value=%s/><HiddenLoopStart Value=%s/><HiddenLoopEnd Value=%s/></Loop>" % (
            _attr(le), _attr(ls), _attr(le))
        + "<Name Value=%s/><Disabled Value=\"false\"/><IsWarped Value=%s/>" % (
            _attr(c["name"]), _attr("true" if c["warped"] else "false"))
        + "<SampleRef><FileRef><RelativePathType Value=\"3\"/><RelativePath Value=%s/><Path Value=%s/>" % (
            _attr(c["file"]), _attr(c.get("path", "/nowhere/" + Path(c["file"]).name)))
        + "</FileRef></SampleRef><WarpMode Value=%s/><PitchCoarse Value=%s/><PitchFine Value=%s/>" % (
            _attr(c["mode"]), _attr(c["pitch"][0]), _attr(c["pitch"][1]))
        + "<WarpMarkers>%s</WarpMarkers></AudioClip>" % markers)


def _track_xml(t, i):
    name = "<Name><EffectiveName Value=%s/><UserName Value=%s/></Name>" % (_attr(t["name"]), _attr(t["name"]))
    if t["kind"] != "AudioTrack":
        return "<%s Id=%s>%s</%s>" % (t["kind"], _attr(i), name, t["kind"])
    clips = "".join(_clip_xml(c, k) for k, c in enumerate(t["clips"]))
    return ("<AudioTrack Id=%s>%s<DeviceChain><MainSequencer><Sample><ArrangerAutomation><Events>%s"
            "</Events></ArrangerAutomation></Sample></MainSequencer></DeviceChain></AudioTrack>" % (_attr(i), name, clips))


def _project(folder: Path, tracks=(BEAT, VOCAL), tempo=124.0, locators=LOCATORS, live=11, samples=True,
             tempo_automation=()) -> Path:
    """A gzipped Live 11 (MasterTrack) or Live 12 (MainTrack) set in `folder`, with its samples beside it.
    tempo_automation: (time, BPM) points of the tempo's automation, in the order written."""
    main = "MainTrack" if live == 12 else "MasterTrack"
    minor = "12.0_12049" if live == 12 else "11.0_433"
    cues = "".join("<Locator Id=%s><Time Value=%s/><Name Value=%s/></Locator>" % (_attr(i), _attr(t), _attr(n))
                   for i, (n, t) in enumerate(locators))
    envelope = ""
    if tempo_automation:
        envelope = ("<AutomationEnvelopes><Envelopes><AutomationEnvelope Id=\"0\"><EnvelopeTarget><PointeeId "
                    "Value=\"8\"/></EnvelopeTarget><Automation><Events>%s</Events></Automation></AutomationEnvelope>"
                    "</Envelopes></AutomationEnvelopes>" % "".join(
                        "<FloatEvent Id=%s Time=%s Value=%s/>" % (_attr(i), _attr(t), _attr(v))
                        for i, (t, v) in enumerate(tempo_automation)))
    xml = ('<?xml version="1.0" encoding="UTF-8"?><Ableton MajorVersion="5" MinorVersion=%s Creator=%s><LiveSet>'
           "<Tracks>%s</Tracks><%s>%s<DeviceChain><Mixer><Tempo><Manual Value=%s/><AutomationTarget Id=\"8\"/>"
           "</Tempo></Mixer></DeviceChain></%s><Locators><Locators>%s</Locators></Locators></LiveSet></Ableton>" % (
               _attr(minor), _attr("Ableton Live %d" % live), "".join(_track_xml(t, i) for i, t in enumerate(tracks)),
               main, envelope, _attr(tempo), main, cues))
    folder.mkdir(parents=True, exist_ok=True)
    als = folder / "Mix.als"
    als.write_bytes(gzip.compress(xml.encode("utf-8")))
    if samples:
        _wav(folder / "Samples/Imported/beat.wav", 10.0)
        _flac(folder / "Samples/Imported/vocal.flac", 9.0)
    return als


def _wav(path: Path, seconds, freq=220.0):
    return write_wav(str(path), seconds=seconds, sr=SR, channels=1, freq=freq)


def _flac(path: Path, seconds):
    path.parent.mkdir(parents=True, exist_ok=True)
    t = np.arange(int(seconds * SR)) / SR
    sf.write(str(path), 0.3 * np.sin(2 * np.pi * 330.0 * t), SR, format="FLAC")
    return path


def _saved(stack, tmp_path) -> Path:
    """The open set has been saved: its folder is where its samples go."""
    folder = tmp_path / "Song Project"
    folder.mkdir()
    stack.song.file_path = str(folder / "Song.als")
    return folder / "Samples" / "Imported"


def _clips(stack, name):
    (t,) = [t for t in stack.song.tracks if t.name == name]
    return list(t.arrangement_clips)


def _relative(markers, start):
    """Warp markers as (beats from the clip's start marker, seconds in the file): what plays when."""
    return [(round(b - start, 6), round(s, 6)) for b, s in markers]


def _live_markers(c):
    return [(m.beat_time, m.sample_time) for m in c.warp_markers][:-1]  # less Live's shadow marker


def _records() -> list[dict]:
    d = undo_store.history_dir() / "actions"
    return [json.loads(p.read_text()) for p in sorted(d.glob("*.json"))] if d.exists() else []


def _cues(stack):
    return [(c.name, c.time) for c in stack.song.cue_points]


def test_a_mashup_project_lands_as_two_warped_tracks_with_its_tempo_and_locators(tool, stack, tmp_path):
    stack.song.create_midi_track(-1).name = "Keys"
    imported = _saved(stack, tmp_path)
    als = _project(tmp_path / "results" / "Mix Project")
    stack.song.defer_jumps = True  # like Live: the playhead moves on Live's next tick
    stack.song.current_song_time = 3.0
    time.sleep(0.05)
    out = tool("import_audio", project=str(als))
    assert out == {"tracks": [{"name": "Beat", "clips": 1}, {"name": "Vocal", "clips": 1}],
                   "tempo": {"before": 120.0, "after": 124.0}, "locators": 2, "skipped": []}
    assert [t.name for t in stack.song.tracks] == ["Keys", "Beat", "Vocal"]
    assert stack.song.tempo == 124.0
    for track, want, path in (("Beat", BEAT["clips"][0], imported / "beat.wav"),
                              ("Vocal", VOCAL["clips"][0], imported / "vocal.flac")):
        (c,) = _clips(stack, track)
        assert (c.name, c.start_time, c.end_time) == (want["name"], want["start"], want["end"])
        assert (c.warping, c.warp_mode, c.looping, c.file_path) == (True, want["mode"], False, str(path))
        assert (c.pitch_coarse, c.pitch_fine) == want["pitch"]
        assert _relative(_live_markers(c), c.start_marker) == _relative(want["markers"], want["loop"][0])
        (t,) = [t for t in stack.song.tracks if t.name == track]
        assert not any(s.has_clip for s in t.clip_slots)  # the clip was made in a slot first: it's gone again
    assert _cues(stack) == [("Intro", 0.0), ("Drop", 16.0)]
    until = time.monotonic() + 2
    while stack.song.current_song_time != 3.0 and time.monotonic() < until:
        time.sleep(0.01)
    assert stack.song.current_song_time == 3.0  # the playhead went back


def test_bar_moves_every_clip_and_locator(tool, stack, tmp_path):
    _saved(stack, tmp_path)
    als = _project(tmp_path / "Mix Project")
    out = tool("import_audio", project=str(als), bar=5)  # 4/4: 16 beats on
    assert out["locators"] == 2
    assert [(c.start_time, c.end_time) for c in _clips(stack, "Beat")] == [(24.0, 40.0)]
    assert [(c.start_time, c.end_time) for c in _clips(stack, "Vocal")] == [(16.0, 32.0)]
    assert _cues(stack) == [("Intro", 16.0), ("Drop", 32.0)]
    for track, want in (("Beat", BEAT["clips"][0]), ("Vocal", VOCAL["clips"][0])):  # what plays when: unmoved
        (c,) = _clips(stack, track)
        assert _relative(_live_markers(c), c.start_marker) == _relative(want["markers"], want["loop"][0])


def test_a_missing_sample_refuses_and_changes_nothing(tool, stack, tmp_path):
    stack.song.create_midi_track(-1).name = "Keys"
    imported = _saved(stack, tmp_path)
    als = _project(tmp_path / "Mix Project")
    (als.parent / "Samples/Imported/vocal.flac").unlink()
    msg = tool.fails("import_audio", project=str(als))
    assert "vocal.flac" in msg and "Nothing was changed" in msg, msg
    assert [t.name for t in stack.song.tracks] == ["Keys"]
    assert (stack.song.tempo, _cues(stack)) == (120.0, [])
    assert not imported.exists()
    assert _records() == []


def test_what_isnt_a_live_project_or_has_no_audio_tracks_is_refused(tool, stack, tmp_path):
    _saved(stack, tmp_path)
    fake = tmp_path / "notes.als"
    fake.write_text("not a set")
    assert "isn't a Live project" in tool.fails("import_audio", project=str(fake))
    keys = {"kind": "MidiTrack", "name": "Keys"}
    als = _project(tmp_path / "Midi Project", tracks=(keys,))
    msg = tool.fails("import_audio", project=str(als))
    assert "no audio tracks" in msg and "Keys" in msg, msg
    assert "leave out files" in tool.fails("import_audio", project=str(als), files=[str(fake)])
    assert stack.song.tracks == [] and stack.song.tempo == 120.0


def test_midi_and_group_tracks_are_skipped_and_named(tool, stack, tmp_path):
    _saved(stack, tmp_path)
    tracks = (BEAT, {"kind": "MidiTrack", "name": "Keys"}, {"kind": "GroupTrack", "name": "Drums"}, VOCAL,
              {"kind": "ReturnTrack", "name": "A-Reverb"})
    out = tool("import_audio", project=str(_project(tmp_path / "Mix Project", tracks=tracks)))
    assert out["skipped"] == ["Keys", "Drums", "A-Reverb"]
    assert [t["name"] for t in out["tracks"]] == ["Beat", "Vocal"]
    assert [t.name for t in stack.song.tracks] == ["Beat", "Vocal"]


def test_a_failure_part_way_leaves_no_new_tracks(tool, stack, tmp_path, monkeypatch):
    stack.song.create_midi_track(-1).name = "Keys"
    imported = _saved(stack, tmp_path)
    als = _project(tmp_path / "Mix Project")
    real = Track.duplicate_clip_to_arrangement
    calls = []

    def second_fails(self, clip, t):
        calls.append(t)
        if len(calls) == 2:
            raise RuntimeError("Live ran out of memory")
        return real(self, clip, t)
    monkeypatch.setattr(Track, "duplicate_clip_to_arrangement", second_fails)
    msg = tool.fails("import_audio", project=str(als))
    assert "Live ran out of memory" in msg and "took away what it had brought in" in msg, msg
    assert len(calls) == 2  # the beat landed, then the vocal failed
    assert [t.name for t in stack.song.tracks] == ["Keys"]
    assert (stack.song.tempo, _cues(stack)) == (120.0, [])
    assert not imported.parent.exists()  # the copies went too, and the folders made for them


def test_a_locator_that_fails_takes_the_ones_before_it_away_again(tool, stack, tmp_path, monkeypatch):
    imported = _saved(stack, tmp_path)
    real = Song.set_or_delete_cue
    calls = []

    def second_fails(self):
        calls.append(self._time)
        if len(calls) == 2:
            raise RuntimeError("Live couldn't add the locator")
        return real(self)
    monkeypatch.setattr(Song, "set_or_delete_cue", second_fails)
    msg = tool.fails("import_audio", project=str(_project(tmp_path / "Mix Project")))
    # Live's own text has no full stop: the sentence after it gets one.
    assert "Live couldn't add the locator. Assist took away what it had brought in" in msg, msg
    assert calls == [0.0, 16.0, 0.0]  # Intro went in, Drop failed, Intro was taken away (cue.delete)
    assert (stack.song.tracks, stack.song.tempo, _cues(stack)) == ([], 120.0, [])
    assert not imported.parent.exists()


def test_a_sentence_after_lives_own_text_starts_after_a_full_stop():
    assert then("Live said no", "Nothing was changed.") == "Live said no. Nothing was changed."
    assert then("Live said no. ", "Nothing was changed.") == "Live said no. Nothing was changed."
    assert then("Is Live open?", "Try again.") == "Is Live open? Try again."


def test_a_control_surface_without_locators_asks_for_a_restart_and_changes_nothing(tool, stack, tmp_path, monkeypatch):
    imported = _saved(stack, tmp_path)
    monkeypatch.delitem(stack.core.dispatch.ops, "cue.add")  # a Live still running the control surface from before
    ops = []
    monkeypatch.setattr(stack.core.dispatch, "before_write", lambda cid, op, real=stack.core.dispatch.before_write: (
        ops.append(op), real(cid, op)))
    msg = tool.fails("import_audio", project=str(_project(tmp_path / "Mix Project")))
    assert "Restart Live so Audial's control surface is up to date, then try again. Nothing was changed." in msg, msg
    assert ops == []  # refused before its first change in Live
    assert (stack.song.tracks, stack.song.tempo, imported.parent.exists(), _records()) == ([], 120.0, False, [])
    # A project with no locators to add needs nothing new from it.
    out = tool("import_audio", project=str(_project(tmp_path / "Plain Project", locators=())))
    assert [t.name for t in stack.song.tracks] == ["Beat", "Vocal"] and out["locators"] == 0


def test_the_playhead_goes_back_to_where_it_was_before_the_import(tool, stack, tmp_path, monkeypatch, app):
    _saved(stack, tmp_path)
    stack.song.current_song_time = 3.0
    real, sent = stack.core.dispatch.ops["cue.add"], []
    monkeypatch.setitem(stack.core.dispatch.ops, "cue.add", lambda ctx, a: (sent.append(a.get("back_to")),
                                                                          real(ctx, a))[1])
    tool("import_audio", project=str(_project(tmp_path / "Mix Project")))
    assert sent == [3.0, 3.0]  # not wherever Live has the playhead between locators
    # The control surface puts it at back_to, else where it was.
    app.call("cue.add", time=40.0, name="Bridge", back_to=5.0)
    assert stack.song.current_song_time == 5.0
    app.call("cue.add", time=48.0, name="Outro")
    assert stack.song.current_song_time == 5.0 and ("Outro", 48.0) in _cues(stack)
    with pytest.raises(project_mod.LiveError, match="back_to must be a number of beats"):
        app.call("cue.delete", time=48.0, back_to=-1)
    assert ("Outro", 48.0) in _cues(stack)


def test_existing_locators_with_the_same_name_are_not_doubled(tool, stack, tmp_path):
    _saved(stack, tmp_path)
    stack.song.cue_points.append(CuePoint("Drop", 40.0))
    stack.song.cue_points.append(CuePoint("Verse", 64.0))
    out = tool("import_audio", project=str(_project(tmp_path / "Mix Project")))
    assert out["locators"] == 1
    assert sorted(_cues(stack), key=lambda c: c[1]) == [("Intro", 0.0), ("Drop", 40.0), ("Verse", 64.0)]
    # Live keeps one locator per beat, and its toggle would remove the one there: a taken beat is left alone.
    stack.song.cue_points[:] = [CuePoint("Verse", 16.0)]
    out = tool("import_audio", project=str(_project(tmp_path / "Mix 2 Project")))
    assert out["locators"] == 1
    assert sorted(_cues(stack), key=lambda c: c[1]) == [("Intro", 0.0), ("Verse", 16.0)]
    assert "'Drop'" in out["note"] and "'Verse'" in out["note"], out["note"]


def test_live_11_and_live_12_projects_both_read(tool, stack, tmp_path):
    p11 = project_mod.read_project(_project(tmp_path / "Eleven Project", tempo=96.0, live=11))
    p12 = project_mod.read_project(_project(tmp_path / "Twelve Project", tempo=96.0, live=12))
    for p in (p11, p12):
        assert p.tempo == 96.0
        assert [(t.name, len(t.clips)) for t in p.tracks] == [("Beat", 1), ("Vocal", 1)]
        assert p.locators == [("Intro", 0.0), ("Drop", 16.0)]
        assert [round(m[0] - p.tracks[1].clips[0].start_marker, 6) for m in p.tracks[1].clips[0].markers] == [
            0.0, 8.0, 16.0]
    _saved(stack, tmp_path)
    out = tool("import_audio", project=str(tmp_path / "Twelve Project" / "Mix.als"), set_tempo=False)
    assert out["tempo"] == {"before": 120.0, "after": 120.0} and stack.song.tempo == 120.0
    assert [t.name for t in stack.song.tracks] == ["Beat", "Vocal"]


def test_an_unwarped_clip_keeps_its_speed_and_a_looping_one_says_how_long_to_draw_it(tool, stack, tmp_path):
    _saved(stack, tmp_path)
    pad = {"kind": "AudioTrack", "name": "Pad", "clips": [  # markers in seconds: 1 s to 7 s of the file
        {"file": "Samples/Imported/beat.wav", "start": 4.0, "end": 16.0, "name": "pad", "warped": False, "mode": 0,
         "markers": [(0.0, 0.0), (0.03125, 0.015625)], "loop": (1.0, 7.0), "pitch": (0, 0.0)}]}
    loop = {"kind": "AudioTrack", "name": "Loop", "clips": [  # a 4-beat loop drawn out to 8 bars
        dict(BEAT["clips"][0], name="loop", looping=True, loop=(0.0, 4.0), start=0.0, end=32.0)]}
    out = tool("import_audio", project=str(_project(tmp_path / "Mix Project", tracks=(pad, loop), tempo=120.0)))
    (c,) = _clips(stack, "Pad")
    assert (c.warping, c.start_marker, c.end_marker, c.start_time) == (False, 1.0, 7.0, 4.0)
    assert c.end_time == pytest.approx(16.0)  # 6 s at 120 BPM
    (c,) = _clips(stack, "Loop")
    assert (c.looping, c.loop_start, c.loop_end, c.start_time, c.end_time) == (True, 0.0, 4.0, 0.0, 4.0)
    assert out["note"] == ("'loop' loops, and Live places one pass of its loop: drag its end out to bar 9 to play it "
                           "as long as in the project.")


def test_while_live_plays_it_refuses_before_changing_anything(tool, stack, tmp_path):
    imported = _saved(stack, tmp_path)
    stack.song.is_playing = True
    msg = tool.fails("import_audio", project=str(_project(tmp_path / "Mix Project")))
    assert "Live is playing: stop it, then try again" in msg and "Nothing was changed" in msg, msg
    assert stack.song.tracks == [] and stack.song.tempo == 120.0 and not imported.exists()


def test_warp_markers_start_at_the_files_start_and_every_clip_beat_moves_alike():
    def clip(markers):
        return project_mod.Clip(Path("/x.wav"), 0, 16, "x", True, 4, False, False, 2.0, 18.0, 2.0, 18.0, markers, 0, 0)
    assert project_mod.zeroed(clip([(2.0, 0.0), (10.0, 4.0)])) == ([[0.0, 0.0], [8.0, 4.0]], 2.0)
    # A first marker 1 s into the file: the stretch before it plays at the first stretch's tempo (2 beats a second).
    assert project_mod.zeroed(clip([(4.0, 1.0), (12.0, 5.0)])) == ([[0.0, 0.0], [2.0, 1.0], [10.0, 5.0]], 2.0)
    # A stretch from before the file's start to after it: second 0 is where that stretch has it.
    assert project_mod.zeroed(clip([(0.0, -1.0), (8.0, 3.0)])) == ([[0.0, 0.0], [6.0, 3.0]], 2.0)
    # Nothing says where the file's start goes: a lone marker later in the file, or a first stretch with no time.
    for markers in ([(4.0, 1.0)], [(4.0, 1.0), (6.0, 1.0), (14.0, 5.0)]):
        with pytest.raises(project_mod.LiveError, match="can't place 'x' exactly"):
            project_mod.zeroed(clip(markers))


def test_a_clip_whose_start_cant_be_placed_exactly_is_refused_before_anything_changes(tool, stack, tmp_path):
    imported = _saved(stack, tmp_path)
    lone = {"kind": "AudioTrack", "name": "Lone", "clips": [dict(BEAT["clips"][0], name="lone", markers=[(4.0, 1.0)])]}
    msg = tool.fails("import_audio", project=str(_project(tmp_path / "Mix Project", tracks=(BEAT, lone))))
    assert "Assist can't place 'lone' exactly" in msg and "Nothing was changed." in msg, msg
    assert (stack.song.tracks, stack.song.tempo, _cues(stack), imported.parent.exists()) == ([], 120.0, [], False)


@pytest.mark.parametrize("where, value", [("BeatTime", "x"), ("SecTime", "nan"), ("WarpMode", "inf"),
                                          ("Manual", "fast"), ("Manual", "5000"), ("Time", "-inf")])
def test_numbers_that_arent_numbers_are_refused(tool, stack, tmp_path, where, value):
    _saved(stack, tmp_path)
    als = _project(tmp_path / "Mix Project")
    xml = gzip.decompress(als.read_bytes()).decode("utf-8")
    tag = {"BeatTime": 'BeatTime="8.0"', "SecTime": 'SecTime="4.0"', "WarpMode": '<WarpMode Value="4"',
           "Manual": '<Manual Value="124.0"', "Time": '<Time Value="16.0"'}[where]
    assert tag in xml
    als.write_bytes(gzip.compress(xml.replace(tag, tag.replace(tag.split('"')[1], value), 1).encode("utf-8")))
    msg = tool.fails("import_audio", project=str(als))
    assert "Mix.als isn't a Live project (.als) Assist can read. Nothing was changed." in msg, msg
    assert (stack.song.tracks, stack.song.tempo, _cues(stack)) == ([], 120.0, [])


def test_the_first_tempo_is_the_tempo_automations_first_point(tool, stack, tmp_path):
    for live in (11, 12):  # the points written out of order; the knob says otherwise
        als = _project(tmp_path / f"Live {live} Project", tempo=120.0, live=live,
                       tempo_automation=((16.0, 140.0), (-63072000.0, 128.0)))
        assert project_mod.read_project(als).tempo == 128.0
    _saved(stack, tmp_path)
    out = tool("import_audio", project=str(als))
    assert out["tempo"] == {"before": 120.0, "after": 128.0} and stack.song.tempo == 128.0


def test_samples_are_copied_into_samples_imported_and_the_clips_point_at_them(tool, stack, tmp_path):
    imported = _saved(stack, tmp_path)
    imported.parent.mkdir()  # the set has a Samples folder already, with no Imported in it
    als = _project(tmp_path / "Mix Project")
    tool("import_audio", project=str(als))
    assert sorted(p.name for p in imported.iterdir()) == ["beat.wav", "vocal.flac"]
    (rec,) = _records()  # only the copies are new: the folder made for them isn't Undo's to take away
    assert [(f["path"], f["before"]) for f in rec["files"]] == [
        (str(imported / "beat.wav"), {"exists": False}), (str(imported / "vocal.flac"), {"exists": False})]
    for name in ("beat.wav", "vocal.flac"):
        assert (imported / name).read_bytes() == (als.parent / "Samples/Imported" / name).read_bytes()
    assert [c.file_path for c in _clips(stack, "Beat") + _clips(stack, "Vocal")] == [
        str(imported / "beat.wav"), str(imported / "vocal.flac")]


def test_an_unsaved_set_references_the_files_in_place_with_a_note(tool, stack, tmp_path, monkeypatch):
    monkeypatch.delenv("AUDIAL_WORK_DIR", raising=False)  # run without the app: no work folder either
    assert stack.song.file_path == ""  # never saved
    als = _project(tmp_path / "Mix Project")
    out = tool("import_audio", project=str(als))
    assert out["note"] == SAVE_NOTE
    assert [c.file_path for c in _clips(stack, "Beat") + _clips(stack, "Vocal")] == [
        str(als.parent / "Samples/Imported/beat.wav"), str(als.parent / "Samples/Imported/vocal.flac")]


def test_an_unsaved_set_gets_copies_in_its_work_folder_with_a_note(tool, stack, tmp_path, monkeypatch):
    """The app names the set's work folder (AUDIAL_WORK_DIR): an unsaved set's samples are copied into Imported there,
    recorded like a saved set's, so undoing the run that made the project (its folder goes into History) leaves the
    new tracks playing."""
    work = tmp_path / "Sessions" / "Untitled"
    work.mkdir(parents=True)
    monkeypatch.setenv("AUDIAL_WORK_DIR", str(work))
    assert stack.song.file_path == ""
    als = _project(tmp_path / "Audial" / "run-1" / "Mix Project")
    out = tool("import_audio", project=str(als))
    assert out["note"] == SAVE_NOTE
    imported = work / "Imported"
    assert [c.file_path for c in _clips(stack, "Beat") + _clips(stack, "Vocal")] == [
        str(imported / "beat.wav"), str(imported / "vocal.flac")]
    (rec,) = _records()
    assert [(f["path"], f["before"]) for f in rec["files"]] == [
        (str(imported / "beat.wav"), {"exists": False}), (str(imported / "vocal.flac"), {"exists": False})]
    for name in ("beat.wav", "vocal.flac"):
        assert (imported / name).read_bytes() == (als.parent / "Samples/Imported" / name).read_bytes()


def test_a_name_collision_gets_a_numbered_suffix(tool, stack, tmp_path):
    imported = _saved(stack, tmp_path)
    theirs = _wav(imported / "beat.wav", 1.0, freq=440.0)
    before = Path(theirs).read_bytes()
    als = _project(tmp_path / "Mix Project")
    tool("import_audio", project=str(als))
    assert Path(theirs).read_bytes() == before  # never written over
    assert [c.file_path for c in _clips(stack, "Beat")] == [str(imported / "beat (2).wav")]
    assert (imported / "beat (2).wav").read_bytes() == (als.parent / "Samples/Imported/beat.wav").read_bytes()
    (rec,) = _records()  # the folder was there: only the copies are new
    assert [f["path"] for f in rec["files"]] == [str(imported / "beat (2).wav"), str(imported / "vocal.flac")]


@pytest.fixture
def app_tools(tool, monkeypatch, tmp_path):
    """The tools as the app's tool server runs them (as in test_undo_live.py)."""
    monkeypatch.setenv("AUDIAL_APP_SOCKET", str(tmp_path / "hub.sock"))
    live = srv._live
    live.client.close()
    live.client.client_name = "audial-live/app"
    return tool


@pytest.fixture
def app(stack):
    """The Audial Assist app's own connection: it groups turns and undoes."""
    c = LiveClient(stack.session, timeout_s=10, client="audial-app")
    c.connect()
    yield c
    c.close()


def test_import_audio_project_is_one_undo_action(app_tools, stack, tmp_path, app):
    stack.song.create_midi_track(-1).name = "Keys"
    imported = _saved(stack, tmp_path)
    app.call("turn.config", auto=True)
    app_tools("import_audio", project=str(_project(tmp_path / "Mix Project")))
    app.call("turn.end")
    assert [x for x in stack.song.undo_log if x in ("begin", "end")] == ["begin", "end"]  # one step in Live's undo
    (rec,) = _records()
    assert (rec["status"], rec["tool"], rec["title"], rec["irreversible"]) == (
        "done", "import_audio", "Bring Mix into the set", [])
    # The copies are new (History's Undo takes them away); the Samples folder made for them isn't recorded.
    assert [(f["path"], f["before"]) for f in rec["files"]] == [
        (str(imported / "beat.wav"), {"exists": False}), (str(imported / "vocal.flac"), {"exists": False})]
    made = [(c["unit"], c["kind"]) for c in rec["live"]]
    assert made.count(("track", "created")) == 2
    assert sorted(c["after"]["name"] for c in rec["live"] if (c["unit"], c["kind"]) == ("song", "created")) == [
        "Drop", "Intro"]  # the locators
    assert [c["after"] for c in rec["live"] if c.get("path") == "tempo"] == [124.0]
    # What it recorded is what History's Undo sends back: the tracks, the tempo and the locators go back.
    assert app.call("undo.apply", changes=rec["live"], force=False, action="a-1700000000000-cccccc")["ok"] is True
    assert [t.name for t in stack.song.tracks] == ["Keys"]
    assert (stack.song.tempo, _cues(stack)) == (120.0, [])


def _undo_files(rec) -> list[str]:
    """What History's Undo does with the files of an action (src/main/undo/files.ts): any path no longer as the action
    left it is a conflict, and nothing is changed; else each one the action made is taken away. The conflicts."""
    def now(f):
        st = undo_store._state(Path(f["path"]))
        return {k: st.get(k) for k in ("exists", "dir", "sha256")}
    conflicts = [f["path"] for f in rec["files"]
                 if now(f) != {k: f["after"].get(k) for k in ("exists", "dir", "sha256")}]
    if not conflicts:
        for f in reversed(rec["files"]):
            assert not f["before"]["exists"]  # an import only makes files
            Path(f["path"]).unlink()
    return conflicts


def test_undo_leaves_what_the_user_saved_into_the_folder_since(tool, stack, tmp_path):
    imported = _saved(stack, tmp_path)
    tool("import_audio", project=str(_project(tmp_path / "Mix Project")))
    (rec,) = _records()
    theirs = _wav(imported / "kick.wav", 1.0, freq=60.0)  # e.g. Collect All and Save, after the import
    assert _undo_files(rec) == []  # no conflict: the folder isn't the import's
    assert [p.name for p in imported.iterdir()] == ["kick.wav"] and Path(theirs).is_file()


def test_a_locator_left_alone_isnt_counted_as_a_change_undo_cant_take_back(app_tools, stack, tmp_path):
    _saved(stack, tmp_path)
    stack.song.cue_points.append(CuePoint("Verse", 16.0))  # where the project's "Drop" would go
    out = app_tools("import_audio", project=str(_project(tmp_path / "Mix Project")))
    assert out["locators"] == 1
    (rec,) = _records()
    assert rec["irreversible"] == []


def test_a_project_whose_files_live_hasnt_analysed_yet_comes_in_playing(tool, stack, tmp_path, monkeypatch):
    # Live brings in a file with no .asd yet as off, and reports its copy in the arrangement as off for a while
    # (Live 12.4, 2027-01-02): the import waits for the copy to come on instead of calling it a bad copy.
    from fake_live import Clip
    monkeypatch.setattr(Clip, "analysing_ticks", 4000)  # ~4 s at the stack's 1 ms tick: longer than settling
    _saved(stack, tmp_path)
    out = tool("import_audio", project=str(_project(tmp_path / "results" / "Mix Project")))
    assert [t["name"] for t in out["tracks"]] == ["Beat", "Vocal"]
    for track in ("Beat", "Vocal"):
        (c,) = _clips(stack, track)
        assert c.muted is False


def test_plain_files_live_hasnt_analysed_yet_come_in_playing(tool, stack, tmp_path, monkeypatch):
    from fake_live import Clip
    monkeypatch.setattr(Clip, "analysing_ticks", 4000)  # ~4 s at the stack's 1 ms tick: longer than settling
    f = tmp_path / "loop.wav"
    _wav(f, 4.0)
    tool("import_audio", files=[str(f)], bar=2)
    (t,) = [t for t in stack.song.tracks if t.name == "loop"]
    (c,) = t.arrangement_clips
    assert c.muted is False


def test_locators_land_on_their_beats_whatever_the_arrangements_zoom(tool, stack, tmp_path):
    # Live puts a new locator on the grid line nearest the playhead, and at its starting zoom those are a bar apart:
    # beat 30 would become 32 (Live 12.4, 2027-01-02). Zoomed in while it adds them, they land exactly; the zoom
    # comes back after.
    _saved(stack, tmp_path)
    als = _project(tmp_path / "results" / "Mix Project", locators=(("Intro", 3.489186), ("Chorus", 30.0)))
    out = tool("import_audio", project=str(als))
    assert out["locators"] == 2
    assert _cues(stack) == [("Intro", 3.489186), ("Chorus", 30.0)]
    assert stack.song._app.view.zoom == 0
