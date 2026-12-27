"""Undo apply: the app puts one action's Live changes back from what ops_undo recorded, finding each thing again by
where it is and what it is called (never by refs, so it works after Live restarts), or says what changed since."""
import json
import threading
import time

import fake_live
import pytest
from fake_live import Device, DeviceParameter, MidiNoteSpecification, PluginDevice, write_wav

from audial_live.client import LiveClient, LiveError
from audial_live.remote_script.Audial import ops_keep, ops_undo, ops_undo_apply

KICK = {"index": 0, "name": "Kick", "kind": "midi"}
BASS = {"index": 1, "name": "Bass", "kind": "midi"}
LEAD = {"index": 2, "name": "Lead", "kind": "midi"}


def _set(stack, names=("Kick", "Bass", "Lead")):
    for name in names:
        stack.song.create_midi_track(-1).name = name


@pytest.fixture
def agent(stack):
    """The MCP server the app launched: the client whose writes are recorded."""
    c = LiveClient(stack.session, timeout_s=10, client="audial-live/app")
    c.connect()
    yield c
    c.close()


@pytest.fixture
def app(stack):
    """The Audial Assist app's own connection: the only one that may undo."""
    c = LiveClient(stack.session, timeout_s=10, client="audial-app")
    c.connect()
    yield c
    c.close()


def _record(agent, *calls, action="a-1"):
    agent.call("undo.begin", action=action)
    for op, args in calls:
        agent.call(op, **args)
    return agent.call("undo.end", action=action)


def _apply(app, changes, force=False):
    res = app.call("undo.apply", changes=changes, force=force)
    assert res["ok"] is True
    return res


def _conflicts(app, changes, force=False):
    with pytest.raises(LiveError) as e:
        app.call("undo.apply", changes=changes, force=force)
    assert e.value.code == "CHANGED", e.value.message
    return e.value.data["conflicts"]


def _restart(stack):
    """Live and the Remote Script start again: no refs, nothing remembered, and every object is new to the script."""
    with stack.lock:
        core = stack.core
        core.ctx.reg.clear()
        core.ctx.cache.clear()
        for t in list(stack.song.tracks) + list(stack.song.return_tracks) + [stack.song.master_track]:
            for x in [t] + list(t.devices) + list(t.clip_slots) + list(t.arrangement_clips) + [
                    s.clip for s in t.clip_slots if s.clip is not None]:
                x._live_ptr = next(fake_live._ptr)


def _volumes(stack):
    return [t.mixer_device.volume.value for t in stack.song.tracks]


def _mark(obj, key="audial.kept"):
    raw = obj.get_data(key, None)
    return json.loads(raw) if raw else None


# ---- finding things again ---------------------------------------------------------------------------------------------

def test_undo_a_volume_change_after_live_restarted(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5}}))
    _restart(stack)
    res = _apply(app, out["changes"])
    assert _volumes(stack) == [0.85, 0.85, 0.85]
    assert res["changes"] == [{"unit": "track", "at": {"track": BASS}, "kind": "set",
                               "path": "mixer_device.volume.value", "before": 0.5, "after": 0.85}]


def test_undo_after_reorder_finds_the_track_by_name(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5}}))
    _restart(stack)
    bass = stack.song.tracks[1]
    with stack.lock:  # the user drags Bass to the end: Lead is the second track now
        stack.song.tracks.remove(bass)
        stack.song.tracks.append(bass)
    _apply(app, out["changes"])
    assert [t.name for t in stack.song.tracks] == ["Kick", "Lead", "Bass"] and _volumes(stack) == [0.85, 0.85, 0.85]


def test_two_tracks_with_that_name_is_a_conflict(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5}}))
    kick, bass = stack.song.tracks[0], stack.song.tracks[1]
    with stack.lock:
        stack.song.tracks.remove(bass)
        stack.song.tracks.append(bass)
        kick.name = "Bass"  # now two tracks are called Bass, and neither is where it was
    for force in (False, True):  # Undo anyway can't pick one either
        (c,) = _conflicts(app, out["changes"], force=force)
        assert c["forceable"] is False and "2 tracks are named 'Bass'" in c["why"], c
    assert _volumes(stack) == [0.85, 0.85, 0.5]
    with stack.lock:
        kick.name = "Kick"
        bass.name = "Sub"  # renamed: it isn't found at all
    (c,) = _conflicts(app, out["changes"], force=True)
    assert c["forceable"] is False and "can't find the track 'Bass'" in c["why"], c


def test_a_change_made_since_is_a_conflict_naming_the_path(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5}}))
    with stack.lock:
        stack.song.tracks[1].mixer_device.volume.value = 0.3  # the user's own change since
    (c,) = _conflicts(app, out["changes"])
    assert c["path"] == "mixer_device.volume.value" and c["forceable"] is True
    assert c["what"] == "Bass: volume" and c["why"] == "it's 0.3 now, not 0.5 as Assist left it"
    assert _volumes(stack) == [0.85, 0.3, 0.85]  # nothing was undone


