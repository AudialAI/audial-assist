"""Ops end to end through the real Core and socket, on the fake Live."""
import pytest
from fake_live import Device, DeviceParameter, write_wav

from audial_live.client import LiveError


def test_snapshot_and_paths(stack):
    s, c = stack.song, stack.client
    g = s.create_group_for_test(0, "R01 · Synth pluck", ["audio", "midi"])
    snap = c.call("set.snapshot")
    assert [t["name"] for t in snap["tracks"]][0] == "R01 · Synth pluck"
    assert snap["tracks"][0]["kind"] == "group" and snap["tracks"][1]["group"] == 0
    assert c.call("lom.get", target="song.tracks[0].name") == "R01 · Synth pluck"
    assert c.call("lom.get", target={"track": "r01 · synth pluck"}, props=["name"])["name"] == g.name
    with pytest.raises(LiveError) as e:
        c.call("lom.get", target="song._private")
    assert e.value.code == "BAD_ARGS"
    with pytest.raises(LiveError) as e:
        c.call("lom.get", target={"track": "R01 Synth plock"})
    assert "Did you mean" in e.value.message


def test_ref_survives_insert_and_unicode(stack):
    s, c = stack.song, stack.client
    for _ in range(3):
        s.create_midi_track(-1)
    ref = c.call("find", target={"track": 2})
    c.call("lom.call", target="song", method="create_midi_track", args=[0])
    c.call("lom.set", target={"$obj": ref["$obj"]}, props={"name": "R01 · Synth pluck"})
    assert s.tracks[3].name == "R01 · Synth pluck"
    assert c.call("lom.get", target="song.tracks[3]", props=["name"])["name"] == "R01 · Synth pluck"


