"""Undo capture: between undo.begin and undo.end, the Remote Script records the before and after of everything in
Live that the app's tool server writes to, as change entries the app keeps in the action's history record."""
import time

import pytest
from fake_live import Chain, Device, DeviceParameter, MidiNoteSpecification, make_live, write_wav

from audial_live.client import LiveClient, LiveError
from audial_live.remote_script.Audial import lom, ops_undo

KICK = {"index": 0, "name": "Kick", "kind": "midi"}
BASS = {"index": 1, "name": "Bass", "kind": "midi"}
LEAD = {"index": 2, "name": "Lead", "kind": "midi"}


def _set(stack, names=("Kick", "Bass", "Lead")):
    for name in names:
        stack.song.create_midi_track(-1).name = name


@pytest.fixture
def agent(stack):
    """The MCP server the app launched: the only client whose writes are recorded."""
    c = LiveClient(stack.session, timeout_s=10, client="audial-live/app")
    c.connect()
    yield c
    c.close()


def _record(agent, *calls, action="a-1"):
    assert agent.call("undo.begin", action=action) == {"action": action}
    for op, args in calls:
        agent.call(op, **args)
    return agent.call("undo.end", action=action)


def _notes(n, step=0.25):
    return [MidiNoteSpecification(pitch=36 + j % 48, start_time=(j % 64) * step, duration=step, velocity=100)
            for j in range(n)]


def test_setting_volume_records_one_raw_before_and_after(stack, agent):
    _set(stack)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5}}))
    assert out == {"units": 1, "untracked": 0, "changes": [
        {"unit": "track", "at": {"track": BASS}, "kind": "set", "path": "mixer_device.volume.value",
         "before": 0.85, "after": 0.5},
    ]}


def test_replacing_notes_records_the_clips_notes(stack, agent):
    _set(stack)
    slot = stack.song.tracks[0].clip_slots[0]
    slot.create_clip(4.0)
    slot.clip.add_new_notes([MidiNoteSpecification(36, 0.0, 0.5, 100), MidiNoteSpecification(38, 1.0, 0.5, 90)])
    clip = {"track": "Kick", "slot": 0}
    was = agent.call("notes.get", clip=clip)["notes"]
    out = _record(agent, ("notes.replace", {"clip": clip, "notes": [
        {"pitch": 42, "start": 0.5, "duration": 0.25, "velocity": 80, "probability": 0.5, "release_velocity": 30}]}))
    now = agent.call("notes.get", clip=clip)["notes"]
    assert out["changes"] == [{"unit": "clip", "at": {"track": KICK, "slot": 0}, "kind": "set", "path": "notes",
                               "before": was, "after": now}]  # every field notes.get returns
    assert now[0]["probability"] == 0.5 and now[0]["release_velocity"] == 30


def test_creating_a_clip_records_it_as_created(stack, agent):
    _set(stack)
    out = _record(agent, ("clip.create", {"track": "Lead", "slot": 2, "length": 8.0, "name": "Hook",
                                          "notes": [[60, 0.0, 1.0, 100]]}))
    (ch,) = out["changes"]
    assert (ch["unit"], ch["at"], ch["kind"], ch["path"], ch["before"]) == (
        "clip", {"track": LEAD, "slot": 2}, "created", "", None)
    assert ch["after"]["name"] == "Hook" and ch["after"]["length"] == 8.0 and ch["after"]["is_midi_clip"] is True
    assert [(n["pitch"], n["start"], n["duration"]) for n in ch["after"]["notes"]] == [(60, 0.0, 1.0)]
    # in the arrangement it is found by where it starts and its name
    out = _record(agent, ("clip.create", {"track": "Lead", "start": 16.0, "length": 4.0, "name": "Fill"}), action="a-2")
    (ch,) = out["changes"]
    assert (ch["at"], ch["kind"]) == ({"track": LEAD, "arr": {"start": 16.0, "name": "Fill"}}, "created")