def test_force_applies_and_returns_its_own_changes(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5}}))
    with stack.lock:
        stack.song.tracks[1].mixer_device.volume.value = 0.3
    res = _apply(app, out["changes"], force=True)
    assert _volumes(stack) == [0.85, 0.85, 0.85]
    assert res["changes"] == [{"unit": "track", "at": {"track": BASS}, "kind": "set",
                               "path": "mixer_device.volume.value", "before": 0.3, "after": 0.85}]


def test_only_the_app_may_undo(stack, agent, app):
    _set(stack)
    for c in (agent, stack.client):
        for op, args in (("undo.apply", {"changes": []}), ("undo.kept", {}), ("undo.purge_kept", {"items": []})):
            with pytest.raises(LiveError) as e:
                c.call(op, **args)
            assert e.value.code == "FORBIDDEN"
    assert app.call("undo.apply", changes=[]) == {"ok": True, "changes": []}


def test_refused_while_a_turn_is_open(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5}}))
    app.call("turn.begin")
    with pytest.raises(LiveError) as e:
        app.call("undo.apply", changes=out["changes"])
    assert e.value.code == "TURN_OPEN"
    app.call("turn.end")
    assert _volumes(stack) == [0.85, 0.5, 0.85]
    agent.call("undo.begin", action="a-2")  # and while a tool call records its own changes
    with pytest.raises(LiveError) as e:
        app.call("undo.apply", changes=out["changes"])
    assert e.value.code == "BUSY"
    agent.call("undo.end", action="a-2")
    _apply(app, out["changes"])
    assert _volumes(stack) == [0.85, 0.85, 0.85]


def test_undo_is_one_live_undo_step(stack, agent, app):
    _set(stack)
    stack.song.tracks[0].clip_slots[0].create_clip(4.0)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5, "mute": True}}),
                  ("lom.set", {"target": "song", "props": {"tempo": 128.0}}),
                  ("clip.set", {"clip": {"track": "Kick", "slot": 0}, "props": {"name": "Beat", "loop_end": 2.0}}))
    song = stack.song
    steps, log = song.undo_count, len(song.undo_log)
    _apply(app, out["changes"])
    assert song.tempo == 120.0 and not song.tracks[1].mute and song.tracks[0].clip_slots[0].clip.loop_end == 4.0
    assert song.undo_count == steps + 1 and song.undo_log[log:] == ["begin", "end"]


def test_undoing_the_undo_restores_the_after_state(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5, "mute": True}}),
                  ("clip.create", {"track": "Lead", "slot": 1, "length": 4.0, "name": "Hook",
                                   "notes": [[60, 0.0, 1.0, 100], [64, 1.0, 0.5, 90]]}))
    lead = stack.song.tracks[2]
    undo = _apply(app, out["changes"])
    assert not lead.clip_slots[1].has_clip and _volumes(stack) == [0.85, 0.85, 0.85]
    redo = _apply(app, undo["changes"])  # the undo's own changes, applied in turn
    bass, hook = stack.song.tracks[1], lead.clip_slots[1].clip
    assert bass.mute and bass.mixer_device.volume.value == 0.5
    assert hook.name == "Hook" and [(n.pitch, n.start_time, n.duration, n.velocity) for n in hook._notes] == [
        (60, 0.0, 1.0, 100), (64, 1.0, 0.5, 90)]
    _apply(app, redo["changes"])  # and that can be undone again
    assert not lead.clip_slots[1].has_clip and not bass.mute


# ---- what was made, what went, what moved ---------------------------------------------------------------------------

def test_undoing_a_created_clip_removes_it(stack, agent, app):
    _set(stack)
    lead = stack.song.tracks[2]
    out = _record(agent, ("clip.create", {"track": "Lead", "slot": 2, "length": 8.0, "name": "Hook",
                                          "notes": [[60, 0.0, 1.0, 100]]}),
                  ("clip.create", {"track": "Lead", "start": 16.0, "length": 4.0, "name": "Fill"}))
    res = _apply(app, out["changes"])
    assert not lead.clip_slots[2].has_clip and list(lead.arrangement_clips) == []
    assert [(c["kind"], c["at"], c["before"]["name"]) for c in res["changes"]] == [
        ("deleted", {"track": LEAD, "slot": 2}, "Hook"), ("deleted", {"track": LEAD, "arr": {"start": 16.0,
                                                                                            "name": "Fill"}}, "Fill")]


def test_a_changed_clip_assist_made_is_a_conflict(stack, agent, app):
    _set(stack)
    lead = stack.song.tracks[2]
    out = _record(agent, ("clip.create", {"track": "Lead", "slot": 0, "length": 4.0, "name": "Hook"}))
    with stack.lock:
        lead.clip_slots[0].clip.add_new_notes([MidiNoteSpecification(62, 0.0, 1.0)])  # the user adds a note
    (c,) = _conflicts(app, out["changes"])
    assert c["forceable"] is True and c["what"] == "Lead: clip 'Hook'" and "changed since" in c["why"]
    res = _apply(app, out["changes"], force=True)  # removed anyway: its undo can make it again, note and all
    assert not lead.clip_slots[0].has_clip
    _apply(app, res["changes"])
    assert [n.pitch for n in lead.clip_slots[0].clip._notes] == [62]


