"""While Assist records an action, nothing Live's API can't rebuild is destroyed: a deleted track or device is kept
(muted or switched off, and marked), a clip goes only when it can be rebuilt exactly, and what can't be undone at all
is refused. With no action open, everything works as before."""
import json
import os
import time

import pytest
from fake_live import (
    Browser,
    BrowserItem,
    Chain,
    Device,
    DeviceParameter,
    DrumPad,
    LooperDevice,
    MidiNoteSpecification,
    SimplerDevice,
    Track,
    write_wav,
)

from audial_live.client import LiveClient, LiveError
from audial_live.remote_script.Audial import ops_keep

KICK = {"index": 0, "name": "Kick", "kind": "midi"}
BASS = {"index": 1, "name": "Bass", "kind": "midi"}
LEAD = {"index": 2, "name": "Lead", "kind": "midi"}
KEPT = "Kept muted so it can be undone: the user can remove it for good from Assist."
CLIP = ("That clip has automation or warping Assist can't put back exactly, so it wasn't removed. Ask the user to "
        "remove it.")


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
    agent.call("undo.begin", action=action)
    for op, args in calls:
        agent.call(op, **args)
    return agent.call("undo.end", action=action)


def _refused(agent, op, **args):
    with pytest.raises(LiveError) as e:
        agent.call(op, **args)
    assert e.value.code == "NOT_UNDOABLE", e.value.message
    return e.value.message


def _mark(obj, key="audial.kept"):
    raw = obj.get_data(key, None)
    return json.loads(raw) if raw is not None else None


# ---- tracks -----------------------------------------------------------------------------------------------------------

def test_deleting_a_track_keeps_it_muted_and_folded(stack, agent):
    _set(stack)
    bass = stack.song.tracks[1]
    bass.arm = bass.solo = True
    agent.call("undo.begin", action="a-1")
    res = agent.call("track.delete", track="Bass")
    out = agent.call("undo.end", action="a-1")
    assert res == {"kept": ["Bass"], "message": KEPT}
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"] and not bass.deleted
    assert bass.mute and bass.view.is_collapsed and not bass.solo and not bass.arm  # it plays and records nothing
    mark = _mark(bass)
    assert mark["action"] == "a-1" and isinstance(mark["at"], int) and ops_keep.is_kept(bass) == mark
    assert out["changes"] == [  # one entry: what keeping it changed, not each setting again
        {"unit": "track", "at": {"track": BASS}, "kind": "kept", "path": "",
         "before": {"mute": False, "solo": True, "arm": True, "view.is_collapsed": False},
         "after": {"mute": True, "solo": False, "arm": False, "view.is_collapsed": True, "kept": mark}},
    ]
    # it says so where tracks are read, and its name no longer finds it: only its index or id does
    assert agent.call("track.info", track=1)["kept"] is True
    with pytest.raises(LiveError) as e:
        agent.call("track.set", track="Bass", props={"mute": False})
    assert e.value.code == "NOT_FOUND" and "Assist deleted it" in e.value.message and bass.mute
    rows = agent.call("set.snapshot")["tracks"]
    assert [r.get("kept") for r in rows] == [None, True, None]


def test_deleting_a_group_keeps_it_and_its_tracks(stack, agent):
    _set(stack)
    g = stack.song.create_group_for_test(3, "Group", ["midi", "audio"])
    kids = list(stack.song.tracks[4:6])
    out = _record(agent, ("track.delete", {"track": "Group"}))  # resolves the group, not what is in it
    assert len(stack.song.tracks) == 6 and not g.deleted
    assert g.fold_state == 1
    for t in [g] + kids:
        assert t.mute and ops_keep.is_kept(t)["action"] == "a-1"
    assert [(c["kind"], c["at"]["track"]) for c in out["changes"]] == [
        ("kept", {"index": 3, "name": "Group", "kind": "group"}),
        ("kept", {"index": 4, "name": kids[0].name, "kind": "midi"}),
        ("kept", {"index": 5, "name": kids[1].name, "kind": "audio"}),
    ]
    assert out["changes"][0]["before"]["fold_state"] == 0 and out["changes"][0]["after"]["fold_state"] == 1


def test_a_new_track_with_a_kept_ones_name_is_the_one_its_name_finds(stack, agent):
    _set(stack)
    _record(agent, ("track.delete", {"track": "Bass"}))
    _record(agent, ("track.create", {"kind": "midi", "name": "Bass"}),
            ("track.set", {"track": "Bass", "props": {"solo": True}}), action="a-2")  # not ambiguous
    new = stack.song.tracks[-1]
    assert new.name == "Bass" and new.solo and not stack.song.tracks[1].solo


class _StuckMute(Track):
    """A track whose mute Live refuses to change."""

    @property
    def mute(self):
        return False

    @mute.setter
    def mute(self, v):
        raise RuntimeError("can't mute this track")


def test_a_group_is_kept_whole_or_not_at_all(stack, agent):
    _set(stack)
    g = stack.song.create_group_for_test(3, "Group", ["midi", "audio"])
    kid = stack.song.tracks[5]
    kid.__class__ = _StuckMute
    g.solo = True
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError) as e:
        agent.call("track.delete", track="Group")
    out = agent.call("undo.end", action="a-1")
    assert e.value.code == "NOT_RECORDED" and "nothing was deleted" in e.value.message
    for t in stack.song.tracks[3:6]:  # what was done is put back, and nothing is marked
        assert not t.mute and ops_keep.is_kept(t) is None and not t.view.is_collapsed
    assert g.solo and g.fold_state == 0 and out["changes"] == []


def test_a_return_track_is_kept_too(stack, agent):
    _set(stack)
    ret = stack.song.create_return_track()
    out = _record(agent, ("track.delete", {"track": "return:A"}))
    assert list(stack.song.return_tracks) == [ret] and ret.mute and ops_keep.is_kept(ret)["action"] == "a-1"
    assert [(c["kind"], c["at"]) for c in out["changes"]] == [
        ("kept", {"track": {"index": 0, "name": "A-Return", "kind": "return"}})]
    assert agent.call("set.snapshot")["returns"][0]["kept"] is True


def test_a_track_made_in_the_same_action_is_deleted_for_real(stack, agent):
    _set(stack)
    out = _record(agent, ("track.create", {"kind": "audio", "name": "Scratch"}),
                  ("track.delete", {"track": "Scratch"}))  # an export's temporary track, say
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"]
    assert out["changes"] == []


