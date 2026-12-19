"""The MCP tools end to end: MCP server → client → socket → Core → fake Live."""
import asyncio
import json

import mido
import pytest
import soundfile as sf
from fake_live import write_wav

from audial_live import audio_io
from audial_live import server as srv
from audial_live.live import Live
from audial_live.midi_io import read_midi


@pytest.fixture
def tool(stack, monkeypatch, tmp_path):
    monkeypatch.setattr(srv, "_live", Live(stack.session))
    monkeypatch.setenv("AUDIAL_LIVE_STORE", str(tmp_path / "store.json"))
    from audial_live.tools import snapshots
    monkeypatch.setattr(snapshots, "STORE", tmp_path / "store.json")

    def call(_tool, **args):
        res = asyncio.run(srv.mcp.call_tool(_tool, args))
        if res.is_error:
            raise AssertionError(res.content[0].text)
        if res.structured_content is not None:
            sc = res.structured_content
            return sc.get("result", sc) if isinstance(sc, dict) and set(sc) == {"result"} else sc
        return json.loads(res.content[0].text)

    def fails(_tool, **args):
        from mcp.server.mcpserver.exceptions import ToolError
        try:
            res = asyncio.run(srv.mcp.call_tool(_tool, args))
        except ToolError as e:
            return str(e)
        assert res.is_error, "expected the tool to fail"
        return res.content[0].text

    call.fails = fails
    yield call
    srv._live.close()


def test_status_and_get_set(tool, stack):
    stack.song.create_midi_track(-1)
    st = tool("live_status")
    assert st["connected"] and st["live_version"] == "12.4.16" and st["round_trip_ms"] < 100
    s = tool("get_set", include=["clips"])
    assert s["tracks"][0]["kind"] == "midi" and s["song"]["tempo"] == 120.0


def _genres(song):
    """Like a big set: genre groups, each with a Drums subgroup of three tracks, then a loose track at the end."""
    for genre in ("Afro", "Trap"):
        base = len(song.tracks)
        g = song.create_group_for_test(base, genre)
        sub = song.create_group_for_test(base + 1, "Drums", ["midi", "audio", "midi"])
        sub.group_track = g
        for t, n in zip([t for t in song.tracks if t.group_track is sub], ("Drum Manual", "Drum Stem", "Drum Raw")):
            t.name = n
    song.create_midi_track(-1).name = "Loose"


def test_get_set_too_big_to_list_comes_back_as_an_outline_in_one_call(tool, stack, monkeypatch):
    from audial_live.tools import session
    _genres(stack.song)
    full = tool("get_set")
    assert len(full["tracks"]) == 11 and "outline" not in full  # small enough: every track in full
    monkeypatch.setattr(session, "GET_SET_BUDGET", 2000)  # full ≈ 4,000; outline ≈ 1,700
    s = tool("get_set")
    assert "tracks" not in s and s["track_count"] == 11 and s["song"]["tempo"] == 120.0
    ids = {t["i"]: "#%d" % t["ref"] for t in full["tracks"]}
    lines = s["outline"].splitlines()
    assert lines[:5] == [f"0 {ids[0]} Afro [group]", f"  1 {ids[1]} Drums [group]", f"    2 {ids[2]} Drum Manual [midi]",
                         f"    3 {ids[3]} Drum Stem [audio]", f"    4 {ids[4]} Drum Raw [midi]"]
    assert lines[5] == f"5 {ids[5]} Trap [group]" and lines[-1] == f"10 {ids[10]} Loose [midi]"
    assert "#" in s["note"]  # says what the ids are for
    assert "group=" in s["note"] and "name=" in s["note"]


def test_get_set_outline_falls_back_to_groups_only_when_even_the_outline_is_too_big(tool, stack, monkeypatch):
    from audial_live.tools import session
    _genres(stack.song)
    monkeypatch.setattr(session, "GET_SET_BUDGET", 1600)  # outline ≈ 1,700; groups ≈ 1,500
    s = tool("get_set")
    lines = s["outline"].splitlines()
    assert [" ".join(w for w in ln.split() if not w.startswith("#")) for ln in lines] == [
        "0 Afro [group] · 4 tracks", "1 Drums [group] · 3 tracks", "5 Trap [group] · 4 tracks", "6 Drums [group] · 3 tracks"]
    assert all(" #" in ln for ln in lines)
    assert "only groups" in s["note"]