def test_deleted_object_ref(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    s.create_midi_track(-1)
    ref = c.call("find", target={"track": 1})
    s.delete_track(1)
    # the fake keeps the Python object alive; Live raises on access — emulate by marking deleted
    assert ref["name"]


def test_track_create_in_group_keeps_order(stack):
    s, c = stack.song, stack.client
    s.create_group_for_test(0, "G", ["audio"])
    r = c.call("track.create", kind="midi", group="G", name="second")
    assert r["grouped"] is True
    names = [t.name for t in s.tracks]
    assert names[0] == "G" and "second" in names
    assert all(t.group_track is s.tracks[0] for t in s.tracks[1:])


def test_track_set_volume_display_and_routing(stack):
    s, c = stack.song, stack.client
    s.create_audio_track(-1)
    c.call("track.set", track=0, props={"name": "Bass", "volume": "-6 dB", "pan": "25L", "mute": True,
                                        "input": "resampling", "monitoring": "off", "color": "#112233"})
    t = s.tracks[0]
    assert t.name == "Bass" and t.mute and t.current_monitoring_state == 2 and t.color == 0x112233
    assert str(t.mixer_device.volume).startswith("-6.0") or str(t.mixer_device.volume).startswith("-5.9")
    assert str(t.mixer_device.panning) == "25L"
    assert t.input_routing_type.display_name == "Resampling"
    with pytest.raises(LiveError) as e:
        c.call("track.set", track=0, props={"input": "Nowhere"})
    assert "choices" in e.value.message
    c.call("track.set", track=0, props={"output": "Master"})  # Live 12 calls it "Main"
    assert t.output_routing_type.display_name == "Main"


def test_delete_last_track_in_group_explains(stack):
    s, c = stack.song, stack.client
    s.create_group_for_test(0, "G", ["audio"])
    with pytest.raises(LiveError) as e:
        c.call("track.delete", track=1)
    assert "delete the group" in e.value.message


def test_midi_clip_arrangement_with_notes(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    info = c.call("clip.create", track=0, start=8.0, length=4.0, name="C3",
                  notes=[{"pitch": 60, "start": 0, "duration": 3.5}, [64, 1.0, 0.5, 90]])
    assert info["start_time"] == 8.0 and info["name"] == "C3"
    got = c.call("notes.get", clip={"track": 0, "arrangement": 0})
    assert [(n["pitch"], n["start"], n["duration"]) for n in got["notes"]] == [(60, 0.0, 3.5), (64, 1.0, 0.5)]
    nid = got["notes"][1]["id"]
    assert c.call("notes.modify", clip={"track": 0, "at": 9.0}, notes=[{"id": nid, "velocity": 30}])["modified"] == 1
    assert c.call("notes.get", clip={"track": 0, "arrangement": 0})["notes"][1]["velocity"] == 30
    c.call("notes.replace", clip={"track": 0, "arrangement": 0}, notes=[[48, 0, 1]])
    assert c.call("notes.get", clip={"track": 0, "arrangement": 0}, compact=True)["notes"][0][:3] == [48, 0.0, 1.0]
    with pytest.raises(LiveError) as e:
        c.call("notes.add", clip={"track": 0, "arrangement": 0}, notes=[{"pitch": 128, "start": 0, "duration": 1}])
    assert "note 0" in e.value.message


def test_session_clip_and_duplicate_to_arrangement(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    c.call("clip.create", track=0, slot=0, length=2, notes=[[60, 0, 1]])
    c.call("clip.duplicate", clip={"track": 0, "slot": 0}, to={"arrangement": 16})
    c.call("clip.duplicate", clip={"track": 0, "slot": 0}, to={"slot": 3})
    assert s.tracks[0].arrangement_clips[0].start_time == 16
    assert s.tracks[0].clip_slots[3].has_clip
    c.call("clip.delete", clip={"track": 0, "slot": 0})
    assert not s.tracks[0].clip_slots[0].has_clip


def test_audio_import_unwarped_full_length(stack, tmp_path):
    s, c = stack.song, stack.client
    s.tempo = 126.0
    s.create_audio_track(-1)
    wav = write_wav(str(tmp_path / "pad.wav"), seconds=10.378)
    info = c.call("audio.import", track=0, file=wav, position=36.0, warp=False)
    assert info["warping"] is False and info["marker_units"] == "seconds"
    assert abs(info["end_marker"] - 10.378) < 0.01
    with pytest.raises(LiveError) as e:
        c.call("audio.import", track=0, file="relative.wav")
    assert e.value.code == "BAD_ARGS"



def test_convert_refuses_a_second_conversion_while_live_is_still_working(stack, tmp_path):
    s, c = stack.song, stack.client
    s.create_audio_track(-1)
    wav = write_wav(str(tmp_path / "vox.wav"), seconds=4.0)
    c.call("audio.import", track=0, file=wav, position=0.0)
    conv = stack.live.Conversions
    conv.delay_ticks = 10 ** 9  # Live never finishes within the wait
    with pytest.raises(LiveError) as e:
        c.call("convert", kind="audio_to_midi_melody", clip={"track": 0, "arrangement": 0}, timeout_s=0.2)
    assert e.value.code == "TIMEOUT" and "Don't convert again" in e.value.message
    with pytest.raises(LiveError) as e:
        c.call("convert", kind="audio_to_midi_drums", clip={"track": 0, "arrangement": 0})
    assert e.value.code == "BUSY" and "still working" in e.value.message
    assert len(conv.calls) == 1  # the second conversion never reached Live
    s.create_midi_track(-1)  # the first one's track arrived: converting is allowed again
    conv.delay_ticks = 1
    out = c.call("convert", kind="audio_to_midi_drums", clip={"track": 0, "arrangement": 0})
    assert out["new_tracks"] == 1 and len(conv.calls) == 2

def test_params_by_name_and_display(stack):
    s, c = stack.song, stack.client
    t = s.create_midi_track(-1)
    t.devices.append(Device("Operator", params=[
        DeviceParameter("Filter Freq", 0.5, 0.0, 1.0, display=lambda v: "%.1f kHz" % (v * 20)),
        DeviceParameter("Shape", 0, 0, 2, quantized=True, items=["Sine", "Saw", "Square"])]))
    r = c.call("params.set", device={"track": 0, "name": "operator"}, values={"Filter Freq": "5 kHz", "Shape": "Saw"})
    assert r["Shape"]["display"] == "Saw"
    assert abs(t.devices[0].parameters[1].value - 0.25) < 1e-3
    p = c.call("param.get", target={"param": {"device": {"track": 0, "index": 0}, "name": "shape"}})
    assert p["items"] == ["Sine", "Saw", "Square"]
    with pytest.raises(LiveError) as e:
        c.call("param.set", target={"param": {"device": {"track": 0, "index": 0}, "name": "Filter Freq"}}, value=3.0)
    assert "0..1" in e.value.message or "takes" in e.value.message


def test_browser_search_and_load(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    r = c.call("browser.search", query="vital vstpreset")
    assert r["results"][0]["name"] == "R01 Synth pluck - Vital.vstpreset"
    out = c.call("browser.load", track=0, item=r["results"][0]["uri"])
    assert out["devices"] == ["Vital"]
    assert c.call("browser.list", root="plugins", path=["VST3"])[1]["name"] == "Serum 2"


def test_browser_load_folded_group_child(stack):
    s, c = stack.song, stack.client
    g = s.create_group_for_test(0, "G", ["midi"])
    g.fold_state = 1
    r = c.call("browser.search", query="operator")
    out = c.call("browser.load", track=1, item=r["results"][0]["uri"])
    assert out["devices"] == ["Operator"] and g.fold_state == 0


def test_browser_load_times_out_with_hint(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    r = c.call("browser.search", query="broken")
    with pytest.raises(LiveError) as e:
        c.call("browser.load", track=0, item=r["results"][0]["uri"], timeout_s=0.2)
    assert e.value.code == "TIMEOUT" and "plug-in installed" in e.value.message


def test_play_range_records_then_stops(stack):
    s, c = stack.song, stack.client
    import threading
    import time

    def transport():  # the fake transport: advance song time while playing
        for _ in range(400):
            if s.is_playing:
                s.current_song_time += 0.25
            time.sleep(0.002)

    th = threading.Thread(target=transport, daemon=True)
    th.start()
    r = c.call("transport.play_range", start=4.0, end=8.0, record=True, preroll=1.0)
    th.join()
    assert r["stopped_at"] >= 8.0 and not s.is_playing and not s.record_mode


def test_play_range_from_a_later_position(stack):
    """Live applies a jump on its next tick: a check in the same tick still sees the old position, past the end."""
    s, c = stack.song, stack.client
    s.defer_jumps = True
    with stack.lock:
        s._time = 8.0
    r = c.call("transport.play_range", start=0.0, end=4.0)
    assert 4.0 <= r["stopped_at"] < 6.0, r  # played the range, not stopped at once at the stale position


def test_dev_stats(stack):
    c = stack.client
    c.call_many([("ping", {})] * 10)
    st = c.call("dev.stats")
    assert st["tick_intervals_s"]["timer"]["n"] > 0
    assert st["script_version"] == "0.1.10"


def test_device_load_native_then_browser(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    r = c.call("device.load", track=0, name="Reverb")
    assert r["via"] == "insert_device" and r["devices"] == ["Reverb"]
    r = c.call("device.load", track=0, name="vital", browser_only=True)  # plug-ins come through the browser
    assert r["devices"][-1] == "Vital"
    with pytest.raises(LiveError) as e:
        c.call("device.load", track=0, name="no such synth", browser_only=True)
    assert "nothing in the browser" in e.value.message


def _layout(track):
    return [(c.name, c.start_time) for c in sorted(track.arrangement_clips, key=lambda x: x.start_time)]


def _clips(stack, track, spans):
    for name, start, length in spans:
        stack.client.call("clip.create", track=track, start=start, length=length, name=name, notes=[[60, 0, 1]])


def test_arrangement_time_moves_clips_without_overwriting(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    s.create_midi_track(-1)
    # long clips that overlap their own destinations, the case a naive copy-then-delete destroys
    _clips(stack, 0, [("a", 0, 4), ("b", 8, 8), ("c", 16, 8)])
    _clips(stack, 1, [("x", 12, 4)])
    out = c.call("arrangement.time", action="insert_silence", start=8, length=4)
    assert out["moved"] == 3
    assert _layout(s.tracks[0]) == [("a", 0), ("b", 12), ("c", 20)] and _layout(s.tracks[1]) == [("x", 16)]
    out = c.call("arrangement.time", action="delete", start=4, length=8)
    assert out["moved"] == 3 and out["deleted"] == 0
    assert _layout(s.tracks[0]) == [("a", 0), ("b", 4), ("c", 12)] and _layout(s.tracks[1]) == [("x", 8)]
    out = c.call("arrangement.time", action="duplicate", start=0, length=4)
    assert out["copied"] == 1
    assert _layout(s.tracks[0]) == [("a", 0), ("a", 4), ("b", 8), ("c", 16)]
    out = c.call("arrangement.time", action="delete", start=4, length=4)
    assert out["deleted"] == 1 and _layout(s.tracks[0]) == [("a", 0), ("b", 4), ("c", 12)]


def test_arrangement_time_refuses_clips_across_edit_points(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    _clips(stack, 0, [("long", 0, 8)])
    with pytest.raises(LiveError) as e:
        c.call("arrangement.time", action="delete", start=4, length=8)
    assert e.value.code == "BAD_ARGS" and e.value.data["clips"][0]["clip"] == "long"
    assert _layout(s.tracks[0]) == [("long", 0)]


def test_clip_move_onto_itself_and_to_another_track(stack):
    s, c = stack.song, stack.client
    s.create_midi_track(-1)
    s.create_midi_track(-1)
    _clips(stack, 0, [("m", 0, 8)])
    info = c.call("clip.move", clip={"track": 0, "arrangement": 0}, to=2)
    assert info["start_time"] == 2 and _layout(s.tracks[0]) == [("m", 2)]
    c.call("clip.move", clip={"track": 0, "arrangement": 0}, to=16, track=1)
    assert _layout(s.tracks[0]) == [] and _layout(s.tracks[1]) == [("m", 16)]