def test_a_clip_setting_records_only_what_was_set(stack, agent):
    _set(stack)
    stack.song.tracks[0].clip_slots[1].create_clip(4.0)
    out = _record(agent, ("clip.set", {"clip": {"track": "Kick", "slot": 1}, "props": {"loop_end": 2.0}}))
    assert out["changes"] == [{"unit": "clip", "at": {"track": KICK, "slot": 1}, "kind": "set", "path": "loop_end",
                               "before": 4.0, "after": 2.0}]  # not the length and end that follow from it


def test_deleting_a_clip_records_the_whole_clip(stack, agent):
    _set(stack)
    c = stack.song.tracks[1].create_midi_clip(8.0, 4.0)
    c.name = "Riff"
    c.add_new_notes(_notes(3))
    out = _record(agent, ("clip.delete", {"clip": {"track": "Bass", "at": 9.0}}))
    (ch,) = out["changes"]
    assert (ch["unit"], ch["at"], ch["kind"], ch["after"]) == (
        "clip", {"track": BASS, "arr": {"start": 8.0, "name": "Riff"}}, "deleted", None)
    assert ch["before"]["length"] == 4.0 and len(ch["before"]["notes"]) == 3


def test_an_arrangement_edit_records_the_clips_it_landed_on(stack, agent, tmp_path):
    stack.song.create_audio_track(-1).name = "Vox"
    old = stack.song.tracks[0].create_audio_clip(write_wav(str(tmp_path / "old.wav"), seconds=4.0), 0.0)
    old.name = "Old"
    end_was = old.end_time
    out = _record(agent, ("audio.import", {"track": "Vox", "file": write_wav(str(tmp_path / "new.wav"), seconds=2.0),
                                           "position": 4.0}))
    vox = {"index": 0, "name": "Vox", "kind": "audio"}
    assert old.end_time == 4.0  # Live cut the old clip's tail where the new one landed
    trimmed = [c for c in out["changes"] if c["kind"] == "set"]
    assert trimmed == [{"unit": "clip", "at": {"track": vox, "arr": {"start": 0.0, "name": "Old"}}, "kind": "set",
                        "path": "end_time", "before": end_was, "after": 4.0}]  # though nobody named it
    (made,) = [c for c in out["changes"] if c["kind"] == "created"]
    assert made["at"] == {"track": vox, "arr": {"start": 4.0, "name": ""}}
    assert made["after"]["warp_markers"][0] == {"beat": 0.0, "sample": 0.0} and made["after"]["file_path"]


def test_editing_arrangement_time_reads_every_track(stack, agent):
    _set(stack)
    stack.song.tracks[0].create_midi_clip(0.0, 4.0).name = "A"
    b = stack.song.tracks[2].create_midi_clip(8.0, 4.0)
    b.name = "B"
    b.add_new_notes(_notes(2))
    out = _record(agent, ("arrangement.time", {"action": "delete", "start": 0.0, "length": 4.0}))  # names no track
    assert [(c["kind"], c["at"]) for c in out["changes"]] == [
        ("deleted", {"track": KICK, "arr": {"start": 0.0, "name": "A"}}),
        ("created", {"track": LEAD, "arr": {"start": 4.0, "name": "B"}}),  # Live moves a clip by copying it
        ("deleted", {"track": LEAD, "arr": {"start": 8.0, "name": "B"}}),
    ]
    assert len(out["changes"][1]["after"]["notes"]) == 2


def test_device_params_record_the_device_path(stack, agent):
    _set(stack)
    inner = Device("Auto Filter", params=[DeviceParameter("Frequency", 0.3)])
    stack.song.tracks[1].devices.append(Device("Instrument Rack", chains=[Chain("Chain 1", [Device("Operator"), inner])]))
    target = {"param": {"device": {"device": {"track": "Bass", "index": 0}, "chain": 0, "index": 1}, "name": "Frequency"}}
    out = _record(agent, ("param.set", {"target": target, "value": 0.7}))
    assert out["changes"] == [{"unit": "devices", "at": {"track": BASS, "device": [0, 0, 1]}, "kind": "set",
                               "path": "parameters[1].value", "before": 0.3, "after": 0.7,
                               "names": ["Instrument Rack", "Chain 1", "Auto Filter"], "param": "Frequency"}]
    # a device added to the track comes back whole, raw values included
    out = _record(agent, ("lom.call", {"target": {"track": "Bass"}, "method": "insert_device", "args": ["Reverb"]}),
                  action="a-2")
    (ch,) = out["changes"]
    assert (ch["unit"], ch["at"], ch["kind"], ch["names"]) == ("devices", {"track": BASS, "device": [1]}, "created",
                                                               ["Reverb"])
    assert ch["after"]["parameters"] == [{"name": "Device On", "value": 1.0}] and ch["after"]["chains"] == []