def test_get_set_filters_to_one_group_or_to_names(tool, stack):
    _genres(stack.song)
    trap = tool("get_set", group=5)
    assert [t["i"] for t in trap["tracks"]] == [5, 6, 7, 8, 9]
    manual = tool("get_set", name="manual", include=["clips"])
    assert [(t["i"], t["name"]) for t in manual["tracks"]] == [(2, "Drum Manual"), (7, "Drum Manual")]
    assert "arrangement" in manual["tracks"][0]  # full detail, clips included
    assert [t["i"] for t in tool("get_set", group=5, name="stem")["tracks"]] == [8]
    assert "isn't a group" in tool.fails("get_set", group=2)
    assert "isn't a group" in tool.fails("get_set", group=99)


def test_transport_settings_one_call(tool, stack):
    out = tool("transport", tempo=126, time_signature="3/4", loop=True, loop_start_bar=5, loop_end_bar=9,
               metronome=True, launch_quantization="1/4", root_note="F#", scale="Minor", action="play")
    s = stack.song
    assert s.tempo == 126 and s.signature_numerator == 3 and s.loop and s.is_playing
    assert s.loop_start == 12.0 and s.loop_length == 12.0 and s.clip_trigger_quantization == 7 and s.root_note == 6
    assert out["tempo"] == 126


def test_create_tracks_with_content_in_one_call(tool, stack, tmp_path):
    stack.song.tempo = 126.0
    wav = write_wav(str(tmp_path / "R03 Pad - source.wav"), seconds=10.378)
    out = tool("create_tracks", tracks=[
        {"kind": "audio", "name": "R03 Source", "audio": {"file": wav, "bar": 10}},
        {"kind": "midi", "name": "R03 Vital", "devices": ["vital"],
         "midi": {"bar": 10, "length": 43.587, "notes": [{"pitch": 60, "start": 0, "duration": 43.587}], "name": "C3"}},
        {"kind": "midi", "name": "R03 Op", "devices": ["Operator"], "volume": "-6 dB", "mute": True},
    ])
    s = stack.song
    assert [t.name for t in s.tracks] == ["R03 Source", "R03 Vital", "R03 Op"]
    a = s.tracks[0].arrangement_clips[0]
    assert a.start_time == 36.0 and a.warping is False and abs(a.end_marker - 10.378) < 1e-3
    m = s.tracks[1].arrangement_clips[0]
    assert m.start_time == 36.0 and m.length == pytest.approx(43.587) and m._notes[0].pitch == 60
    assert [d.name for d in s.tracks[1].devices] == ["Vital"] and s.tracks[2].mute
    assert len(out["created"]) == 3


def test_make_group(tool, stack):
    s = stack.song
    s.create_group_for_test(0, "Template", ["audio"])
    out = tool("make_group", name="R01 · Synth pluck", tracks=[
        {"kind": "audio", "name": "R01 Source"}, {"kind": "midi", "name": "R01 Vital"}, {"kind": "midi", "name": "R01 Serum 2"}])
    names = [t.name for t in s.tracks]
    assert names[2:] == ["R01 · Synth pluck", "R01 Source", "R01 Vital", "R01 Serum 2"]
    g = s.tracks[2]
    assert all(t.group_track is g for t in s.tracks[3:]) and out["group"]["name"] == "R01 · Synth pluck"


def test_make_group_without_any_group_explains(tool):
    assert "Cmd+G" in tool.fails("make_group", name="X", tracks=[{"kind": "midi"}])


def test_set_and_delete_tracks(tool, stack):
    s = stack.song
    for _ in range(3):
        s.create_audio_track(-1)
    tool("set_tracks", updates=[{"track": 0, "name": "Kick", "pan": "10L"}, {"track": 1, "solo": True}])
    assert s.tracks[0].name == "Kick" and str(s.tracks[0].mixer_device.panning) == "10L" and s.tracks[1].solo
    tool("delete_tracks", tracks=[0, 2])
    assert len(s.tracks) == 1 and s.tracks[0].solo
    assert "unknown track settings" in tool.fails("set_tracks", updates=[{"track": 0, "wobble": 1}])