def test_deleting_a_kept_track_again_changes_nothing(stack, agent):
    _set(stack)
    _record(agent, ("track.delete", {"track": "Bass"}))
    out = _record(agent, ("track.delete", {"track": 1}), action="a-2")
    assert out["changes"] == [] and _mark(stack.song.tracks[1])["action"] == "a-1"


# ---- devices ----------------------------------------------------------------------------------------------------------

def test_deleting_a_device_switches_it_off_and_lists_it_on_its_track(stack, agent):
    _set(stack)
    bass = stack.song.tracks[1]
    bass.devices.append(Device("Operator"))
    bass.devices.append(Device("Reverb", kind=2, params=[DeviceParameter("Decay", 0.5)]))
    out = _record(agent, ("device.delete", {"device": {"track": "Bass", "index": 1}}))
    rev = bass.devices[1]
    assert [d.name for d in bass.devices] == ["Operator", "Reverb"] and rev.parameters[0].value == 0.0
    (listed,) = _mark(bass, "audial.kept_devices")
    assert (listed["action"], listed["device"], listed["names"]) == ("a-1", [1], ["Reverb"])
    assert out["changes"] == [
        {"unit": "devices", "at": {"track": BASS, "device": [1]}, "kind": "kept", "path": "",
         "before": {"parameters[0].value": 1.0},
         "after": {"parameters[0].value": 0.0, "kept": {"action": "a-1", "at": listed["at"]}}, "names": ["Reverb"]},
    ]


def test_a_device_deleted_from_a_chain_is_kept_too(stack, agent):
    _set(stack)
    rack = Device("Instrument Rack", chains=[Chain("Chain 1", [Device("Operator"), Device("Auto Filter", kind=2)])])
    stack.song.tracks[1].devices.append(rack)
    chain = {"device": {"track": "Bass", "index": 0}, "path": "chains[0]"}
    out = _record(agent, ("lom.call", {"target": chain, "method": "delete_device", "args": [1]}))
    af = rack.chains[0].devices[1]
    assert af.name == "Auto Filter" and af.parameters[0].value == 0.0
    (ch,) = out["changes"]
    assert (ch["kind"], ch["at"], ch["names"]) == ("kept", {"track": BASS, "device": [0, 0, 1]},
                                                   ["Instrument Rack", "Chain 1", "Auto Filter"])
    assert [d["device"] for d in _mark(stack.song.tracks[1], "audial.kept_devices")] == [[0, 0, 1]]


class _StuckOn(DeviceParameter):
    """A Device On switch Live won't turn off."""

    @property
    def value(self):
        return 1.0

    @value.setter
    def value(self, v):
        if v != 1.0:
            raise RuntimeError("Parameter is not enabled")


def test_a_device_that_cant_be_switched_off_isnt_deleted_or_marked(stack, agent):
    _set(stack)
    bass = stack.song.tracks[1]
    stuck, mapped = Device("Reverb", kind=2), Device("Echo", kind=2)
    bass.devices.extend([stuck, mapped])
    stuck.parameters[0].__class__ = _StuckOn
    mapped.parameters[0].is_enabled = False  # mapped to a macro
    agent.call("undo.begin", action="a-1")
    for i in (0, 1):
        with pytest.raises(LiveError) as e:
            agent.call("device.delete", device={"track": "Bass", "index": i})
        assert e.value.code == "NOT_RECORDED"
    out = agent.call("undo.end", action="a-1")
    assert list(bass.devices) == [stuck, mapped] and stuck.parameters[0].value == 1.0
    assert mapped.parameters[0].value == 1.0 and bass.get_data("audial.kept_devices", None) is None
    assert out["changes"] == []


def test_a_device_made_in_the_same_action_is_deleted_for_real(stack, agent):
    _set(stack)
    out = _record(agent, ("device.load", {"track": "Bass", "name": "Reverb"}),
                  ("device.delete", {"device": {"track": "Bass", "index": 0}}))
    assert list(stack.song.tracks[1].devices) == [] and out["changes"] == []


# ---- clips ------------------------------------------------------------------------------------------------------------

def test_a_clip_goes_only_when_it_can_be_rebuilt_exactly(stack, agent, tmp_path):
    _set(stack)
    stack.song.create_audio_track(-1).name = "Vox"
    kick, vox = stack.song.tracks[0], stack.song.tracks[3]
    kick.clip_slots[0].create_clip(4.0)  # MIDI, no automation
    kick.clip_slots[1].create_clip(4.0)
    kick.clip_slots[1].clip.create_automation_envelope(kick.mixer_device.volume).insert_step(0.0, 1.0, 0.5)
    plain = vox.create_audio_clip(write_wav(str(tmp_path / "a.wav"), seconds=2.0), 0.0)
    plain.name = "Plain"
    moved = vox.create_audio_clip(write_wav(str(tmp_path / "b.wav"), seconds=2.0), 16.0)
    moved._warp_markers = [(0.0, 0.25), (4.0, 2.0)]  # its first marker isn't at the file's start
    gone = vox.create_audio_clip(write_wav(str(tmp_path / "c.wav"), seconds=2.0), 32.0)
    os.remove(gone.file_path)
    agent.call("undo.begin", action="a-1")
    for clip in ({"track": "Kick", "slot": 1}, {"track": "Vox", "at": 17.0}, {"track": "Vox", "at": 33.0}):
        assert _refused(agent, "clip.delete", clip=clip) == CLIP
    assert _refused(agent, "clip.create", track="Kick", slot=1, length=4.0, replace=True) == CLIP  # nor replaced
    agent.call("clip.delete", clip={"track": "Kick", "slot": 0})
    agent.call("clip.delete", clip={"track": "Vox", "at": 1.0})
    out = agent.call("undo.end", action="a-1")
    assert kick.clip_slots[1].has_clip and len(vox.arrangement_clips) == 2
    assert not kick.clip_slots[0].has_clip and plain not in vox.arrangement_clips
    assert [(c["kind"], c["at"]) for c in out["changes"]] == [
        ("deleted", {"track": KICK, "slot": 0}),
        ("deleted", {"track": {"index": 3, "name": "Vox", "kind": "audio"}, "arr": {"start": 0.0, "name": "Plain"}}),
    ]