def test_a_device_added_then_turned_off_in_one_call_is_one_created_device(stack, agent):
    _set(stack)
    out = _record(agent, ("lom.call", {"target": {"track": "Bass"}, "method": "insert_device", "args": ["Reverb"]}),
                  ("device.toggle", {"device": {"track": "Bass", "index": 0}, "state": "off"}))
    (ch,) = out["changes"]  # read after it was added, the device still counts as this call's own
    assert (ch["kind"], ch["at"], ch["after"]["parameters"]) == (
        "created", {"track": BASS, "device": [0]}, [{"name": "Device On", "value": 0.0}])


def _bass_with_eq_and_comp(stack):
    t = stack.song.tracks[1]
    t.devices.append(Device("EQ", params=[DeviceParameter("Gain", 0.2)]))
    t.devices.append(Device("Comp", params=[DeviceParameter("Ratio", 0.4)]))
    return {"param": {"device": {"track": "Bass", "index": 0}, "name": "Ratio"}}  # Comp, once EQ has gone


def _kinds(out):
    return [(c["unit"], c["kind"], c.get("names")) for c in out["changes"]]


def test_a_device_deleted_between_reading_the_track_and_its_devices_is_recorded(stack, agent):
    _set(stack)
    ratio = _bass_with_eq_and_comp(stack)
    agent.call("undo.begin", action="a-1")
    agent.call("track.set", track="Bass", props={"mute": True})  # the track (and its devices) read
    with stack.lock:
        stack.song.tracks[1].delete_device(0)  # by the user meanwhile (Assist's own delete keeps it: ops_keep)
    agent.call("param.set", target=ratio, value=0.9)
    out = agent.call("undo.end", action="a-1")
    assert _kinds(out) == [("track", "set", None), ("devices", "set", ["Comp"]), ("devices", "deleted", ["EQ"])]
    assert (out["changes"][1]["at"], out["changes"][1]["before"], out["changes"][1]["after"]) == (
        {"track": BASS, "device": [0]}, 0.4, 0.9)
    gone = out["changes"][2]
    assert (gone["at"], gone["before"]["parameters"]) == (  # where it was
        {"track": BASS, "device": [0]}, [{"name": "Device On", "value": 1.0}, {"name": "Gain", "value": 0.2}])


def test_devices_read_before_their_track_stay_the_before(stack, agent):
    _set(stack)
    t = stack.song.tracks[1]
    _bass_with_eq_and_comp(stack)
    comp = {"$obj": stack.core.ctx.reg.ref(t.devices[1])}  # by id: the track isn't resolved
    agent.call("undo.begin", action="a-1")
    agent.call("param.set", target={"param": {"device": comp, "name": "Ratio"}}, value=0.9)
    with stack.lock:
        t.delete_device(0)  # EQ, by the user (Assist's own delete keeps it: ops_keep)
    agent.call("track.set", track="Bass", props={"mute": True})  # the track read, without EQ now
    out = agent.call("undo.end", action="a-1")
    assert _kinds(out) == [("devices", "set", ["Comp"]), ("devices", "deleted", ["EQ"]), ("track", "set", None)]
    assert [d.name for d in t.devices] == ["Comp"]