def test_notes_roundtrip_and_transform(tool, stack):
    stack.song.create_midi_track(-1)
    tool("create_clip", track=0, bar=3, length=4, notes=[[60, 0.1, 0.5, 90], [64, 1.04, 0.5, 90]])
    clip = {"track": 0, "bar": 3}
    got = tool("get_notes", clip=clip)
    assert got["count"] == 2
    tool("transform_notes", clip=clip, quantize=0.25, transpose=12, velocity=100)
    got = tool("get_notes", clip=clip)["notes"]
    assert [(n["pitch"], n["start"], n["velocity"]) for n in got] == [(72, 0.0, 100), (76, 1.0, 100)]
    tool("write_notes", clip=clip, notes=[[48, 0, 1]] * 12001, mode="replace")
    assert tool("get_notes", clip=clip, compact=True)["count"] == 12001


def test_import_audio_new_tracks_and_sequence(tool, stack, tmp_path):
    stack.song.tempo = 120.0
    a = write_wav(str(tmp_path / "a.wav"), seconds=3.0)
    b = write_wav(str(tmp_path / "b.wav"), seconds=1.0)
    out = tool("import_audio", files=[a, b], bar=2)
    assert [t["name"] for t in out["tracks"]] == ["a", "b"]
    assert out["clips"][0]["bar"] == 2.0 and out["clips"][0]["warping"] is False
    stack.song.create_audio_track(-1)
    out = tool("import_audio", files=[a, b], track=2, bar=1, gap_bars=1)
    # 3 s at 120 bpm = 6 beats → rounded up to 2 bars, + 1 bar gap → next file at bar 4
    assert [c["bar"] for c in out["clips"]] == [1.0, 4.0]
    assert "absolute" in tool.fails("import_audio", files=["a.wav"])



def test_convert_waits_for_lives_new_track_and_disarms_it(tool, stack, tmp_path):
    s = stack.song
    s.create_audio_track(-1)
    wav = write_wav(str(tmp_path / "vox.wav"), seconds=4.0)
    tool("import_audio", files=[wav], track=0, bar=1)
    out = tool("convert", kind="audio_to_midi_melody", clip={"track": 0, "arrangement": 0})
    assert out["new_tracks"] == 1 and out["tracks"] == 2  # not 0: Live adds the track after the call returns
    new = out["created"][0]
    assert new["name"] == "2-Melody to MIDI" and new["i"] == 1
    assert new["disarmed"] is True and new["arm"] is False and s.tracks[1].arm is False
    assert new["devices"] == ["Melody to MIDI"] and new["arrangement"][0][0] == 0.0

def test_import_midi_multitrack_and_export_roundtrip(tool, stack, tmp_path):
    mf = mido.MidiFile(ticks_per_beat=480)
    for name, ch, notes in (("Bass", 0, [36, 43]), ("Drums", 9, [36, 38])):
        tr = mido.MidiTrack()
        tr.append(mido.MetaMessage("track_name", name=name))
        for p in notes:
            tr.append(mido.Message("note_on", channel=ch, note=p, velocity=100, time=0))
            tr.append(mido.Message("note_off", channel=ch, note=p, velocity=0, time=480))
        mf.tracks.append(tr)
    path = tmp_path / "song.mid"
    mf.save(str(path))
    out = tool("import_midi", file=str(path), bar=5, instrument="Operator", drum_instrument="Drift")
    s = stack.song
    assert [t.name for t in s.tracks] == ["Bass", "Drums"]
    assert [d.name for d in s.tracks[1].devices] == ["Drift"] and out["tracks"][1]["drums"]
    assert s.tracks[0].arrangement_clips[0].start_time == 16.0
    res = tool("export_midi", file=str(tmp_path / "out.mid"), tracks=["Bass", "Drums"], start_bar=5)
    back = read_midi(res["file"])
    assert [t.name for t in back.tracks] == ["Bass", "Drums"]
    assert [(n["pitch"], n["start"]) for n in back.tracks[0].notes] == [(36, 0.0), (43, 1.0)]