def test_deleting_arrangement_time_checks_each_clip_it_would_delete(stack, agent):
    _set(stack)
    c = stack.song.tracks[0].create_midi_clip(0.0, 4.0)
    c.create_automation_envelope(stack.song.tracks[0].mixer_device.panning)
    agent.call("undo.begin", action="a-1")
    assert _refused(agent, "arrangement.time", action="delete", start=0.0, length=4.0) == CLIP
    agent.call("undo.end", action="a-1")
    assert list(stack.song.tracks[0].arrangement_clips) == [c]


def test_what_a_copy_or_an_import_would_replace_is_checked_too(stack, agent, tmp_path):
    _set(stack)
    stack.song.create_audio_track(-1).name = "Vox"
    kick, vox = stack.song.tracks[0], stack.song.tracks[3]
    kick.clip_slots[0].create_clip(4.0)
    kick.clip_slots[1].create_clip(4.0)
    kick.clip_slots[1].clip.create_automation_envelope(kick.mixer_device.volume)
    kick.create_midi_clip(8.0, 4.0).create_automation_envelope(kick.mixer_device.panning)
    vox.clip_slots[0].create_audio_clip(write_wav(str(tmp_path / "a.wav"), seconds=2.0))
    vox.clip_slots[0].clip.create_automation_envelope(vox.mixer_device.volume)
    wav = write_wav(str(tmp_path / "b.wav"), seconds=1.0)
    agent.call("undo.begin", action="a-1")
    src = {"track": "Kick", "slot": 0}
    assert _refused(agent, "clip.duplicate", clip=src, to={"slot": 1}) == CLIP
    assert _refused(agent, "clip.duplicate", clip=src, to={"arrangement": 10.0}) == CLIP  # Live trims what it lands on
    assert _refused(agent, "audio.import", file=wav, track="Vox", slot=0, replace=True) == CLIP
    agent.call("clip.duplicate", clip=src, to={"slot": 2})  # an empty slot
    agent.call("clip.duplicate", clip=src, to={"arrangement": 16.0})  # an empty stretch
    agent.call("undo.end", action="a-1")
    assert kick.clip_slots[1].clip.has_envelopes and vox.clip_slots[0].clip.has_envelopes
    assert [c.start_time for c in kick.arrangement_clips] == [8.0, 16.0]


def test_a_new_arrangement_clip_is_checked_against_what_it_lands_on(stack, agent, tmp_path):
    _set(stack)
    stack.song.create_audio_track(-1).name = "Vox"
    kick, vox = stack.song.tracks[0], stack.song.tracks[3]
    kick.create_midi_clip(0.0, 8.0).create_automation_envelope(kick.mixer_device.volume)
    vox.create_audio_clip(write_wav(str(tmp_path / "a.wav"), seconds=2.0), 32.0).create_automation_envelope(
        vox.mixer_device.volume)
    wav = write_wav(str(tmp_path / "b.wav"), seconds=1.0)  # 2 beats at 120 BPM: Live's insert covers a bar
    big = write_wav(str(tmp_path / "c.wav"), seconds=5.0)
    agent.call("undo.begin", action="a-1")
    assert _refused(agent, "clip.create", track="Kick", start=2.0, length=4.0) == CLIP
    assert _refused(agent, "audio.import", file=wav, track="Vox", position=29.0) == CLIP  # [29, 33): measured
    assert _refused(agent, "audio.import", file=big, track="Vox", position=24.0, length=0.5) == CLIP  # not narrowed
    assert _refused(agent, "audio.import", file=wav, track="Vox", position=8.0, length=30.0) == CLIP  # widened
    for bad in (0, -4.0, "4", float("nan"), float("inf")):
        with pytest.raises(LiveError) as e:
            agent.call("audio.import", file=wav, track="Vox", position=60.0, length=bad)
        assert e.value.code == "BAD_ARGS"
    agent.call("clip.create", track="Kick", start=8.0, length=4.0)  # just after it
    agent.call("audio.import", file=wav, track="Vox", position=28.0)  # ends just where the other begins
    out = agent.call("undo.end", action="a-1")
    assert [(c.start_time, c.has_envelopes) for c in kick.arrangement_clips] == [(0.0, True), (8.0, False)]
    assert [(c.start_time, c.end_time) for c in vox.arrangement_clips] == [(28.0, 32.0), (32.0, 36.0)]
    assert not any(s.has_clip for s in vox.clip_slots)  # what it measured with is gone, and not in the record
    assert [(c["unit"], c["kind"], c["at"]["arr"]["start"]) for c in out["changes"]
            if c["at"]["track"]["name"] == "Vox"] == [("clip", "created", 28.0)]


def test_an_import_is_only_measured_when_a_later_clip_cant_be_rebuilt(stack, agent, tmp_path, monkeypatch):
    stack.song.create_audio_track(-1).name = "Vox"
    vox = stack.song.tracks[0]
    vox.create_audio_clip(write_wav(str(tmp_path / "a.wav"), seconds=2.0), 32.0)  # plain: Live can rebuild it
    early = vox.create_audio_clip(write_wav(str(tmp_path / "e.wav"), seconds=2.0), 0.0)
    early.create_automation_envelope(vox.mixer_device.volume)  # ends before the import: doesn't count
    wav = write_wav(str(tmp_path / "b.wav"), seconds=1.0)
    slot_create = type(vox.clip_slots[0]).create_audio_clip
    used = []
    monkeypatch.setattr(type(vox.clip_slots[0]), "create_audio_clip", lambda s, p: used.append(p) or slot_create(s, p))
    _record(agent, ("audio.import", {"file": wav, "track": "Vox", "position": 8.0}))
    assert used == [] and len(vox.arrangement_clips) == 3


def test_with_no_free_slot_to_measure_in_every_later_clip_counts(stack, agent, tmp_path):
    stack.song.create_audio_track(-1).name = "Vox"
    vox = stack.song.tracks[0]
    vox.create_audio_clip(write_wav(str(tmp_path / "a.wav"), seconds=2.0), 64.0).create_automation_envelope(
        vox.mixer_device.volume)
    wav = write_wav(str(tmp_path / "b.wav"), seconds=1.0)
    for s in vox.clip_slots:
        s.create_audio_clip(wav)
    agent.call("undo.begin", action="a-1")
    assert _refused(agent, "audio.import", file=wav, track="Vox", position=8.0, length=4.0) == CLIP
    agent.call("undo.end", action="a-1")
    assert [c.start_time for c in vox.arrangement_clips] == [64.0]