def test_a_write_that_resolves_nothing_is_counted_as_untracked(stack, agent):
    _set(stack)
    with stack.lock:
        stack.song.tracks[2].arm = True  # by the user: the action doesn't read Lead
    agent.call("undo.begin", action="a-1")
    agent.call("transport.play_range", start=0.0, end=0.25, record=True)  # it records takes on what is armed
    with pytest.raises(LiveError):
        agent.call("track.set", track="Nobody", props={"mute": True})  # refused: it changed nothing
    agent.call("track.set", track="Kick", props={"mute": True})
    agent.call("browser.cache_clear")  # bookkeeping, not a change
    out = agent.call("undo.end", action="a-1")
    assert out["untracked"] == 1 and _kinds(out) == [("track", "set", None)]  # what it recorded isn't in the record


def test_recording_only_onto_tracks_the_action_reads_is_tracked(stack, agent):
    """An export arms only its own tracks (and ones it disarmed): their takes are read with them, so nothing is
    missing from the record."""
    _set(stack)
    agent.call("undo.begin", action="a-1")
    agent.call("track.set", track="Kick", props={"arm": True})  # read with it
    agent.call("track.create", kind="audio", name="Rec")  # made in the action
    with stack.lock:
        stack.song.tracks[-1].arm = True
    agent.call("transport.play_range", start=0.0, end=0.25, record=True)
    assert agent.call("undo.end", action="a-1")["untracked"] == 0
    # Nothing armed at all: nothing can be recorded anywhere.
    with stack.lock:
        for t in stack.song.tracks:
            t.arm = False
    agent.call("undo.begin", action="a-2")
    agent.call("transport.play_range", start=0.0, end=0.25, record=True)
    assert agent.call("undo.end", action="a-2")["untracked"] == 0


def test_a_group_deleted_with_its_tracks_records_them_as_gone_unread(stack, agent):
    _set(stack)
    g = stack.song.create_group_for_test(3, "Group", ["midi", "audio"])
    kids = [t.name for t in stack.song.tracks[4:6]]
    agent.call("undo.begin", action="a-1")
    agent.call("track.set", track="Group", props={"mute": False})  # resolves the group, not what is in it
    with stack.lock:
        stack.song.delete_track(3)  # by the user (Assist's own delete keeps them all: ops_keep)
    out = agent.call("undo.end", action="a-1")
    assert [(c["unit"], c["kind"], c["at"]) for c in out["changes"]] == [
        ("track", "deleted", {"track": {"index": 3, "name": "Group", "kind": "group"}}),
        ("track", "deleted", {"track": {"index": 4, "name": kids[0], "kind": "midi"}}),
        ("track", "deleted", {"track": {"index": 5, "name": kids[1], "kind": "audio"}}),
    ]
    assert out["changes"][0]["before"]["name"] == "Group" and g.deleted
    assert [c["before"] for c in out["changes"][1:]] == [{"unknown": True, "name": n} for n in kids]


def test_a_scene_gone_unread_is_recorded_as_unknown(stack, agent):
    _set(stack)
    stack.song.scenes[2].name = "Chorus"
    agent.call("undo.begin", action="a-1")
    agent.call("track.set", track="Kick", props={"mute": True})
    with stack.lock:
        stack.song.delete_scene(2)  # nothing that wrote resolved the song
    out = agent.call("undo.end", action="a-1")
    assert out["changes"][-1] == {"unit": "song", "at": None, "kind": "deleted", "path": "scenes[2]",
                                  "before": {"unknown": True, "name": "Chorus"}, "after": None}
    # once the song was read, a scene it removes comes back in full
    out = _record(agent, ("lom.call", {"target": "song", "method": "delete_scene", "args": [0]}), action="a-2")
    (ch,) = [c for c in out["changes"] if c["unit"] == "song"]
    assert (ch["path"], ch["before"]) == ("scenes[0]", {"name": "", "color": 0, "tempo": -1.0})


def test_a_parameter_is_placed_by_its_parents(stack, monkeypatch):
    _set(stack)
    rack = Device("Instrument Rack", chains=[Chain("Chain 1", [Device("Operator", params=[DeviceParameter("A", 0.1)])])])
    bass = stack.song.tracks[1]
    bass.devices.append(rack)

    def no_search(ctx, x):
        raise AssertionError("searched for %r" % (x,))

    monkeypatch.setattr(ops_undo, "_search", no_search)
    ctx = stack.core.ctx
    op = rack.chains[0].devices[0]
    assert ops_undo._place(ctx, op.parameters[1]) == [("devices", bass)]
    assert ops_undo._place(ctx, rack.chains[0].mixer_device.volume) == [("devices", bass)]
    assert ops_undo._place(ctx, bass.mixer_device.panning) == [("track", bass)]
    assert ops_undo._place(ctx, stack.song.scenes[0]) == [("song",)]