def test_export_midi_unrolls_loops(tool, stack, tmp_path):
    stack.song.create_midi_track(-1)
    tool("create_clip", track=0, bar=1, length=2, notes=[[60, 0, 0.5]])
    c = stack.song.tracks[0].arrangement_clips[0]
    c.looping, c.loop_start, c.loop_end, c.end_marker = True, 0.0, 2.0, 2.0
    c._end = 8.0
    original = type(c).length
    type(c).length = property(lambda self: 8.0 if self.is_arrangement_clip and self.looping else original.fget(self))
    try:
        res = tool("export_midi", file=str(tmp_path / "loop.mid"), tracks=[0])
    finally:
        type(c).length = original
    back = read_midi(res["file"])
    assert [n["start"] for n in back.tracks[0].notes] == [0.0, 2.0, 4.0, 6.0]


def test_export_audio_master_and_stems(tool, stack, tmp_path):
    s = stack.song
    s.tempo = 120.0
    for name in ("Drums", "Bass"):
        s.create_audio_track(-1).name = name
    s.tracks[0].arm = True
    out = tool("export_audio", file=str(tmp_path / "mix.wav"), start_bar=1, end_bar=3)
    f = out["files"][0]
    assert f["seconds"] == pytest.approx(4.0) and sf.info(f["file"]).samplerate == 48000
    assert [t.name for t in s.tracks] == ["Drums", "Bass"]  # temporary tracks removed
    assert s.tracks[0].arm and not s.punch_in and not s.record_mode  # settings restored
    out = tool("export_audio", file=str(tmp_path / "stems"), tracks=["Drums", "Bass"], start_bar=2, end_bar=3)
    assert sorted(p["file"].rsplit("/", 1)[1] for p in out["files"]) == ["Bass.wav", "Drums.wav"]
    assert all(p["seconds"] == pytest.approx(2.0) for p in out["files"])
    # another track soloed: Live would record the stems silent unless the recorders join the solo
    s.tracks[0].solo = True
    out = tool("export_audio", file=str(tmp_path / "solo"), tracks=["Bass"], start_bar=1, end_bar=2)
    assert out["files"][0]["peak_dbfs"] is not None and out["files"][0]["peak_dbfs"] > -20
    assert s.tracks[0].solo and not s.tracks[1].solo and [t.name for t in s.tracks] == ["Drums", "Bass"]


def test_export_audio_never_records_over_other_tracks(tool, stack, tmp_path):
    """Arrangement recording writes into armed tracks and the auto-armed selected MIDI track; export must not."""
    s = stack.song
    s.tempo = 120.0
    for name in ("Keys", "Lead"):
        s.create_midi_track(-1).name = name
    tool("create_clip", track="Keys", bar=1, length=2, notes=[[60, 0, 4, 100]], name="keys")
    tool("create_clip", track="Lead", bar=1, length=2, notes=[[72, 0, 4, 100]], name="lead")
    s.tracks[0].arm = True
    s.view.selected_track = s.tracks[1]
    tool("export_audio", file=str(tmp_path / "mix.wav"), start_bar=1, end_bar=2)
    tool("export_audio", file=str(tmp_path / "keys.wav"), tracks=["Keys"], start_bar=1, end_bar=2)
    for t, name in ((s.tracks[0], "keys"), (s.tracks[1], "lead")):
        assert [c.name for c in t.arrangement_clips] == [name] and len(t.arrangement_clips[0]._notes) == 1
    assert s.tracks[0].arm and s.view.selected_track is s.tracks[1]  # restored


def test_export_clip_audio_offline(tool, stack, tmp_path):
    stack.song.create_audio_track(-1)
    wav = write_wav(str(tmp_path / "x.wav"), seconds=5.0)
    tool("import_audio", files=[wav], track=0, bar=1)
    c = stack.song.tracks[0].arrangement_clips[0]
    c.start_marker, c.end_marker = 1.0, 3.5
    out = tool("export_clip_audio", clip={"track": 0, "arrangement": 0}, file=str(tmp_path / "cut.wav"))
    assert out["seconds"] == pytest.approx(2.5)



def _warped_song(stack, tmp_path, tempo=133.0):
    """A 20 s song on track 0 at beat 16, warped so its 20 s span 40 beats (it plays at 120 bpm in the file)."""
    s = stack.song
    s.tempo = tempo
    s.create_audio_track(-1)
    song = write_wav(str(tmp_path / "song.wav"), seconds=20.0)
    stack.client.call("audio.import", track=0, file=song, position=16.0, warp=True)
    c = s.tracks[0].arrangement_clips[0]
    c._warp_markers = [(0.0, 0.0), (40.0, 20.0)]
    c.end_marker = c.loop_end = 40.0
    return c


