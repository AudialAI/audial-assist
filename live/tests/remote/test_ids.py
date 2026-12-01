"""Stable track ids: "#n" (the control surface's object number for a track) names that track wherever a track is
taken, and keeps naming it when other tracks are added, deleted or moved."""
import pytest

from audial_live.client import LiveError


def _tracks(stack, names=("Kick", "Bass", "Lead")):
    for n in names:
        stack.song.create_midi_track(-1).name = n
    return stack.client.call("set.snapshot")["tracks"]


def test_an_id_names_the_same_track_after_a_track_is_inserted_above_it(stack):
    c = stack.client
    bass = "#%d" % _tracks(stack)[1]["ref"]
    c.call("lom.call", target="song", method="create_midi_track", args=[0])  # positions shift by one
    assert c.call("lom.get", target={"track": bass}, props=["name"])["name"] == "Bass"
    c.call("track.set", track=bass, props={"mute": True})
    assert [t.name for t in stack.song.tracks if t.mute] == ["Bass"]


def test_a_deleted_track_id_says_to_read_the_set_again(stack):
    c = stack.client
    lead = "#%d" % _tracks(stack)[2]["ref"]
    c.call("track.delete", track=lead)
    with pytest.raises(LiveError) as e:
        c.call("track.set", track=lead, props={"mute": True})
    assert "no track %s now" % lead in e.value.message and "get_set" in e.value.message


def test_an_id_of_something_that_isnt_a_track_is_refused(stack):
    c = stack.client
    _tracks(stack)
    song_ref = c.call("find", target="song")["$obj"]
    with pytest.raises(LiveError) as e:
        c.call("track.set", track="#%d" % song_ref, props={"mute": True})
    assert "no track #%d" % song_ref in e.value.message


def test_a_track_literally_named_like_an_id_is_still_found_by_name(stack):
    c = stack.client
    _tracks(stack, ("#99999",))
    assert c.call("lom.get", target={"track": "#99999"}, props=["name"])["name"] == "#99999"


def test_master_and_returns_have_ids_too(stack):
    c = stack.client
    stack.song.create_return_track()
    snap = c.call("set.snapshot")
    assert c.call("lom.get", target={"track": "#%d" % snap["master"]["ref"]}, props=["name"])["name"] == "Master"
    ret = "#%d" % snap["returns"][0]["ref"]
    assert c.call("lom.get", target={"track": ret}, props=["name"])["name"] == stack.song.return_tracks[0].name


def test_the_pushed_state_names_the_selected_track_and_the_clips_track_by_id(stack):
    song = stack.song
    t = song.create_midi_track(-1)
    t.name = "Bass"
    t.clip_slots[0].create_clip(4.0)
    song.view.selected_track = t
    song.view.detail_clip = t.clip_slots[0].clip
    ref = stack.client.call("set.snapshot")["tracks"][-1]["ref"]
    st = stack.client.call("context.get")
    assert st["selected_track"]["ref"] == ref
    assert st["detail_clip"]["track_ref"] == ref
