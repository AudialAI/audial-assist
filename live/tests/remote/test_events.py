"""State events pushed to subscribed connections, the set's own id, and the live context."""
import json
import socket
import time

import pytest
from fake_live import MidiNoteSpecification, make_live

from audial_live.client import LiveClient
from audial_live.remote_script.Audial.core import Core

STATE_KEYS = {"tempo", "playing", "position", "signature", "file_path", "name", "set_id", "selected_track",
              "detail_clip", "turn"}


class Raw:
    """A bare connection that keeps every line, so pushed events can be read."""

    def __init__(self, session, client="audial-app"):
        s = json.loads(open(session).read())
        self.sock = socket.create_connection(("127.0.0.1", s["port"]), timeout=5)
        self.f = self.sock.makefile("rb")
        self.n = 0
        self.events = []
        self.request("hello", token=s["token"], client=client)

    def request(self, op, **args):
        self.n += 1
        self.sock.sendall((json.dumps({"id": self.n, "op": op, "args": args}) + "\n").encode())
        while True:
            msg = json.loads(self.f.readline())
            if msg.get("id") == self.n:
                return msg["result"]
            self.events.append(msg)

    def next_event(self, timeout=2.0):
        self.sock.settimeout(timeout)
        return json.loads(self.f.readline())

    def close(self):
        self.sock.close()


@pytest.fixture
def raw(stack):
    r = Raw(stack.session)
    yield r
    r.close()


def test_subscribe_returns_state_and_pushes_changes(stack, raw):
    first = raw.request("events.subscribe")
    assert set(first) == STATE_KEYS and first["tempo"] == 120.0 and first["playing"] is False
    stack.client.call("lom.set", target="song", props={"tempo": 121.0})
    ev = raw.next_event()
    assert ev["event"] == "state" and "id" not in ev and ev["data"]["tempo"] == 121.0


def test_unsubscribed_connections_get_no_events(stack, raw):
    stack.client.call("lom.set", target="song", props={"tempo": 121.0})
    time.sleep(0.15)
    raw.sock.settimeout(0.2)
    with pytest.raises(socket.timeout):
        raw.f.readline()


def test_set_ident_creates_once_and_persists(stack):
    a = stack.client.call("set.ident", create=True)
    b = stack.client.call("set.ident", create=True)
    assert a["set_id"] == b["set_id"] and len(a["set_id"]) == 12
    assert stack.song.get_data("audial.set_id", None) == a["set_id"]
    assert a["file_path"] == "" and a["name"] == ""


def test_set_ident_without_create_reports_none(stack):
    assert stack.client.call("set.ident")["set_id"] is None


def test_selected_track_and_detail_clip_session_and_arrangement(stack, raw):
    song = stack.song
    t = song.create_midi_track(-1)
    t.name = "Bass"
    t.clip_slots[2].create_clip(8.0)
    t.clip_slots[2].clip.name = "Riff"
    song.view.selected_track = t
    song.view.detail_clip = t.clip_slots[2].clip
    st = raw.request("events.subscribe")
    ref = st["selected_track"]["ref"]
    assert isinstance(ref, int)
    assert st["selected_track"] == {"index": len(song.tracks) - 1, "ref": ref, "name": "Bass", "kind": "midi"}
    assert st["detail_clip"] == {"track": len(song.tracks) - 1, "track_ref": ref, "track_name": "Bass", "slot": 2,
                                 "start": None, "name": "Riff", "length": 8.0, "is_midi": True}
    song.view.selected_track = song.master_track
    master = raw.request("events.subscribe")["selected_track"]
    assert {k: master[k] for k in ("index", "name", "kind")} == {"index": None, "name": "Master", "kind": "master"}


def test_context_get_counts_notes(stack):
    song = stack.song
    t = song.create_midi_track(-1)
    t.clip_slots[0].create_clip(4.0)
    clip = t.clip_slots[0].clip
    clip.add_new_notes([MidiNoteSpecification(60, 0.0, 1.0), MidiNoteSpecification(64, 1.0, 1.0)])
    song.view.detail_clip = clip
    ctx = stack.client.call("context.get")
    assert STATE_KEYS <= set(ctx) and ctx["clip_notes"] == 2


def test_turn_state_in_events(stack, raw):
    raw.request("turn.config", auto=True)
    raw.request("events.subscribe")
    agent = LiveClient(stack.session, timeout_s=5, client="audial-live/app")
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    agent.close()
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        ev = raw.next_event()
        if ev["data"]["turn"]["open"] == "t1":
            break
    assert ev["data"]["turn"] == {"open": "t1", "last": None}


def test_client_ignores_events(stack, raw):
    """A connection that is subscribed still gets the right replies from the plain client."""
    c = LiveClient(stack.session, timeout_s=5)
    c.connect()
    c.call("events.subscribe")
    c.call("lom.set", target="song", props={"tempo": 121.0})
    time.sleep(0.15)
    assert c.call("lom.get", target="song", props=["tempo"]) == {"tempo": 121.0}
    c.close()


class StubServer:
    """Just enough server for driving the core's push with a fake clock."""

    def __init__(self):
        self.sent, self.connections, self.clients, self._q = [], {1: object()}, {1: "audial-app"}, []

    def poll(self):
        q, self._q = self._q, []
        return q

    def closed_connections(self):
        return []

    def send(self, cid, msg):
        self.sent.append((cid, msg))

    def flush(self):
        pass

    def wait(self, timeout):
        return False

    def client_of(self, cid):
        return self.clients.get(cid)


def test_push_throttled_to_50ms_and_only_on_change():
    live, song, app = make_live()
    now = [100.0]
    srv = StubServer()
    core = Core(lambda: song, lambda: app, live=live, server=srv, clock=lambda: now[0])
    srv._q.append((1, {"id": 1, "op": "events.subscribe", "args": {}}))
    core.tick("timer")
    srv.sent.clear()
    song.tempo = 121.0
    now[0] += 0.01
    core.tick("timer")
    assert [m for _, m in srv.sent if m.get("event")] == []  # 10 ms after the last push: wait
    now[0] += 0.05
    core.tick("timer")
    events = [m for _, m in srv.sent if m.get("event")]
    assert len(events) == 1 and events[0]["data"]["tempo"] == 121.0
    now[0] += 0.1
    core.tick("timer")
    assert len([m for _, m in srv.sent if m.get("event")]) == 1  # nothing changed: nothing sent