def test_import_a_stem_lined_up_with_its_warped_song_for_some_bars(tool, stack, tmp_path):
    _warped_song(stack, tmp_path)
    stem = write_wav(str(tmp_path / "bass.wav"), seconds=20.0, freq=110.0)
    out = tool("import_audio", files=[stem], like_clip={"track": 0, "arrangement": 0}, bar=6, end_bar=9)
    assert "warning" not in out
    assert out["clip"]["bar"] == 6.0 and out["clip"]["end_time"] == pytest.approx(32.0)  # stops at bar 9
    assert out["seconds_in_file"] == [2.0, 8.0]  # beats 20-32 of the song = 4-16 of the clip = 2-8 s of the file
    assert audio_io.info(out["file"])["seconds"] == pytest.approx(6.0)
    t = stack.song.tracks[1]
    assert t.name == "bass" and len(t.arrangement_clips) == 1
    c = t.arrangement_clips[0]
    assert c._warp_markers == [(0.0, 0.0), (4.0, 2.0), (8.0, 4.0), (12.0, 6.0)]  # pinned at every bar line
    assert c.name == "bass" and not c.muted


def test_import_a_stem_lined_up_with_an_unwarped_clip(tool, stack, tmp_path):
    s = stack.song
    s.tempo = 120.0
    s.create_audio_track(-1)
    s.create_audio_track(-1)
    song = write_wav(str(tmp_path / "song.wav"), seconds=10.0)
    tool("import_audio", files=[song], track=0, beat=8)
    stem = write_wav(str(tmp_path / "drums.wav"), seconds=10.0)
    out = tool("import_audio", files=[stem], track=1, like_clip={"track": 0, "beat": 8}, bar=4, end_bar=6)
    assert out["seconds_in_file"] == [2.0, 6.0] and out["clip"]["warping"] is False
    assert out["clip"]["start_time"] == 12.0 and out["clip"]["end_time"] == pytest.approx(20.0)


def test_a_clip_live_wont_warp_comes_back_muted_with_a_warning(tool, stack, tmp_path, monkeypatch):
    import fake_live
    _warped_song(stack, tmp_path)
    monkeypatch.setattr(fake_live.Clip, "add_marker_takes", "nothing")
    stem = write_wav(str(tmp_path / "bass.wav"), seconds=20.0)
    out = tool("import_audio", files=[stem], like_clip={"track": 0, "arrangement": 0}, bar=6, end_bar=9)
    assert "didn't take its warp markers" in out["warning"] and "muted" in out["warning"]
    assert out["clip"]["muted"] is True and stack.song.tracks[1].arrangement_clips[0].muted


def test_import_part_of_a_file_from_an_offset_to_a_bar(tool, stack, tmp_path):
    stack.song.tempo = 120.0
    stack.song.create_audio_track(-1)
    wav = write_wav(str(tmp_path / "loop.wav"), seconds=8.0)
    out = tool("import_audio", files=[wav], track=0, bar=1, end_bar=2, from_seconds=1.0)
    assert out["seconds_in_file"] == [1.0, 3.0] and out["clip"]["end_time"] == pytest.approx(4.0)
    assert "one file" in tool.fails("import_audio", files=[wav, wav], end_bar=2)
    assert "not both" in tool.fails("import_audio", files=[wav], like_clip={"track": 0, "arrangement": 0},
                                    from_seconds=1.0)


def test_import_like_a_looping_clip_is_refused(tool, stack, tmp_path):
    c = _warped_song(stack, tmp_path)
    c.looping = True
    c._arrangement_end = 96.0
    stem = write_wav(str(tmp_path / "bass.wav"), seconds=20.0)
    assert "it loops" in tool.fails("import_audio", files=[stem], like_clip={"track": 0, "arrangement": 0})


def test_export_some_bars_of_a_warped_clip(tool, stack, tmp_path):
    _warped_song(stack, tmp_path)
    out = tool("export_clip_audio", clip={"track": 0, "arrangement": 0}, file=str(tmp_path / "x.wav"),
               start_bar=6, end_bar=9)
    assert out["seconds"] == pytest.approx(6.0) and out["seconds_in_file"] == [2.0, 8.0]
    assert out["bpm"] == pytest.approx(120.0) and out["start_bar"] == 6.0 and out["end_bar"] == 9.0
    assert "only covers" in tool.fails("export_clip_audio", clip={"track": 0, "arrangement": 0},
                                       file=str(tmp_path / "y.wav"), start_bar=1, end_bar=3)