# ---- instruments, envelopes ---------------------------------------------------------------------------------------------

def test_loading_an_instrument_over_one_is_refused(stack, agent):
    _set(stack)
    bass = stack.song.tracks[1]
    bass.devices.append(Device("Operator"))
    uri = agent.call("browser.search", query="drift")["results"][0]["uri"]
    agent.call("undo.begin", action="a-1")
    replace = ("That would replace Operator, which Assist can't put back. Load it on a new track, or ask the user to "
               "remove Operator first.")
    assert _refused(agent, "browser.load", track="Bass", item=uri) == replace
    assert _refused(agent, "device.load", track="Bass", name="Drift") == replace
    agent.call("device.load", track="Bass", name="Reverb")  # an effect goes after it
    agent.call("browser.load", track="Lead", item=uri)  # and an instrument onto a track that has none
    agent.call("undo.end", action="a-1")
    assert [d.name for d in bass.devices] == ["Operator", "Reverb"]
    assert [d.name for d in stack.song.tracks[2].devices] == ["Drift"]


def test_a_plugin_effect_goes_on_after_the_instrument_and_a_plugin_instrument_is_refused(stack, agent):
    _set(stack)
    bass = stack.song.tracks[1]
    bass.devices.append(Device("Operator"))
    bass.view.selected_device = bass.devices[0]
    hits = dict((q, agent.call("browser.search", query=q, roots=["plugins"])["results"][0]["uri"])
                for q in ("Pro-Q 3", "Vital"))
    out = _record(agent, ("browser.load", {"track": "Bass", "item": hits["Pro-Q 3"]}))
    assert [d.name for d in bass.devices] == ["Operator", "Pro-Q 3"]  # tried on a scratch track, then moved here
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"]
    (ch,) = out["changes"]  # one device made, on the track: nothing of the scratch track
    assert (ch["unit"], ch["kind"], ch["at"], ch["names"]) == ("devices", "created", {"track": BASS, "device": [1]},
                                                               ["Pro-Q 3"])
    agent.call("undo.begin", action="a-2")
    assert _refused(agent, "browser.load", track="Bass", item=hits["Vital"]) == (
        "That would replace Operator, which Assist can't put back. Load it on a new track, or ask the user to remove "
        "Operator first.")
    out = agent.call("undo.end", action="a-2")
    assert [d.name for d in bass.devices] == ["Operator", "Pro-Q 3"] and len(stack.song.tracks) == 3
    assert out["changes"] == []


def _plugin(stack, agent, folder, name, uri):
    """A plug-in in a maker's folder of the Plug-Ins root, as Live groups them."""
    vst3 = stack.app.browser.plugins.children[0]
    vst3.children.append(BrowserItem(folder, [BrowserItem(name, loadable=True, device=True, kind="device", uri=uri)]))
    agent.call("browser.search", query=name, roots=["plugins"], refresh=True)
    return uri


def test_a_plugins_folder_name_doesnt_decide_what_it_is(stack, agent):
    _set(stack)
    bass = stack.song.tracks[1]
    bass.devices.append(Device("Operator"))
    rig = _plugin(stack, agent, "Native Instruments", "Guitar Rig 7", "query:fake#ni:rig")  # an effect
    serum = _plugin(stack, agent, "Effects Lab", "Serum 2", "query:fake#lab:serum")  # an instrument
    out = _record(agent, ("browser.load", {"track": "Bass", "item": rig}))
    assert [d.name for d in bass.devices] == ["Operator", "Guitar Rig 7"] and len(out["changes"]) == 1
    agent.call("undo.begin", action="a-2")
    assert "That would replace Operator" in _refused(agent, "browser.load", track="Bass", item=serum)
    out = agent.call("undo.end", action="a-2")
    assert [d.name for d in bass.devices] == ["Operator", "Guitar Rig 7"] and out["changes"] == []
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"]


def test_an_item_that_isnt_a_device_isnt_tried_on_a_scratch_track(stack, agent):
    _set(stack)
    stack.song.tracks[1].devices.append(Device("Operator"))
    stack.app.browser.user_library.children.append(BrowserItem("Clips", [BrowserItem("Bassline.alc", kind="clip")]))
    uri = agent.call("browser.search", query="Bassline", roots=["user_library"], refresh=True)["results"][0]["uri"]
    agent.call("undo.begin", action="a-1")
    assert "That would replace Operator" in _refused(agent, "browser.load", track="Bass", item=uri)
    agent.call("undo.end", action="a-1")
    assert len(stack.song.tracks) == 3


def test_a_load_that_times_out_leaves_the_scratch_track_selected_until_it_lands(stack, agent, monkeypatch):
    _set(stack)
    bass, lead = stack.song.tracks[1], stack.song.tracks[2]
    bass.devices.append(Device("Operator"))
    stack.song.view.selected_track = lead
    uri = agent.call("browser.search", query="pro-q", roots=["plugins"])["results"][0]["uri"]
    monkeypatch.setattr(Browser, "load_item", lambda self, item: None)  # Live still busy loading it
    agent.call("mirror.mark")
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError) as e:
        agent.call("browser.load", track="Bass", item=uri, timeout_s=0.2)
    out = agent.call("undo.end", action="a-1")
    agent.call("mirror.turn_end")
    assert e.value.code == "TIMEOUT" and "Assist deletes once it does" in e.value.message
    scratch = stack.song.tracks[3]
    assert scratch.name == "Audial scratch (safe to delete)" and stack.song.view.selected_track is scratch
    assert out["changes"] == [] and out["untracked"] == 1  # what lands late isn't in the record
    assert [d.name for d in bass.devices] == ["Operator"]
    out = _record(agent, ("track.set", {"track": "Kick", "props": {"mute": True}}), action="a-2")
    assert [c["at"]["track"]["name"] for c in out["changes"]] == ["Kick"]  # an action after it doesn't count it
    scratch.devices.append(Device("Pro-Q 3", kind=2))  # it lands, late: there, not on the user's track
    _until(lambda: len(stack.song.tracks) == 3)
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"]
    assert [d.name for d in bass.devices] == ["Operator"]
    assert not any("scratch" in x for x in agent.call("mirror.changes", mark=False)["lines"])  # not the user's


