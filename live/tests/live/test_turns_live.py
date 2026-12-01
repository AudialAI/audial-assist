"""Turns against the real Live: one undo puts back everything an agent changed over several ticks.

Runs only with AUDIAL_LIVE=1, and only on an unsaved set (it changes the tempo and adds tracks, then undoes them).
"""
import os
import time

import pytest

from audial_live.client import LiveClient, LiveError

pytestmark = pytest.mark.live


@pytest.fixture
def pair():
    if os.environ.get("AUDIAL_LIVE") != "1":
        pytest.skip("set AUDIAL_LIVE=1 to run against Live")
    agent = LiveClient(timeout_s=20, client="audial-live/app")
    app = LiveClient(timeout_s=20, client="audial-app")
    agent.connect()
    app.connect()
    if agent.call("lom.get", target="song", props=["file_path"])["file_path"]:
        pytest.skip("open an unsaved set: this test changes the set and undoes it")
    yield agent, app
    app.call("turn.config", auto=False)
    agent.close()
    app.close()


def _state(c):
    return c.call("lom.get", target="song", props=["tempo"])["tempo"], len(c.call("set.snapshot")["tracks"])


def test_turn_undo(pair):
    agent, app = pair
    tempo0, n0 = _state(agent)
    app.call("turn.config", auto=True)
    agent.call("lom.set", target="song", props={"tempo": tempo0 + 1})
    time.sleep(0.15)
    agent.call("lom.call", target="song", method="create_midi_track", args=[-1])
    time.sleep(0.15)
    agent.call("lom.call", target="song", method="create_audio_track", args=[-1])
    time.sleep(0.15)
    end = app.call("turn.end")
    assert end["changed"] is True and end["writes"] == 3
    assert _state(agent) == (tempo0 + 1, n0 + 2)
    app.call("turn.undo", id=end["id"])
    time.sleep(0.3)
    assert _state(agent) == (tempo0, n0)

    # A change the agent didn't make (here: through the app's own connection) blocks the undo.
    agent.call("lom.set", target="song", props={"tempo": tempo0 + 2})
    end = app.call("turn.end")
    app.call("lom.set", target="song", props={"tempo": tempo0 + 3})
    time.sleep(0.15)
    with pytest.raises(LiveError) as e:
        app.call("turn.undo", id=end["id"])
    assert e.value.code == "EDITED"
    app.call("lom.set", target="song", props={"tempo": tempo0})


def test_events_live(pair):
    import json
    import socket

    agent, _app = pair
    s = json.loads(open(os.path.expanduser("~/.audial/live/session.json")).read())
    sock = socket.create_connection(("127.0.0.1", s["port"]), timeout=5)
    f = sock.makefile("rb")

    def req(i, op, **args):
        sock.sendall((json.dumps({"id": i, "op": op, "args": args}) + "\n").encode())
        while True:
            m = json.loads(f.readline())
            if m.get("id") == i:
                return m["result"]

    req(1, "hello", token=s["token"], client="audial-app")
    first = req(2, "events.subscribe")
    tempo0 = first["tempo"]
    t0 = time.monotonic()
    agent.call("lom.set", target="song", props={"tempo": tempo0 + 1})
    while True:
        m = json.loads(f.readline())
        if m.get("event") == "state" and m["data"]["tempo"] == tempo0 + 1:
            break
    assert time.monotonic() - t0 < 0.5
    agent.call("lom.set", target="song", props={"tempo": tempo0})
    sock.close()


def test_rich_turn_undo(pair):
    """A turn that adds a track, an instrument, an effect, a clip with notes and a tempo change undoes as one step."""
    agent, app = pair
    tempo0, n0 = _state(agent)
    app.call("turn.config", auto=True)
    agent.call("lom.set", target="song", props={"tempo": tempo0 + 4})
    agent.call("lom.call", target="song", method="create_midi_track", args=[-1])
    agent.call("lom.call", target={"track": n0}, method="insert_device", args=["Operator"])
    agent.call("lom.call", target={"track": n0}, method="insert_device", args=["Reverb"])
    agent.call("lom.call", target={"slot": {"track": n0, "index": 0}}, method="create_clip", args=[8.0])
    agent.call("notes.add", clip={"track": n0, "slot": 0}, notes=[[60 + k, k * 0.5, 0.5, 100] for k in range(16)])
    time.sleep(0.2)
    end = app.call("turn.end")
    assert end["ids"] == [end["id"]] and end["changed"] is True
    assert _state(agent) == (tempo0 + 4, n0 + 1)
    assert app.call("turn.undo", id=end["id"])["undone"] is True
    time.sleep(0.3)
    assert _state(agent) == (tempo0, n0)