def test_warp_markers_name_the_shadow_marker_and_need_a_beat(tool, stack, tmp_path):
    _warped_song(stack, tmp_path)
    clip = {"track": 0, "arrangement": 0}
    got = tool("warp_markers", clip=clip)["markers"]
    assert got[-1]["shadow"] is True and "shadow" not in got[0]
    assert "hidden shadow marker" in tool.fails("warp_markers", clip=clip, action="remove", beat=got[-1]["beat"])
    assert "add needs beat" in tool.fails("warp_markers", clip=clip, action="add", sample_time=3.0)
    out = tool("warp_markers", clip=clip, action="add", beat=20.0)  # keeps the timing: 20 beats = 10 s
    assert {"beat": 20.0, "sample": 10.0} in [{k: m[k] for k in ("beat", "sample")} for m in out["markers"]]


def test_get_set_finds_tracks_by_index_and_clip_name_and_shows_muted_clips(tool, stack):
    s = stack.song
    for name in ("Kick Low", "Kick", "Kick", "Kick High"):
        s.create_midi_track(-1).name = name
    tool("create_clip", track=2, bar=1, length=4, name="shuffleroller 2")
    tool("create_clip", track=1, bar=5, length=4, name="fill")
    s.tracks[1].arrangement_clips[0].muted = True
    names = lambda out: [(t["i"], t["name"], t.get("matched")) for t in out["tracks"]]  # noqa: E731
    assert names(tool("get_set", name="kick")) == [(0, "Kick Low", None), (1, "Kick", None), (2, "Kick", None),
                                                    (3, "Kick High", None)]
    assert names(tool("get_set", name="Kick 2")) == [(2, "Kick", "index 2")]
    assert names(tool("get_set", name="my roller")) == [(2, "Kick", "clip 'shuffleroller 2'")]
    assert "arrangement" not in tool("get_set", name="my roller")["tracks"][0]  # clips only when asked for
    assert tool("get_set", name="nothing like it")["tracks"] == []
    t1 = tool("get_set", include=["clips"])["tracks"][1]
    assert t1["arrangement"] == [[16.0, 20.0, "fill", "muted"]]

def test_generators_and_grid(tool, stack):
    stack.song.create_midi_track(-1)
    out = tool("generate_notes", kind="drums", track=0, bar=1, length=8, style="house")
    assert out["notes"] > 30
    g = tool("grid_notation", clip={"track": 0, "bar": 1})
    assert g["grid"].splitlines()[0].startswith("OH|") or "KK|" in g["grid"]
    tool("grid_notation", action="write", track=0, slot=0, grid="KK|o---o---o---o---|\nSN|----o-------o---|")
    notes = tool("get_notes", clip={"track": 0, "slot": 0})["notes"]
    assert sorted((n["pitch"], n["start"]) for n in notes)[:2] == [(36, 0.0), (36, 1.0)]
    out = tool("generate_notes", kind="chords", track=0, slot=1, progression="ii7, V7, Imaj7", root="C4", scale="major")
    n = tool("get_notes", clip={"track": 0, "slot": 1})["notes"]
    assert sorted(x["pitch"] for x in n if x["start"] == 0) == [62, 65, 69, 72]  # Dm7
    key = tool("analyze", kind="notes", clip={"track": 0, "slot": 1})
    assert key["key"] in ("C major", "A minor", "D minor", "F major", "G major")


def test_snapshots_save_restore(tool, stack):
    from fake_live import Device, DeviceParameter
    t = stack.song.create_midi_track(-1)
    t.devices.append(Device("Operator", params=[DeviceParameter("Tone", 0.3)]))
    snap = tool("snapshots", action="save", name="warm", device={"track": 0, "index": 0})
    t.devices[0].parameters[1].value = 0.9
    tool("snapshots", action="restore", name="warm")
    assert t.devices[0].parameters[1].value == pytest.approx(0.3)
    assert tool("snapshots", action="list")["snapshots"][0]["id"] == snap["id"]