def _until(ok):
    deadline = time.time() + 2
    while not ok() and time.time() < deadline:
        time.sleep(0.01)


def _timed_out(stack, agent, monkeypatch, item="pro-q"):
    """A plug-in load onto Bass (Operator) that times out, its scratch track left selected."""
    _set(stack)
    stack.song.tracks[1].devices.append(Device("Operator"))
    uri = agent.call("browser.search", query=item, roots=["plugins"])["results"][0]["uri"]
    load = Browser.load_item
    monkeypatch.setattr(Browser, "load_item", lambda self, item: None)
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError):
        agent.call("browser.load", track="Bass", item=uri, timeout_s=0.2)
    agent.call("undo.end", action="a-1")
    monkeypatch.setattr(Browser, "load_item", load)
    return stack.song.tracks[3]


def test_a_parked_scratch_track_the_producer_uses_is_theirs(stack, agent, monkeypatch):
    scratch = _timed_out(stack, agent, monkeypatch)
    scratch.create_midi_clip(0.0, 16.0)  # they record a part on the selected track, and load Drift onto it
    stack.app.browser.load_item(stack.app.browser.instruments.children[1])
    _until(lambda: ops_keep.parked(stack.core.ctx) == set())  # no longer Assist's ...
    reverb = agent.call("browser.search", query="reverb")["results"][0]["uri"]
    with pytest.raises(LiveError) as e:  # ... yet Pro-Q 3 may still land: loads wait for it
        agent.call("browser.load", track="Lead", item=reverb)
    assert e.value.code == "BUSY"
    scratch.devices.append(Device("Pro-Q 3", kind=2))  # it lands, on their track: it stays, as it is theirs
    _until(lambda: "loading" not in stack.core.ctx.cache)
    agent.call("browser.load", track="Lead", item=reverb)
    assert [(t.name, [d.name for d in t.devices], len(t.arrangement_clips)) for t in stack.song.tracks[2:]] == [
        ("Lead", ["Reverb"], 0), ("Audial scratch (safe to delete)", ["Drift", "Pro-Q 3"], 1)]


def test_while_a_load_is_still_finishing_no_other_starts(stack, agent, monkeypatch):
    scratch = _timed_out(stack, agent, monkeypatch)
    serum = agent.call("browser.search", query="serum", roots=["plugins"])["results"][0]["uri"]
    agent.call("undo.begin", action="a-2")
    with pytest.raises(LiveError) as e:
        agent.call("browser.load", track="Bass", item=serum)
    assert e.value.code == "BUSY" and "An earlier load ('Pro-Q 3') is still finishing" in e.value.message
    scratch.devices.append(Device("Pro-Q 3", kind=2))  # the first one lands: its scratch track goes
    _until(lambda: len(stack.song.tracks) == 3)
    assert "That would replace Operator" in _refused(agent, "browser.load", track="Bass", item=serum)
    agent.call("undo.end", action="a-2")
    assert [(t.name, [d.name for d in t.devices]) for t in stack.song.tracks] == [
        ("Kick", []), ("Bass", ["Operator"]), ("Lead", [])]


def test_only_the_item_itself_counts_as_the_load_landing(stack, agent, monkeypatch):
    _set(stack)
    bass = stack.song.tracks[1]
    bass.devices.append(Device("Operator"))
    uri = agent.call("browser.search", query="pro-q", roots=["plugins"])["results"][0]["uri"]
    load = Browser.load_item

    def late(self, item):  # something else lands on the selected track first; then the item
        self._app.song.view.selected_track.devices.append(Device("Utility", kind=2))
        load(self, item)

    monkeypatch.setattr(Browser, "load_item", late)
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError) as e:
        agent.call("browser.load", track="Bass", item=uri)
    agent.call("undo.end", action="a-1")
    assert "Something besides 'Pro-Q 3' landed" in e.value.message
    assert [d.name for d in bass.devices] == ["Operator"]
    assert [d.name for d in stack.song.tracks[3].devices] == ["Utility", "Pro-Q 3"]  # left as it is


def test_an_empty_parked_scratch_track_goes_once_assist_stops_waiting(stack, agent, monkeypatch):
    monkeypatch.setattr(ops_keep, "LOAD_GRACE_S", 0.6)
    _timed_out(stack, agent, monkeypatch)
    stack.song.view.selected_track = stack.song.tracks[0]  # the producer clicks Kick: the load could still land
    time.sleep(0.2)
    assert len(stack.song.tracks) == 4 and len(ops_keep.parked(stack.core.ctx)) == 1
    _until(lambda: len(stack.song.tracks) == 3)  # nothing landed in time
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"] and ops_keep.parked(stack.core.ctx) == set()
    agent.call("browser.load", track="Lead", item=agent.call("browser.search", query="reverb")["results"][0]["uri"])


def test_a_max_device_staged_in_the_user_library_is_tried_on_a_scratch_track(stack, agent):
    _set(stack)
    bass = stack.song.tracks[1]
    bass.devices.append(Device("Operator"))
    stack.app.browser.user_library.children.append(BrowserItem("Presets", [BrowserItem("Audial", [
        BrowserItem("My LFO.amxd", loadable=True, kind="device", uri="query:fake#ul:lfo")])]))  # no device to Live
    agent.call("browser.search", query="My LFO", roots=["user_library"], refresh=True)
    out = _record(agent, ("browser.load", {"track": "Bass", "item": "query:fake#ul:lfo"}))
    assert [d.name for d in bass.devices] == ["Operator", "My LFO.amxd"] and len(stack.song.tracks) == 3
    assert [(c["kind"], c["at"]["device"]) for c in out["changes"]] == [("created", [1])]


@pytest.mark.parametrize("broken", ["load_item", "move_device"])
def test_a_plugin_load_that_fails_midway_leaves_no_scratch_track(stack, agent, monkeypatch, broken):
    _set(stack)
    bass = stack.song.tracks[1]
    bass.devices.append(Device("Operator"))
    uri = agent.call("browser.search", query="pro-q", roots=["plugins"])["results"][0]["uri"]

    def boom(*a):
        raise RuntimeError("Live said no")

    monkeypatch.setattr(Browser if broken == "load_item" else type(stack.song), broken, boom)
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError):
        agent.call("browser.load", track="Bass", item=uri)
    out = agent.call("undo.end", action="a-1")
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"] and stack.song.view.selected_track is bass
    assert [d.name for d in bass.devices] == ["Operator"] and out["changes"] == []