def test_slow_capture_is_logged(stack, agent, monkeypatch):
    _set(stack)
    lines = []
    monkeypatch.setattr(stack.core.ctx, "log", lines.append)
    monkeypatch.setattr(ops_undo, "SLOW_S", -1.0)
    _record(agent, ("track.set", {"track": "Bass", "props": {"mute": True}}))
    assert [x for x in lines if x.startswith("Audial: undo: action a-1: reading 1 units took ")]


def test_a_song_level_call_captures_the_whole_set(stack, agent):
    _set(stack)
    out = _record(agent, ("lom.set", {"target": "song", "props": {"tracks[1].mute": True}}),  # only the song resolved
                  ("lom.call", {"target": "song", "method": "duplicate_scene", "args": [0]}))
    assert out["units"] == 1 + 4  # the song and every track, devices included (3 tracks and the master)
    assert out["changes"] == [
        {"unit": "song", "at": None, "kind": "created", "path": "scenes[1]", "before": None,
         "after": {"name": "", "color": 0, "tempo": -1.0}},
        {"unit": "track", "at": {"track": BASS}, "kind": "set", "path": "mute", "before": False, "after": True},
    ]


def test_making_tracks_tempo_and_locators_in_one_call_is_created_tracks_and_a_song_change(stack, agent):
    _set(stack)
    agent.call("undo.begin", action="a-1")
    agent.batch([
        {"op": "track.create", "args": {"kind": "audio", "name": "Drums"}},
        {"op": "track.create", "args": {"kind": "audio", "name": "Keys"}},
        {"op": "lom.set", "args": {"target": "song", "props": {"tempo": 98.0, "current_song_time": 16.0}}},
        {"op": "lom.call", "args": {"target": "song", "method": "set_or_delete_cue"}},
        {"op": "lom.set", "args": {"target": {"cue": 0}, "props": {"name": "Verse"}}},
    ])
    out = agent.call("undo.end", action="a-1")
    tracks = [c for c in out["changes"] if c["unit"] == "track"]
    assert [(c["kind"], c["at"]) for c in tracks] == [
        ("created", {"track": {"index": 3, "name": "Drums", "kind": "audio"}}),
        ("created", {"track": {"index": 4, "name": "Keys", "kind": "audio"}}),
    ]
    assert tracks[0]["before"] is None and tracks[0]["after"]["name"] == "Drums"
    assert tracks[0]["after"]["clips"] == [] and tracks[0]["after"]["devices"] == []
    assert tracks[0]["after"]["mixer_device.volume.value"] == 0.85
    assert [c for c in out["changes"] if c["unit"] != "track"] == [
        {"unit": "song", "at": None, "kind": "set", "path": "tempo", "before": 120.0, "after": 98.0},
        {"unit": "song", "at": None, "kind": "created", "path": "cue_points[0]", "before": None,
         "after": {"name": "Verse", "time": 16.0}},
    ]


def test_reads_capture_nothing(stack, agent):
    _set(stack)
    agent.call("undo.begin", action="a-1")
    agent.call("track.info", track="Kick")
    agent.call("lom.get", target={"track": "Bass"}, props=["name"])
    agent.call("set.snapshot")
    agent.call("param.get", target={"param": {"track": "Lead", "mixer": "volume"}})
    assert agent.call("undo.status") == {"open": "a-1", "units": 0}
    assert agent.call("undo.end", action="a-1") == {"changes": [], "units": 0, "untracked": 0}
    assert agent.call("undo.status") == {"open": None, "units": 0}