def test_run_batch_and_live_api(tool, stack):
    out = tool("run_batch", steps=[{"id": "t", "op": "track.create", "args": {"kind": "midi", "name": "A"}},
                                   {"op": "track.set", "args": {"track": {"$obj": {"$ref": "t/ref"}}, "props": {"mute": True}}}])
    assert out["steps"]["t"]["name"] == "A" and stack.song.tracks[0].mute
    assert tool("live_api", action="get", target="song.tracks[0]", props=["name", "mute"]) == {"name": "A", "mute": True}
    d = tool("live_api", action="dir", target="song")
    assert "create_midi_track" in d["methods"]


def test_tool_definitions_are_compact():
    tools = asyncio.run(srv.mcp.list_tools())
    size = sum(len(json.dumps(t.model_dump(exclude_none=True))) for t in tools)
    assert len(tools) <= 60 and size < 70_000


def test_analyze_audio_offline_and_recorded(tool, stack, tmp_path):
    stack.song.create_audio_track(-1)
    wav = write_wav(str(tmp_path / "a440.wav"), seconds=2.0, freq=440.0)
    tool("import_audio", files=[wav], track=0, bar=1)
    r = tool("analyze_audio", clip={"track": 0, "arrangement": 0})
    assert abs(r["dominant_hz"] - 440) < 2 and r["peak_dbfs"] == pytest.approx(-10.46, abs=0.1)
    r = tool("analyze_audio", start_bar=1, end_bar=2)
    assert abs(r["results"][0]["dominant_hz"] - 440) < 3  # the fake records a 440 Hz master
    assert [t.name for t in stack.song.tracks] == ["1-Audio"]


def test_extras(tool, stack):
    s = stack.song
    s.create_midi_track(-1)
    s.create_audio_track(-1)
    out = tool("load_device", track=0, chain=["EQ Eight", "Reverb", "vital"])
    assert out["devices"] == ["EQ Eight", "Reverb", "Vital"]
    tool("create_clip", track=0, slot=0, length=4)
    from audial_live.tools.clips import curve_points
    pts = curve_points({"shape": "triangle", "from": 0, "to": 1, "start": 0, "end": 4, "steps": 5})
    assert [p[1] for p in pts] == [0.0, 0.5, 1.0, 0.5, 0.0]
    v = tool("view", focus="session", select_track=1)
    assert v["focused_view"] == "Session" and v["selected_track"] == 1 and v["visible"]["session"]
    tool("set_tracks", updates=[{"track": 0, "collapsed": True, "implicit_arm": True}])
    assert s.tracks[0].view.is_collapsed
    tool("edit_scenes", action="set", scene=0, name="Verse", tempo=128)
    assert s.scenes[0].name == "Verse" and s.scenes[0].tempo == 128
    tool("edit_scenes", action="delete", scene="Verse")
    assert len(s.scenes) == 7


def test_tools_take_a_track_id(tool, stack):
    _genres(stack.song)
    stem = "#%d" % tool("get_set")["tracks"][3]["ref"]
    stack.song.create_midi_track(0)  # positions shift; the id doesn't
    out = tool("duplicate_track", track=stem, name="Drum Stem 2")
    assert out["name"] == "Drum Stem 2" and stack.song.tracks[out["index"] - 1].name == "Drum Stem"


def test_live_context_says_what_the_producer_changed_by_hand_once(tool, stack):
    """Codex and OpenCode in the terminal have no [Live] line: live_context carries the change list instead."""
    from audial_live.client import LiveClient
    app = LiveClient(stack.session, timeout_s=5, client="audial-app")
    app.call("mirror.mark")  # the app marks Live at the end of the assistant's turn
    stack.song.tempo = 124.0
    ctx = tool("live_context")
    assert ctx["producer_changes"] == ["Tempo 120 → 124 BPM"]
    assert "producer_changes" not in tool("live_context")  # said once


def test_make_group_takes_its_template_by_id(tool, stack):
    stack.song.create_group_for_test(0, "Template", ["audio"])
    stack.song.create_group_for_test(2, "Other", ["audio"])
    ref = tool("get_set")["tracks"][2]["ref"]
    assert tool("make_group", name="New", template_group="#%d" % ref)["copied_from"] == "Other"