class _Unnamed(Track):
    """A new track Live won't rename."""

    @property
    def name(self):
        return "4-MIDI"

    @name.setter
    def name(self, v):
        raise RuntimeError("can't rename")


def test_a_scratch_track_that_cant_be_named_is_deleted_again(stack, agent, monkeypatch):
    _set(stack)
    stack.song.tracks[1].devices.append(Device("Operator"))
    uri = agent.call("browser.search", query="pro-q", roots=["plugins"])["results"][0]["uri"]
    make = type(stack.song).create_midi_track

    def unnamed(song, index=-1):
        t = make(song, index)
        t.__class__ = _Unnamed
        return t

    monkeypatch.setattr(type(stack.song), "create_midi_track", unnamed)
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError) as e:
        agent.call("browser.load", track="Bass", item=uri)
    out = agent.call("undo.end", action="a-1")
    assert e.value.code == "LIVE_ERROR" and "nothing was loaded" in e.value.message
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"] and out["changes"] == []


def test_a_plugin_for_a_track_in_a_folded_group_ends_with_that_track_selected(stack, agent):
    _set(stack, ("Kick",))
    g = stack.song.create_group_for_test(1, "Grp", ["midi"])
    inner = stack.song.tracks[2]
    inner.devices.append(Device("Operator"))
    g.fold_state = 1
    uri = agent.call("browser.search", query="pro-q", roots=["plugins"])["results"][0]["uri"]
    _record(agent, ("browser.load", {"track": 2, "item": uri}))
    assert [d.name for d in inner.devices] == ["Operator", "Pro-Q 3"]
    assert stack.song.view.selected_track is inner and g.fold_state == 0 and len(stack.song.tracks) == 3


def test_without_move_device_a_plugin_that_might_be_an_instrument_is_refused(stack, agent, monkeypatch):
    _set(stack)
    stack.song.tracks[1].devices.append(Device("Operator"))
    uri = agent.call("browser.search", query="pro-q", roots=["plugins"])["results"][0]["uri"]
    monkeypatch.delattr(type(stack.song), "move_device")
    agent.call("undo.begin", action="a-1")
    assert _refused(agent, "browser.load", track="Bass", item=uri) == (
        "That plug-in might be an instrument, which would replace Operator, and Assist can't put that back. Load it "
        "on a new track, or ask the user to remove Operator first.")
    agent.call("undo.end", action="a-1")
    assert [d.name for d in stack.song.tracks[1].devices] == ["Operator"] and len(stack.song.tracks) == 3


def test_hot_swapping_a_device_the_action_made_is_allowed(stack, agent):
    _set(stack)
    uri = agent.call("browser.search", query="eq eight")["results"][0]["uri"]
    agent.call("undo.begin", action="a-1")
    agent.call("device.load", track="Lead", name="Reverb")
    stack.app.browser.hotswap_target = stack.song.tracks[2].devices[0]
    agent.call("browser.load", track="Lead", item=uri)
    stack.app.browser.hotswap_target = None
    agent.call("undo.end", action="a-1")


def test_editing_an_envelope_that_exists_is_refused(stack, agent):
    _set(stack)
    kick = stack.song.tracks[0]
    kick.clip_slots[0].create_clip(4.0)
    clip = kick.clip_slots[0].clip
    clip.create_automation_envelope(kick.mixer_device.volume).insert_step(0.0, 1.0, 0.5)
    spec = {"track": "Kick", "slot": 0}
    volume, pan = {"track": "Kick", "mixer": "volume"}, {"track": "Kick", "mixer": "pan"}
    msg = "That clip already has automation for Track Volume, which Assist can't put back exactly. Ask the user first."
    agent.call("undo.begin", action="a-1")
    assert _refused(agent, "envelope.edit", clip=spec, action="set", param=volume, points=[[0.0, 0.3]]) == msg
    assert _refused(agent, "envelope.edit", clip=spec, action="clear", param=volume) == msg
    assert _refused(agent, "envelope.edit", clip=spec, action="clear_all") == msg
    agent.call("envelope.edit", clip=spec, action="set", param=pan, points=[[0.0, 0.2]])  # a new one: undo clears it
    agent.call("envelope.edit", clip=spec, action="set", param=pan, points=[[0.0, -0.2]])  # it may change its own
    out = agent.call("undo.end", action="a-1")
    assert clip.automation_envelope(kick.mixer_device.volume).steps == [(0.0, 1.0, 0.5)]
    assert out["changes"] == [
        {"unit": "clip", "at": {"track": KICK, "slot": 0}, "kind": "created",
         "path": "automation_envelope(mixer_device.panning)", "before": None, "after": {"param": "Track Panning"}},
    ]


# ---- what can't be undone -------------------------------------------------------------------------------------------------

