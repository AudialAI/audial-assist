"""Turns: the app groups everything an agent changes between two of its turns into one Live undo step."""
import time

import pytest

from audial_live.client import LiveClient, LiveError


@pytest.fixture(autouse=True)
def _agent_is_the_app_launched_server(stack):
    """These tests write through stack.client as the agent: name it like the MCP server the app starts."""
    stack.client.close()
    stack.client = LiveClient(stack.session, timeout_s=10, client="audial-live/app")
    stack.client.connect()


@pytest.fixture
def app(stack):
    c = LiveClient(stack.session, timeout_s=10, client="audial-app")
    c.connect()
    c.call("turn.config", auto=True)
    yield c
    c.close()


def _undo_marks(song):
    return [x for x in song.undo_log if x in ("begin", "end", "undo")]


def test_auto_turn_groups_writes_and_undo_reverts(stack, app):
    agent, song = stack.client, stack.song
    n_before = len(song.tracks)
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    agent.call("lom.call", target="song", method="create_midi_track", args=[-1])
    end = app.call("turn.end")
    assert end["id"] == "t1" and end["ids"] == ["t1"] and end["changed"] is True and end["writes"] == 2
    assert app.call("turn.undo", id="t1") == {"id": "t1", "undone": True}
    assert song.tempo == 120.0 and len(song.tracks) == n_before
    assert _undo_marks(song) == ["begin", "end", "undo"]


def test_reads_do_not_open_a_turn(stack, app):
    stack.client.call("lom.get", target="song", props=["tempo"])
    stack.client.call("set.snapshot")
    assert app.call("turn.status")["open"] is None
    assert app.call("turn.end")["id"] is None
    assert stack.song.undo_log == []


def test_app_connection_writes_do_not_open_a_turn(stack, app):
    app.call("lom.set", target="song", props={"tempo": 99.0})
    assert app.call("turn.status")["open"] is None
    assert stack.song.undo_log == []


def test_no_turns_unless_auto(stack):
    stack.client.call("lom.set", target="song", props={"tempo": 121.0})
    assert stack.client.call("turn.status") == {"auto": False, "open": None, "last": None}


def test_inner_undo_steps_are_skipped_during_a_turn(stack, app):
    agent, song = stack.client, stack.song
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    agent.call("arrangement.time", action="insert_silence", start=0, length=4)
    agent.call("lom.set", target="song", props={"tempo": 122.0})
    app.call("turn.end")
    assert _undo_marks(song) == ["begin", "end"]


def test_lom_call_undo_step_skipped_during_turn(stack, app):
    agent = stack.client
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    assert agent.call("lom.call", target="song", method="end_undo_step") == {"skipped": "turn open"}
    assert agent.call("lom.call", target="song", method="begin_undo_step") == {"skipped": "turn open"}
    app.call("turn.end")
    assert _undo_marks(stack.song) == ["begin", "end"]


def test_undo_refuses_when_nothing_changed(stack, app):
    stack.client.call("lom.set", target="song", props={"tempo": 120.0})
    end = app.call("turn.end")
    assert end["id"] == "t1" and end["changed"] is False
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id="t1")
    assert e.value.code == "NO_CHANGES"
    assert "undo" not in stack.song.undo_log


def test_undo_refuses_after_manual_edit(stack, app):
    stack.client.call("lom.set", target="song", props={"tempo": 121.0})
    app.call("turn.end")
    app.call("lom.set", target="song", props={"tempo": 125.0})  # stands in for the user editing the set by hand
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id="t1")
    assert e.value.code == "EDITED"
    assert "undo" not in stack.song.undo_log and stack.song.tempo == 125.0


def test_undo_refuses_while_a_turn_is_open(stack, app):
    stack.client.call("lom.set", target="song", props={"tempo": 121.0})
    app.call("turn.end")
    stack.client.call("lom.set", target="song", props={"tempo": 122.0})
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id="t1")
    assert e.value.code == "TURN_OPEN"


def test_undo_only_latest_turn(stack, app):
    agent = stack.client
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    assert app.call("turn.end")["id"] == "t1"
    agent.call("lom.set", target="song", props={"tempo": 122.0})
    assert app.call("turn.end")["id"] == "t2"
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id="t1")
    assert e.value.code == "NO_TURN"
    app.call("turn.undo", id="t2")
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id="t2")
    assert e.value.code == "NO_TURN"


def test_note_edit_counts_as_change(stack, app):
    song = stack.song
    t = song.create_midi_track(-1)
    t.clip_slots[0].create_clip(4.0)
    stack.client.call("lom.set", target="song", props={"tempo": 121.0})
    app.call("turn.end")
    from fake_live import MidiNoteSpecification
    t.clip_slots[0].clip.add_new_notes([MidiNoteSpecification(pitch=60, start_time=0.0, duration=1.0, velocity=100)])
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id="t1")
    assert e.value.code == "EDITED"


def test_turn_ends_when_app_connection_closes(stack, app):
    stack.client.call("lom.set", target="song", props={"tempo": 121.0})
    assert stack.client.call("turn.status")["open"] == "t1"
    app.close()
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        st = stack.client.call("turn.status")
        if st["open"] is None:
            break
        time.sleep(0.01)
    assert st["open"] is None and st["auto"] is False
    assert _undo_marks(stack.song)[-1] == "end"