def test_notes_are_compared_by_what_they_are_not_their_ids(stack, agent, app):
    _set(stack)
    lead = stack.song.tracks[2]
    out = _record(agent, ("clip.create", {"track": "Lead", "slot": 0, "length": 4.0,
                                          "notes": [[60, 0.0, 1.0, 100], [64, 1.0, 1.0, 90]]}))
    ids = sorted(n["id"] for n in out["changes"][0]["after"]["notes"])
    undo = _apply(app, out["changes"])
    _apply(app, undo["changes"])  # made again: Live gives the notes new ids
    assert sorted(n.note_id for n in lead.clip_slots[0].clip._notes) != ids
    _apply(app, out["changes"])  # still the clip Assist made: the same notes
    assert not lead.clip_slots[0].has_clip


def test_a_deleted_clip_is_made_again(stack, agent, app):
    _set(stack)
    kick, bass = stack.song.tracks[0], stack.song.tracks[1]
    kick.clip_slots[1].create_clip(4.0)
    beat = kick.clip_slots[1].clip
    beat.name, beat.loop_end, beat.color = "Beat", 2.0, 0x123456
    beat.add_new_notes([MidiNoteSpecification(36, 0.0, 0.5, 100, probability=0.5)])
    riff = bass.create_midi_clip(8.0, 4.0)
    riff.name = "Riff"
    riff.add_new_notes([MidiNoteSpecification(40, 1.0, 1.0, 80)])
    out = _record(agent, ("clip.delete", {"clip": {"track": "Kick", "slot": 1}}),
                  ("clip.delete", {"clip": {"track": "Bass", "at": 9.0}}))
    assert not kick.clip_slots[1].has_clip and list(bass.arrangement_clips) == []
    res = _apply(app, out["changes"])
    c = kick.clip_slots[1].clip
    assert (c.name, c.loop_end, c.color) == ("Beat", 2.0, 0x123456)
    assert [(n.pitch, n.start_time, n.duration, n.probability) for n in c._notes] == [(36, 0.0, 0.5, 0.5)]
    (r,) = bass.arrangement_clips
    assert (r.name, r.start_time, r.end_time) == ("Riff", 8.0, 12.0) and [n.pitch for n in r._notes] == [40]
    assert [c["kind"] for c in res["changes"]] == ["created", "created"]


def test_a_clip_that_landed_on_others_edges_goes_and_comes_back(stack, agent, app):
    _set(stack)
    lead = stack.song.tracks[2]
    lead.create_midi_clip(0.0, 8.0).name = "A"
    b = lead.create_midi_clip(8.0, 8.0)
    b.name, b.looping = "B", False

    def clips():
        return [(c.name, c.start_time, c.end_time, c.start_marker) for c in lead.arrangement_clips]
    out = _record(agent, ("clip.duplicate", {"clip": {"track": "Lead", "at": 0.0},
                                             "to": {"track": "Lead", "arrangement": 6.0}}))
    after = clips()
    assert after[2] == ("B", 14.0, 16.0, 6.0)  # Live trimmed B's head
    res = _apply(app, out["changes"])  # B goes back to where it started: Live can't move a clip's start
    assert clips() == [("A", 0.0, 8.0, 0.0), ("B", 8.0, 16.0, 0.0)]
    redo = _apply(app, res["changes"])  # the copy lands on the edges of clips the redo sets back, as it did
    assert clips() == after
    _apply(app, redo["changes"])
    assert clips() == [("A", 0.0, 8.0, 0.0), ("B", 8.0, 16.0, 0.0)]


def test_a_looping_clip_gets_its_end_back(stack, agent, app, tmp_path):
    vox = stack.song.create_audio_track(-1)
    vox.name = "Vox"
    a = vox.create_audio_clip(write_wav(str(tmp_path / "a.wav"), seconds=2.0), 0.0)
    b = vox.create_audio_clip(write_wav(str(tmp_path / "b.wav"), seconds=2.0), 16.0)
    a.name, b.name = "A", "B"

    def clips():
        return [(c.name, c.start_time, c.end_time) for c in vox.arrangement_clips]
    before = clips()
    assert before == [("A", 0.0, 4.0), ("B", 16.0, 20.0)]
    out = _record(agent, ("clip.move", {"clip": {"track": "Vox", "at": 16.0}, "to": 2.0}))
    after = clips()
    assert after == [("A", 0.0, 2.0), ("B", 2.0, 6.0)]  # B landed on A's tail: Live cut A short
    res = _apply(app, out["changes"])  # Live's API can't lengthen a looping clip: a copy of it is a loop long
    assert clips() == before
    assert [(c["kind"], c["path"], c["before"], c["after"]) for c in res["changes"] if c["at"]["arr"]["name"] == "A"] == [
        ("set", "end_time", 2.0, 4.0)]  # A copied back in place is A's end, not a clip gone and one made
    redo = _apply(app, res["changes"])
    assert clips() == after
    _apply(app, redo["changes"])
    assert clips() == before