def test_what_cant_be_undone_is_refused(stack, agent, tmp_path):
    _set(stack)
    stack.song.create_audio_track(-1).name = "Vox"
    simpler, looper = SimplerDevice(), LooperDevice()
    rack = Device("Drum Rack", pads=[DrumPad(36, "Kick", [Chain("Kick", [Device("Simpler")])]),
                                     DrumPad(38, "Snare", [Chain("Snare", [Device("Simpler")])])])
    stack.song.tracks[0].devices.append(simpler)
    stack.song.tracks[1].devices.append(rack)
    stack.song.tracks[2].devices.append(looper)
    stack.song.tracks[3].create_audio_clip(write_wav(str(tmp_path / "a.wav"), seconds=2.0), 0.0)
    kick = stack.song.tracks[0]
    kick.clip_slots[0].create_clip(8.0)
    kick.clip_slots[0].clip.loop_end = 4.0
    kick.clip_slots[0].clip.add_new_notes([MidiNoteSpecification(36, 0.0, 0.5), MidiNoteSpecification(36, 6.0, 0.5)])
    cases = [
        ({"device": {"track": "Kick", "index": 0}}, "crop", [], "Cropping a sample"),
        ({"device": {"track": "Kick", "index": 0}, "path": "sample"}, "insert_slice", [1000], "Changing a sample's slices"),
        ({"device": {"track": "Lead", "index": 0}}, "clear", [], "Clearing the Looper"),
        ({"device": {"track": "Bass", "index": 0}}, "delete_selected_variation", [], "Deleting a rack variation"),
        ({"clip": {"track": "Vox", "arrangement": 0}}, "crop", [], "Cropping an audio clip"),
        ({"device": {"track": "Bass", "index": 0}}, "copy_pad", [36, 38], "Copying onto a drum pad that has a sound"),
    ]
    agent.call("undo.begin", action="a-1")
    for target, method, args, what in cases:
        msg = _refused(agent, "lom.call", target=target, method=method, args=args)
        assert msg == "%s can't be undone, so Assist won't do it. The user can do it in Live." % what
    unlisted = _refused(agent, "lom.call", target="song", method="delete_track", args=[0])
    assert "delete_track" in unlisted and "Assist" in unlisted
    agent.call("lom.call", target={"clip": {"track": "Kick", "slot": 0}}, method="crop")  # a MIDI clip's crop is recorded
    out = agent.call("undo.end", action="a-1")
    assert simpler.calls == [] and simpler.sample.calls == [] and looper.calls == [] and rack.calls == []
    assert len(stack.song.tracks) == 4
    assert [c["path"] for c in out["changes"]] == ["end_marker", "notes"]
    # with no action open, they work as before
    assert simpler.name == "Simpler"
    agent.call("lom.call", target={"device": {"track": "Kick", "index": 0}}, method="crop")
    agent.call("lom.call", target={"device": {"track": "Bass", "index": 0}}, method="copy_pad", args=[36, 38])
    assert simpler.calls == ["crop"] and rack.calls == ["copy_pad"]


def test_doubling_automation_slicing_to_a_rack_and_hot_swapping_are_refused(stack, agent):
    _set(stack)
    kick, bass = stack.song.tracks[0], stack.song.tracks[1]
    kick.clip_slots[0].create_clip(4.0)
    kick.clip_slots[0].clip.create_automation_envelope(kick.mixer_device.volume)
    simpler = SimplerDevice()
    bass.devices.append(simpler)
    uri = agent.call("browser.search", query="reverb")["results"][0]["uri"]
    agent.call("undo.begin", action="a-1")
    msg = _refused(agent, "lom.call", target={"clip": {"track": "Kick", "slot": 0}}, method="duplicate_loop")
    assert msg.startswith("Doubling a clip with automation can't be undone")
    msg = _refused(agent, "convert", kind="slices_to_drum_rack", device={"track": "Bass", "index": 0})
    assert msg.startswith("Turning a sliced Simpler into a Drum Rack can't be undone")
    stack.app.browser.hotswap_target = simpler  # Live's hot-swap mode: a load replaces it
    assert _refused(agent, "browser.load", track="Kick", item=uri) == (
        "That would replace Simpler, which Assist can't put back. Load it on a new track, or ask the user to remove "
        "Simpler first.")
    stack.app.browser.hotswap_target = None
    agent.call("undo.end", action="a-1")
    assert kick.clip_slots[0].clip.length == 4.0 and simpler.name == "Simpler" and list(kick.devices) == []


def test_the_loopers_buffer_and_the_compare_slot_are_refused_and_partly_read_calls_untracked(stack, agent):
    _set(stack)
    looper, rack = LooperDevice(), Device("Instrument Rack", chains=[Chain("Chain 1", [Device("Operator")])])
    stack.song.tracks[1].devices.append(looper)
    stack.song.tracks[2].devices.append(rack)
    loop, inst = {"device": {"track": "Bass", "index": 0}}, {"device": {"track": "Lead", "index": 0}}
    agent.call("undo.begin", action="a-1")
    for target, method, what in ((loop, "record", "Recording into the Looper"),
                                 (loop, "overdub", "Overdubbing in the Looper"),
                                 (loop, "undo", "Undoing in the Looper"),
                                 (loop, "half_length", "Halving the Looper's length"),
                                 (inst, "save_preset_to_compare_ab_slot", "Saving over a device's A/B compare preset")):
        msg = _refused(agent, "lom.call", target=target, method=method)
        assert msg == "%s can't be undone, so Assist won't do it. The user can do it in Live." % what
    with pytest.raises(LiveError) as e:  # nor Live's own undo, which would change what nobody read
        agent.call("lom.call", target="song", method="undo")
    assert e.value.code == "TURN_OPEN"
    agent.call("lom.call", target=inst, method="store_variation")
    agent.call("lom.call", target=inst, method="add_macro")
    agent.call("lom.call", target=loop, method="double_speed")
    out = agent.call("undo.end", action="a-1")
    assert looper.calls == ["double_speed"] and rack.calls == ["store_variation", "add_macro"]
    assert out["untracked"] == 3 and stack.song.undo_log == []


def test_a_device_moved_is_recorded_as_moved(stack, agent):
    _set(stack)
    kick, bass = stack.song.tracks[0], stack.song.tracks[1]
    bass.devices.extend([Device("EQ", kind=2), Device("Comp", kind=2), Device("Reverb", kind=2)])
    rev = {"device": {"track": "Bass", "index": 2}}
    out = _record(agent, ("lom.call", {"target": "song", "method": "move_device",
                                       "args": [rev, {"track": "Bass"}, 0]}))
    assert [d.name for d in bass.devices] == ["Reverb", "EQ", "Comp"]
    assert out["changes"] == [  # the one that moved, not the two it pushed along
        {"unit": "devices", "at": {"track": BASS, "device": [0]}, "kind": "moved", "path": "",
         "before": {"track": BASS, "device": [2]}, "after": {"track": BASS, "device": [0]}, "names": ["Reverb"]}]
    eq = {"device": {"track": "Bass", "index": 1}}
    out = _record(agent, ("lom.call", {"target": "song", "method": "move_device", "args": [eq, {"track": "Kick"}, 0]}),
                  action="a-2")
    assert [d.name for d in kick.devices] == ["EQ"]
    assert [(c["kind"], c["before"], c["after"]) for c in out["changes"]] == [
        ("moved", {"track": BASS, "device": [1]}, {"track": KICK, "device": [0]})]


