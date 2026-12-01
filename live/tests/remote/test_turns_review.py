"""Turns, hardened after review: hidden edits, automation, idle turns, other MCP clients, reloads, set data."""
import time

import pytest
from fake_live import Chain, Device, DeviceParameter, DrumPad

from audial_live.client import LiveClient, LiveError


def _conn(stack, name):
    c = LiveClient(stack.session, timeout_s=10, client=name)
    c.connect()
    return c


@pytest.fixture
def app(stack):
    c = _conn(stack, "audial-app")
    c.call("turn.config", auto=True)
    yield c
    c.close()


@pytest.fixture
def agent(stack):
    c = _conn(stack, "audial-live/app")  # the MCP server the app launched
    yield c
    c.close()


def _marks(song):
    return [x for x in song.undo_log if x in ("begin", "end", "undo", "redo")]


# -- C1: the set's audial.* data belongs to the app -----------------------------------------------------------------
def test_agents_cannot_write_the_apps_set_data(stack, app, agent):
    with pytest.raises(LiveError) as e:
        agent.call("lom.call", target="song", method="set_data", args=["audial.chats", '{"claude":"--x"}'])
    assert e.value.code == "FORBIDDEN"
    assert agent.call("lom.call", target="song", method="get_data", args=["audial.chats", None]) is None
    agent.call("lom.call", target="song", method="set_data", args=["mine", "ok"])  # other keys are fine
    app.call("lom.call", target="song", method="set_data", args=["audial.chats", "{}"])
    assert stack.song.get_data("audial.chats", None) == "{}"


# -- C2: verify an undo really put the set back, else redo and refuse -------------------------------------------------
def test_undo_redoes_and_refuses_when_live_undid_something_else(stack, app, agent):
    song = stack.song
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    end = app.call("turn.end")
    # the user then makes an edit that Live records as its own undo step but the fingerprint can't see
    song._undo_groups.append((song.tempo, list(song.tracks)))
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id=end["id"])
    assert e.value.code == "EDITED"
    assert _marks(song)[-2:] == ["undo", "redo"]
    assert app.call("turn.status")["last"]["undone"] is False


def _rack(song):
    t = song.create_midi_track(-1)
    p = DeviceParameter("Decay", 0.5)
    pad = DrumPad(36, "Kick", chains=[Chain("Kick", devices=[Device("Simpler", params=[p])])])
    t.devices.append(Device("Drum Rack", class_name="DrumGroupDevice", pads=[pad], chains=list(pad.chains)))
    return t, p


@pytest.mark.parametrize("edit", ["rack_param", "track_color", "clip_color", "clip_loop"])
def test_fingerprint_sees_edits_inside_racks_and_on_clips(stack, app, agent, edit):
    song = stack.song
    t, p = _rack(song)
    t.clip_slots[0].create_clip(4.0)
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    end = app.call("turn.end")
    if edit == "rack_param":
        p.value = 0.9
    elif edit == "track_color":
        t.color = 0x123456
    elif edit == "clip_color":
        t.clip_slots[0].clip.color = 0x654321
    else:
        t.clip_slots[0].clip.loop_end = 2.0
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id=end["id"])
    assert e.value.code == "EDITED"


def test_automation_playback_and_solo_do_not_block_undo(stack, app, agent):
    song = stack.song
    t, p = _rack(song)
    p.automation_state = 1
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    end = app.call("turn.end")
    p.value = 0.77  # the automation moved it while the song played
    t.solo = True  # the user soloed to listen
    assert app.call("turn.undo", id=end["id"]) == {"id": end["id"], "undone": True}
    assert song.tempo == 120.0


# -- C3: only the app's own MCP server opens turns, and an idle turn closes ------------------------------------------
def test_other_mcp_clients_do_not_open_turns(stack, app):
    stack.client.call("lom.set", target="song", props={"tempo": 121.0})  # e.g. Claude Desktop's audial-live
    assert app.call("turn.status")["open"] is None


def test_an_idle_turn_closes_and_turn_end_reports_every_live_turn(stack, app, agent):
    app.call("turn.config", auto=True, idle_s=0.2)
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    assert app.call("turn.status")["open"] == "t1"
    deadline = time.monotonic() + 2
    while app.call("turn.status")["open"] is not None and time.monotonic() < deadline:
        time.sleep(0.02)
    assert app.call("turn.status")["open"] is None
    agent.call("lom.set", target="song", props={"tempo": 122.0})
    end = app.call("turn.end")
    assert end["ids"] == ["t1", "t2"] and end["id"] == "t2"
    assert app.call("turn.end")["ids"] == []


def test_a_running_job_keeps_the_turn_open(stack, app, agent):
    app.call("turn.config", auto=True, idle_s=0.1)
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    stack.core.dispatch.has_work = lambda: True  # an export still playing
    time.sleep(0.3)
    assert app.call("turn.status")["open"] == "t1"


# -- C4: dev ops never open turns; stop and reload close the open one ------------------------------------------------
def test_dev_ops_never_open_turns(stack, app, agent):
    agent.call("dev.config", linger_ms=2)
    assert app.call("turn.status")["open"] is None


def test_core_stop_ends_the_open_turn(stack, app, agent):
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    with stack.lock:
        stack.core.stop()
    assert _marks(stack.song)[-1] == "end"


# -- I4: a copied set gets its own id --------------------------------------------------------------------------------
def test_set_ident_renew_gives_a_new_id(stack, app):
    a = app.call("set.ident", create=True)["set_id"]
    b = app.call("set.ident", renew=True)["set_id"]
    assert b != a and len(b) == 12 and stack.song.get_data("audial.set_id", None) == b