def test_a_place_taken_since_is_a_conflict_force_cant_override(stack, agent, app):
    _set(stack)
    kick = stack.song.tracks[0]
    kick.clip_slots[1].create_clip(4.0)
    out = _record(agent, ("clip.delete", {"clip": {"track": "Kick", "slot": 1}}))
    with stack.lock:
        kick.clip_slots[1].create_clip(2.0)  # the user's own clip in that slot now
    (c,) = _conflicts(app, out["changes"], force=True)
    assert c["forceable"] is False and "slot 2" in c["why"]
    assert kick.clip_slots[1].clip.length == 2.0


def test_a_moved_clip_goes_back_as_a_move(stack, agent, app):
    _set(stack)
    bass = stack.song.tracks[1]
    riff = bass.create_midi_clip(0.0, 4.0)
    riff.name = "Riff"
    env = riff.create_automation_envelope(bass.mixer_device.volume)  # automation Assist could never rebuild
    env.insert_step(0.0, 1.0, 0.5)
    out = _record(agent, ("clip.move", {"clip": {"track": "Bass", "at": 1.0}, "to": 8.0}))
    assert [c["kind"] for c in out["changes"]] == ["created", "deleted"]  # Live moves a clip by copying it
    _apply(app, out["changes"])
    (back,) = bass.arrangement_clips
    assert (back.name, back.start_time) == ("Riff", 0.0) and back.automation_envelope(bass.mixer_device.volume) is env
    out = _record(agent, ("clip.move", {"clip": {"track": "Bass", "at": 1.0}, "to": 4.0, "track": "Kick"}),
                  action="a-2")  # to another track
    _apply(app, out["changes"])
    assert list(stack.song.tracks[0].arrangement_clips) == [] and bass.arrangement_clips[0].start_time == 0.0
    assert bass.arrangement_clips[0].automation_envelope(bass.mixer_device.volume) is env


def test_a_moved_device_goes_back_as_a_move(stack, agent, app):
    _set(stack)
    bass, lead = stack.song.tracks[1], stack.song.tracks[2]
    eq, comp, rev = Device("EQ", kind=2), Device("Comp", kind=2), Device("Reverb", kind=2)
    bass.devices.extend([eq, comp, rev])
    out = _record(agent, ("lom.call", {"target": "song", "method": "move_device",
                                       "args": [{"device": {"track": "Bass", "index": 2}}, {"track": "Bass"}, 0]}))
    assert list(bass.devices) == [rev, eq, comp]
    _apply(app, out["changes"])
    assert list(bass.devices) == [eq, comp, rev]  # the same devices, not copies
    out = _record(agent, ("lom.call", {"target": "song", "method": "move_device",
                                       "args": [{"device": {"track": "Bass", "index": 1}}, {"track": "Lead"}, 0]}),
                  action="a-2")
    assert [c["kind"] for c in out["changes"]] == ["moved"] and list(lead.devices) == [comp]
    res = _apply(app, out["changes"])
    assert list(bass.devices) == [eq, comp, rev] and list(lead.devices) == []
    assert [(c["kind"], c["before"], c["after"]) for c in res["changes"]] == [
        ("moved", {"track": LEAD, "device": [0]}, {"track": BASS, "device": [1]})]