def test_only_the_apps_tool_server_may_begin(stack, agent):
    _set(stack)
    for name in ("audial-app", "audial-live"):
        c = LiveClient(stack.session, timeout_s=10, client=name)
        for op in ("undo.begin", "undo.end", "undo.status"):
            with pytest.raises(LiveError) as e:
                c.call(op, action="a-1")
            assert e.value.code == "FORBIDDEN"
        c.close()
    # while the tool server records, another client's writes aren't part of its action
    agent.call("undo.begin", action="a-1")
    stack.client.call("track.set", track="Kick", props={"mute": True})
    assert agent.call("undo.end", action="a-1") == {"changes": [], "units": 0, "untracked": 0}


def test_one_action_at_a_time(stack, agent):
    _set(stack)
    agent.call("undo.begin", action="a-1")
    assert agent.call("undo.begin", action="a-1") == {"action": "a-1", "already": True}
    other = LiveClient(stack.session, timeout_s=10, client="audial-live/app")
    for c in (agent, other):  # a second tool call while the first records doesn't run unrecorded
        with pytest.raises(LiveError) as e:
            c.call("undo.begin", action="a-2")
        assert e.value.code == "BUSY"
    with pytest.raises(LiveError) as e:
        agent.call("undo.end", action="a-2")
    assert e.value.code == "NO_ACTION"
    agent.close()  # its tool server quit mid-action: that never locks recording out
    deadline = time.monotonic() + 2.0
    while True:
        try:
            out = other.call("undo.begin", action="a-3")
            break
        except LiveError as e:
            if e.code != "BUSY" or time.monotonic() > deadline:
                raise
            time.sleep(0.01)  # until Live's next tick has seen the connection close
    assert out == {"action": "a-3", "dropped": "a-1"}
    other.call("track.set", track="Kick", props={"solo": True})
    assert [c["path"] for c in other.call("undo.end", action="a-3")["changes"]] == ["solo"]
    other.close()


def test_with_no_action_open_touch_behaves_as_before(stack, agent):
    _set(stack)
    agent.call("track.set", track="Bass", props={"mute": True})
    agent.call("param.set", target={"param": {"track": "Lead", "mixer": "volume"}}, value=0.5)
    agent.call("lom.set", target="song", props={"tracks[0].solo": True})  # touch_all
    assert stack.core.ctx.cache.get("undo", {"open": None})["open"] is None
    assert agent.call("undo.status") == {"open": None, "units": 0}


def test_recording_leaves_the_mirror_and_turns_as_they_were(stack, agent):
    _set(stack)
    app = LiveClient(stack.session, timeout_s=10, client="audial-app")
    app.call("turn.config", auto=True)
    app.call("mirror.mark")
    agent.call("undo.begin", action="a-1")
    assert app.call("turn.status")["open"] is None  # begin and end never open a Live undo turn themselves
    agent.call("track.set", track="Bass", props={"mute": True})
    agent.call("undo.end", action="a-1")
    agent.call("undo.begin", action="a-2")
    stack.song.tracks[0].solo = True  # the producer, by hand, while the next tool call records
    agent.call("undo.end", action="a-2")
    app.call("turn.end")
    kick = "#%d" % stack.core.ctx.reg.ref(stack.song.tracks[0])
    assert app.call("mirror.turn_end")["during"] == ['Track %s "Kick": soloed' % kick]  # not folded into "all"
    app.close()


def test_capture_stays_inside_its_budget():
    live, song, app = make_live()
    t = song.create_midi_track(-1)
    for i in range(64):
        t.create_midi_clip(i * 16.0, 16.0).add_new_notes(_notes(500))
    t.devices.append(Device("Operator", params=[DeviceParameter("P%d" % k, 0.5) for k in range(120)]))
    ctx = lom.Ctx(lambda: song, lambda: app, live=live)
    t0 = time.perf_counter()
    state = ops_undo.track_state(ctx, t)
    took = time.perf_counter() - t0
    assert sum(len(s["notes"]) for _k, _i, s in state["clips"]) == 64 * 500
    assert len(state["tree"][0]["parameters"]) == 121  # the device tree, raw values included
    assert took < 0.15, "capturing the track took %.3f s" % took