def test_lom_set_records_against_the_nearest_object_a_unit_names(stack, agent):
    _set(stack)
    rack = Device("Drum Rack", pads=[DrumPad(36, "Kick", [Chain("Kick", [Device("Simpler")])]),
                                     DrumPad(38, "Snare", [])])
    simpler = SimplerDevice()
    stack.song.tracks[1].devices.append(rack)
    stack.song.tracks[2].devices.append(simpler)
    out = _record(agent,
                  ("lom.set", {"target": {"device": {"track": "Bass", "index": 0}, "path": "drum_pads[0]"},
                               "props": {"mute": True}}),
                  ("lom.set", {"target": "song.groove_pool.grooves[0]", "props": {"timing_amount": 0.5}}),
                  ("lom.set", {"target": {"device": {"track": "Lead", "index": 0}, "path": "sample"},
                               "props": {"gain": 0.5}}),
                  ("lom.set", {"target": {"slot": {"track": "Kick", "index": 2}}, "props": {"has_stop_button": False}}))
    assert out["untracked"] == 0
    assert [(c["unit"], c["at"], c["path"], c["before"], c["after"]) for c in out["changes"]] == [
        ("devices", {"track": BASS, "device": [0]}, "drum_pads[0].mute", False, True),
        ("song", None, "groove_pool.grooves[0].timing_amount", 0.0, 0.5),
        ("devices", {"track": LEAD, "device": [0]}, "sample.gain", 1.0, 0.5),
        ("track", {"track": KICK}, "clip_slots[2].has_stop_button", True, False),
    ]
    rack.drum_pads[1].canonical_parent = None  # what can't be placed is counted, not silently left out
    out = _record(agent, ("lom.set", {"target": {"$obj": stack.core.ctx.reg.ref(rack.drum_pads[1])},
                                      "props": {"solo": True}}), action="a-2")
    assert out["untracked"] == 1 and rack.drum_pads[1].solo


def test_with_no_action_open_deleting_is_real(stack, agent):
    _set(stack)
    kick, bass = stack.song.tracks[0], stack.song.tracks[1]
    bass.devices.append(Device("Operator"))
    kick.clip_slots[0].create_clip(4.0)
    kick.clip_slots[0].clip.create_automation_envelope(kick.mixer_device.volume)
    kick.clip_slots[1].create_clip(4.0)
    kick.clip_slots[1].clip.create_automation_envelope(kick.mixer_device.volume)
    agent.call("device.delete", device={"track": "Bass", "index": 0})
    agent.call("clip.delete", clip={"track": "Kick", "slot": 0})
    agent.call("envelope.edit", clip={"track": "Kick", "slot": 1}, action="clear_all")
    agent.call("track.delete", track="Bass")
    assert [t.name for t in stack.song.tracks] == ["Kick", "Lead"] and bass.deleted
    assert not kick.clip_slots[0].has_clip and list(bass.devices) == []
    assert not kick.clip_slots[1].clip.has_envelopes


# ---- recording what was resolved, what was set and what changes nothing -------------------------------------------------

def test_loading_onto_the_selected_track_records_that_track(stack, agent):
    _set(stack)
    stack.song.view.selected_track = stack.song.tracks[2]
    uri = agent.call("browser.search", query="operator")["results"][0]["uri"]
    out = _record(agent, ("browser.load", {"item": uri}))  # no track named: Live loads onto the selected one
    assert out["untracked"] == 0
    (ch,) = out["changes"]
    assert (ch["unit"], ch["kind"], ch["at"], ch["names"]) == ("devices", "created", {"track": LEAD, "device": [0]},
                                                               ["Operator"])


def test_playing_and_looking_arent_counted_as_untracked(stack, agent):
    _set(stack)
    out = _record(agent, ("transport.play_range", {"start": 0.0, "end": 0.25}),
                  ("lom.call", {"target": "song", "method": "stop_playing"}),
                  ("lom.call", {"target": "app_view", "method": "show_view", "args": ["Session"]}),
                  ("lom.set", {"target": "song_view", "props": {"selected_track": {"track": "Lead"}}}))
    assert out == {"changes": [], "units": out["units"], "untracked": 0}
    out = _record(agent, ("transport.play_range", {"start": 0.0, "end": 0.25, "record": True}), action="a-2")
    assert out["untracked"] == 0  # nothing is armed, so nothing records
    with stack.lock:
        stack.song.tracks[2].arm = True  # by the user
    out = _record(agent, ("transport.play_range", {"start": 0.0, "end": 0.25, "record": True}), action="a-3")
    assert out["untracked"] == 1  # recording makes takes on an armed track nobody named


def test_lom_set_and_set_data_record_exactly_what_they_set(stack, agent):
    _set(stack)
    out = _record(agent, ("lom.set", {"target": {"track": "Bass", "path": "view"}, "props": {"is_collapsed": True}}),
                  ("lom.set", {"target": {"track": "Bass"}, "props": {"mute": True}}),  # read with the track already
                  ("lom.call", {"target": {"track": "Bass"}, "method": "set_data", "args": ["notes", "hi"]}),
                  ("lom.set", {"target": "song.tracks[0]", "props": {"solo": True}}))  # a path: nothing found it
    assert out["untracked"] == 0
    assert out["changes"] == [  # each unit's own compare, in the order they were read; then the exact records
        {"unit": "track", "at": {"track": BASS}, "kind": "set", "path": "mute", "before": False, "after": True},
        {"unit": "track", "at": {"track": KICK}, "kind": "set", "path": "solo", "before": False, "after": True},
        {"unit": "track", "at": {"track": BASS}, "kind": "set", "path": "view.is_collapsed", "before": False,
         "after": True},
        {"unit": "track", "at": {"track": BASS}, "kind": "set", "path": "data:notes", "before": None, "after": "hi"},
    ]


def test_other_clients_are_never_refused_or_kept(stack, agent):
    _set(stack)
    agent.call("undo.begin", action="a-1")
    stack.client.call("track.delete", track="Bass")  # the user's own tools, while Assist records
    out = agent.call("undo.end", action="a-1")
    assert [t.name for t in stack.song.tracks] == ["Kick", "Lead"]
    assert out["changes"] == [{"unit": "track", "at": {"track": BASS}, "kind": "deleted", "path": "",
                               "before": {"unknown": True, "name": "Bass"}, "after": None}]