def test_a_created_track_goes_unless_it_changed_since(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.create", {"kind": "midi", "name": "Pad"}))
    res = _apply(app, out["changes"])
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"]
    ((kind, at, name),) = [(c["kind"], c["at"], c["before"]["name"]) for c in res["changes"]]
    assert (kind, at, name) == ("deleted", {"track": {"index": 3, "name": "Pad", "kind": "midi"}}, "Pad")
    _apply(app, res["changes"])  # made again (it holds no devices)
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead", "Pad"]


def test_a_changed_created_track_is_kept_not_deleted(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.create", {"kind": "midi", "name": "Pad"}))
    pad = stack.song.tracks[3]
    with stack.lock:
        pad.devices.append(PluginDevice("Serum 2", state="the user's patch"))  # the user works on it
    (c,) = _conflicts(app, out["changes"])
    assert c["forceable"] is True and c["what"] == "Pad" and "changed since" in c["why"]
    res = _apply(app, out["changes"], force=True)
    assert pad in list(stack.song.tracks) and not pad.deleted and pad.mute and pad.devices[0]._state == "the user's patch"
    mark = ops_keep.is_kept(pad)
    assert [(c["kind"], c["after"]["kept"]) for c in res["changes"]] == [("kept", mark)]
    _apply(app, res["changes"])  # Redo: back as it was
    assert ops_keep.is_kept(pad) is None and not pad.mute


def test_a_changed_created_device_is_switched_off_not_deleted(stack, agent, app):
    _set(stack)
    bass = stack.song.tracks[1]
    out = _record(agent, ("lom.call", {"target": {"track": "Bass"}, "method": "insert_device", "args": ["Reverb"]}))
    rev = bass.devices[0]
    with stack.lock:
        rev.parameters.append(DeviceParameter("Decay", 0.5))  # it is different now
    (c,) = _conflicts(app, out["changes"])
    assert c["what"] == "Reverb on Bass" and c["forceable"] is True
    _apply(app, out["changes"], force=True)
    assert list(bass.devices) == [rev] and rev.parameters[0].value == 0.0
    assert [x["names"] for x in ops_keep.kept_devices(bass)] == [["Reverb"]]
    out = _record(agent, ("lom.call", {"target": {"track": "Bass"}, "method": "insert_device", "args": ["Delay"]}),
                  action="a-2")
    _apply(app, out["changes"])  # unchanged since: deleted for real
    assert list(bass.devices) == [rev]


def test_a_track_gone_unread_is_a_conflict_force_cant_override(stack, agent, app):
    _set(stack)
    agent.call("undo.begin", action="a-1")
    agent.call("track.set", track="Kick", props={"mute": True})
    with stack.lock:
        stack.song.delete_track(1)  # Bass, by the user, before anything read it
    out = agent.call("undo.end", action="a-1")
    assert [c["kind"] for c in out["changes"]] == ["set", "deleted"]
    for force in (False, True):
        conflicts = _conflicts(app, out["changes"], force=force)
        assert conflicts == [{"what": "Bass", "why": "Assist didn't record Bass before it went, so it can't put it "
                                                      "back.", "forceable": False}]
    assert stack.song.tracks[0].mute  # nothing was undone


# ---- what Assist kept -------------------------------------------------------------------------------------------------

def test_undoing_a_kept_track_brings_it_back_exactly(stack, agent, app):
    _set(stack)
    bass = stack.song.tracks[1]
    plug = PluginDevice("Serum 2", state="patch 42")
    bass.devices.append(plug)
    bass.solo = bass.arm = True
    out = _record(agent, ("track.delete", {"track": "Bass"}))
    assert bass.mute and ops_keep.is_kept(bass) is not None
    _restart(stack)
    res = _apply(app, out["changes"])
    assert list(stack.song.tracks)[1] is bass and not bass.deleted
    assert (bass.mute, bass.solo, bass.arm, bass.view.is_collapsed) == (False, True, True, False)
    assert ops_keep.is_kept(bass) is None and bass.devices[0] is plug and plug._state == "patch 42"
    assert agent.call("track.info", track="Bass")["name"] == "Bass"  # its name finds it again
    (ch,) = res["changes"]
    assert (ch["kind"], ch["before"]["kept"], "kept" in ch["after"]) == ("kept", out["changes"][0]["after"]["kept"],
                                                                         False)
    _apply(app, res["changes"])  # Redo keeps it again
    assert bass.mute and not bass.solo and ops_keep.is_kept(bass) == out["changes"][0]["after"]["kept"]


def test_a_kept_device_comes_back_on(stack, agent, app):
    _set(stack)
    bass = stack.song.tracks[1]
    rev = Device("Reverb", kind=2, params=[DeviceParameter("Decay", 0.5)])
    bass.devices.extend([Device("Operator"), rev])
    out = _record(agent, ("device.delete", {"device": {"track": "Bass", "index": 1}}))
    assert rev.parameters[0].value == 0.0 and len(ops_keep.kept_devices(bass)) == 1
    res = _apply(app, out["changes"])
    assert list(bass.devices)[1] is rev and rev.parameters[0].value == 1.0 and ops_keep.kept_devices(bass) == []
    _apply(app, res["changes"])  # Redo: switched off and listed again
    assert rev.parameters[0].value == 0.0 and [x["names"] for x in ops_keep.kept_devices(bass)] == [["Reverb"]]


def test_remove_for_good_deletes_what_assist_kept(stack, agent, app):
    _set(stack)
    kick, bass = stack.song.tracks[0], stack.song.tracks[1]
    kick.devices.append(Device("Reverb", kind=2))
    out = _record(agent, ("track.delete", {"track": "Bass"}), ("device.delete", {"device": {"track": "Kick", "index": 0}}))
    marks = [c["after"]["kept"] for c in out["changes"]]
    kept = app.call("undo.kept")
    assert kept == {"tracks": [{"track": BASS, "kept": marks[0]}],
                    "devices": [{"track": KICK, "device": [0], "names": ["Reverb"], "kept": marks[1]}]}
    agent.call("undo.begin", action="a-2")
    with pytest.raises(LiveError) as e:  # never while a tool call records
        app.call("undo.purge_kept", items=kept["tracks"] + kept["devices"])
    assert e.value.code == "BUSY"
    agent.call("undo.end", action="a-2")
    assert not bass.deleted and len(kick.devices) == 1
    steps = stack.song.undo_count
    res = app.call("undo.purge_kept", items=kept["tracks"] + kept["devices"])
    assert res["removed"] == kept["devices"] + kept["tracks"] and res["gone"] == []
    assert bass.deleted and [t.name for t in stack.song.tracks] == ["Kick", "Lead"] and list(kick.devices) == []
    assert stack.song.undo_count == steps + 1  # Live's own Undo still takes it back
    assert app.call("undo.kept") == {"tracks": [], "devices": []} and kick.get_data("audial.kept_devices", None) == "[]"
    res = app.call("undo.purge_kept", items=kept["tracks"])  # gone already
    assert res == {"removed": [], "gone": kept["tracks"]}
    conflicts = _conflicts(app, out["changes"], force=True)  # the action that kept them can't be undone now
    assert [c["forceable"] for c in conflicts] == [False, False]
    assert "can't find the track 'Bass'" in conflicts[0]["why"] and conflicts[1]["what"] == "Reverb on Kick"


def test_remove_for_good_never_takes_the_users_device_for_a_kept_one(stack, agent, app):
    _set(stack)
    kick = stack.song.tracks[0]
    kick.devices.append(Device("Reverb", kind=2))
    kept_one = kick.devices[0]
    _record(agent, ("device.delete", {"device": {"track": "Kick", "index": 0}}))
    kick.devices.insert(0, Device("EQ Eight", kind=2))  # the kept one moves along: found by its name, switched off
    item = app.call("undo.kept")["devices"][0]
    assert (item["device"], item["names"]) == ([1], ["Reverb"])
    kick.devices.remove(kept_one)  # the user deletes it, and has a Reverb of their own, switched on
    kick.devices.append(Device("Reverb", kind=2))
    mine = kick.devices[1]
    assert app.call("undo.kept")["devices"] == []
    assert app.call("undo.purge_kept", items=[item]) == {"removed": [], "gone": [item]}
    assert list(kick.devices)[1] is mine and kick.get_data("audial.kept_devices", None) == "[]"


# ---- the song, scenes and locators, routing ------------------------------------------------------------------------

def test_scenes_and_locators_go_back(stack, agent, app):
    _set(stack)
    song = stack.song
    n = len(song.scenes)
    out = _record(agent, ("lom.call", {"target": "song", "method": "create_scene", "args": [-1]}),
                  ("lom.set", {"target": "song.scenes[0]", "props": {"name": "Intro"}}),
                  ("lom.call", {"target": "song", "method": "set_or_delete_cue", "args": []}),
                  ("lom.set", {"target": "song", "props": {"tempo": 90.0}}))
    assert len(song.scenes) == n + 1 and len(song.cue_points) == 1
    res = _apply(app, out["changes"])
    assert len(song.scenes) == n and song.cue_points == [] and song.scenes[0].name == "" and song.tempo == 120.0
    _apply(app, res["changes"])  # and back
    assert len(song.scenes) == n + 1 and [c.time for c in song.cue_points] == [0.0] and song.scenes[0].name == "Intro"


def test_a_deleted_scene_comes_back_with_its_clips(stack, agent, app):
    _set(stack)
    song = stack.song
    lead = song.tracks[2]
    for j, name in ((1, "A"), (2, "B")):
        lead.clip_slots[j].create_clip(4.0)
        lead.clip_slots[j].clip.name = name
    b = lead.clip_slots[2].clip
    out = _record(agent, ("lom.call", {"target": "song", "method": "delete_scene", "args": [1]}))
    assert lead.clip_slots[1].clip is b  # the next scene moved up into slot 2's place
    res = _apply(app, out["changes"])  # the clip's slot is the scene's, made again: free
    assert [s.clip.name if s.has_clip else None for s in lead.clip_slots[:3]] == [None, "A", "B"]
    assert lead.clip_slots[2].clip is b
    _apply(app, res["changes"])  # and gone again
    assert lead.clip_slots[1].clip is b


def test_an_input_change_goes_back_once_live_lists_its_channels(stack, agent, app):
    song = stack.song
    song.create_audio_track(-1).name = "Vox"
    vox = song.tracks[0]
    out = _record(agent, ("track.set", {"track": "Vox", "props": {"input": "Resampling"}}))
    assert vox.input_routing_type.display_name == "Resampling"
    _apply(app, out["changes"])
    assert (vox.input_routing_type.display_name, vox.input_routing_channel.display_name) == ("Ext. In", "1/2")


# ---- what changed since, found again by what it is (review round 1) -------------------------------------------------

def test_a_device_moved_since_is_a_conflict(stack, agent, app):
    _set(stack)
    bass = stack.song.tracks[1]
    eq, comp, rev = Device("EQ", kind=2), Device("Comp", kind=2), Device("Reverb", kind=2)
    bass.devices.extend([eq, comp, rev])
    out = _record(agent, ("lom.call", {"target": "song", "method": "move_device",
                                       "args": [{"device": {"track": "Bass", "index": 2}}, {"track": "Bass"}, 0]}))
    with stack.lock:
        stack.song.move_device(rev, bass, 1)  # the user moves it on
    assert list(bass.devices) == [eq, rev, comp]
    assert _conflicts(app, out["changes"]) == [{"what": "Reverb on Bass", "forceable": True,
                                                "why": "it was moved since Assist moved it: Undo anyway puts it back "
                                                       "where it was."}]
    assert list(bass.devices) == [eq, rev, comp]
    _apply(app, out["changes"], force=True)
    assert list(bass.devices) == [eq, comp, rev]


def test_a_clip_drawn_out_since_is_a_conflict(stack, agent, app):
    _set(stack)
    lead = stack.song.tracks[2]
    out = _record(agent, ("clip.create", {"track": "Lead", "start": 16.0, "length": 4.0, "name": "Fill"}))
    fill = lead.arrangement_clips[0]
    with stack.lock:
        fill._arrangement_end = 32.0  # the user draws the looping clip out to 16 beats
    (c,) = _conflicts(app, out["changes"])
    assert (c["what"], c["forceable"]) == ("Lead: clip 'Fill'", True) and "changed since" in c["why"]
    assert list(lead.arrangement_clips) == [fill]
    _apply(app, out["changes"], force=True)  # removing it as it is now, only when told to
    assert list(lead.arrangement_clips) == []


def test_a_moved_clip_drawn_out_since_goes_back_only_when_told_to(stack, agent, app):
    _set(stack)
    lead = stack.song.tracks[2]
    lead.create_midi_clip(0.0, 4.0).name = "Riff"
    out = _record(agent, ("clip.move", {"clip": {"track": "Lead", "at": 0.0}, "to": 8.0}))
    with stack.lock:
        lead.arrangement_clips[0]._arrangement_end = 20.0  # drawn out to 12 beats
    (c,) = _conflicts(app, out["changes"])
    assert c == {"what": "Lead: clip 'Riff'", "forceable": True,
                 "why": "it was drawn out or cut short since: Undo anyway moves it back 4 beats long, as it was."}
    _apply(app, out["changes"], force=True)
    assert [(x.name, x.start_time, x.end_time) for x in lead.arrangement_clips] == [("Riff", 0.0, 4.0)]


def test_a_locator_is_found_by_where_it_is(stack, agent, app):
    song = stack.song
    out = _record(agent, ("lom.set", {"target": "song", "props": {"current_song_time": 16.0}}),
                  ("lom.call", {"target": "song", "method": "set_or_delete_cue", "args": []}))
    with stack.lock:
        song.current_song_time = 8.0
        song.set_or_delete_cue()  # the user adds one before it: Assist's is the second now
        song.current_song_time = 0.0
    assert [q.time for q in song.cue_points] == [8.0, 16.0]
    _apply(app, out["changes"])  # no conflict: it is where Assist left it
    assert [q.time for q in song.cue_points] == [8.0]
    out = _record(agent, ("lom.set", {"target": "song", "props": {"current_song_time": 4.0}}),
                  ("lom.call", {"target": "song", "method": "set_or_delete_cue", "args": []}), action="a-2")
    with stack.lock:
        song.current_song_time = 4.0
        song.set_or_delete_cue()  # the user deletes Assist's
        song.current_song_time = 0.0
    assert _conflicts(app, out["changes"], force=True) == [
        {"what": "The locator at beat 4", "why": "Assist can't find it: it was moved or deleted since.",
         "forceable": False}]
    assert [q.time for q in song.cue_points] == [8.0]


def test_a_scene_is_found_by_its_name_when_scenes_moved(stack, agent, app):
    _set(stack)
    song = stack.song
    n = len(song.scenes)
    out = _record(agent, ("lom.call", {"target": "song", "method": "create_scene", "args": [-1]}),
                  ("lom.set", {"target": "song.scenes[%d]" % n, "props": {"name": "Drop"}}),
                  ("lom.set", {"target": "song.scenes[2]", "props": {"name": "Verse"}}))
    with stack.lock:
        song.create_scene(0).name = "Mine"  # the user inserts one before them all
    assert [s.name for s in song.scenes][:4] == ["Mine", "", "", "Verse"] and song.scenes[n + 1].name == "Drop"
    _apply(app, out["changes"])
    assert [s.name for s in song.scenes] == ["Mine"] + [""] * n
    out = _record(agent, ("lom.set", {"target": "song.scenes[2]", "props": {"name": "Verse"}}), action="a-2")
    with stack.lock:
        song.create_scene(0)  # it moves on, and another is named like it
        song.scenes[6].name = "Verse"
    assert _conflicts(app, out["changes"], force=True) == [
        {"what": "Scene 'Verse'", "why": "2 scenes are named 'Verse' now, so Assist can't tell which one it changed.",
         "forceable": False}]


# ---- partway, and while an undo waits ----------------------------------------------------------------------------

def test_a_step_live_refuses_stops_the_undo_and_says_what_changed(stack, agent, app, monkeypatch):
    _set(stack)
    song = stack.song
    out = _record(agent, ("track.set", {"track": "Bass", "props": {"volume": 0.5}}),
                  ("lom.call", {"target": "song", "method": "create_scene", "args": [-1]}))

    def refuse(index):
        raise RuntimeError("Live refused")
    monkeypatch.setattr(song, "delete_scene", refuse)
    steps = song.undo_count
    with pytest.raises(LiveError) as e:
        app.call("undo.apply", changes=out["changes"], force=False)
    assert e.value.code == "PARTLY" and "Live refused" in str(e.value)
    assert e.value.data == {"changes": [{"unit": "track", "at": {"track": BASS}, "kind": "set",
                                         "path": "mixer_device.volume.value", "before": 0.5, "after": 0.85}]}
    assert song.undo_count == steps + 1 and song.undo_log[-2:] == ["begin", "end"]  # one Live undo step
    monkeypatch.setattr(ops_undo, "changes", lambda ctx, act: 1 / 0)  # and when what changed can't be read
    with pytest.raises(LiveError) as e:
        app.call("undo.apply", changes=out["changes"][1:], force=False)
    assert e.value.code == "PARTLY" and "couldn't read what it changed" in str(e.value)
    assert "changes" not in e.value.data and "ZeroDivisionError" in e.value.data["unread"]


def test_a_wait_live_never_ends_puts_the_playhead_back(stack, agent, app, monkeypatch):
    song = stack.song
    out = _record(agent, ("lom.set", {"target": "song", "props": {"current_song_time": 16.0}}),
                  ("lom.call", {"target": "song", "method": "set_or_delete_cue", "args": []}))
    monkeypatch.setattr(ops_undo_apply, "WAIT_S", 0.6)
    with stack.lock:
        song.current_song_time = 0.0
        song.defer_jumps = True
        tick = song._tick

        def stuck():  # Live never gets the playhead to the locator
            if song._jump == 16.0:
                song._jump = None
            tick()
        song._tick = stuck
    got = {}

    def undo():
        try:
            app.call("undo.apply", changes=out["changes"], force=False)
        except LiveError as e:
            got["e"] = e
    th = threading.Thread(target=undo)
    th.start()
    time.sleep(0.2)
    with pytest.raises(LiveError) as e:  # a new action now would land in the undo's Live step
        agent.call("undo.begin", action="a-2")
    assert e.value.code == "BUSY"
    th.join(5)
    assert got["e"].code == "PARTLY" and "playhead" in str(got["e"]) and got["e"].data == {"changes": []}
    time.sleep(0.05)
    assert song.current_song_time == 0.0 and [q.time for q in song.cue_points] == [16.0]
    agent.call("undo.begin", action="a-2")  # free again once it ended
    agent.call("undo.end", action="a-2")


def test_a_track_goes_back_only_where_there_is_room(stack, agent, app):
    _set(stack)
    out = _record(agent, ("track.create", {"kind": "midi", "name": "Pad"}))
    res = _apply(app, out["changes"])
    assert [c["kind"] for c in res["changes"]] == ["deleted"]
    with stack.lock:
        stack.song.delete_track(0)
        stack.song.delete_track(0)
    assert _conflicts(app, res["changes"], force=True) == [
        {"what": "Pad", "why": "Assist can't make 'Pad' again as track 4: the set doesn't have that many tracks now.",
         "forceable": False}]
    assert [t.name for t in stack.song.tracks] == ["Lead"]


def test_remove_for_good_leaves_a_group_holding_the_users_track(stack, agent, app):
    _set(stack)
    song = stack.song
    g = song.create_group_for_test(3, "Group", ["midi"])
    _record(agent, ("track.delete", {"track": "Group"}))
    group = app.call("undo.kept")["tracks"][:1]
    assert group[0]["track"]["name"] == "Group"
    with stack.lock:
        mine = song.create_midi_track(-1)
        mine.name, mine.group_track = "Mine", g  # the user drags a track of theirs into it
    res = app.call("undo.purge_kept", items=group)
    assert res["removed"] == [] and not g.deleted and not mine.deleted
    assert [f["item"] for f in res["failed"]] == group
    assert res["failed"][0]["why"] == "'Group' holds tracks Assist didn't keep ('Mine'), so Assist didn't remove it."


def test_remove_for_good_keeps_the_other_kept_devices_listed(stack, agent, app):
    _set(stack)
    kick = stack.song.tracks[0]
    kick.devices.extend([Device("Reverb", kind=2), Device("Delay", kind=2)])
    delay = kick.devices[1]
    _record(agent, ("device.delete", {"device": {"track": "Kick", "index": 0}}),
            ("device.delete", {"device": {"track": "Kick", "index": 1}}))
    kept = app.call("undo.kept")["devices"]
    assert [x["names"] for x in kept] == [["Reverb"], ["Delay"]]
    with stack.lock:
        delay.parameters[0].value = 1.0  # the user switches Delay back on: not found as kept now
    res = app.call("undo.purge_kept", items=kept[:1])
    assert res == {"removed": kept[:1], "gone": []} and list(kick.devices) == [delay]
    listed = json.loads(kick.get_data("audial.kept_devices", None))
    assert [(x["names"], x["device"]) for x in listed] == [(["Delay"], [1])]  # left as it was
