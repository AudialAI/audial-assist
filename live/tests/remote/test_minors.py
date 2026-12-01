"""Small fixes after the app's review: state pushes that fail or pile up, and turn control kept to the app."""
import pytest
from fake_live import make_live

from audial_live.client import LiveClient, LiveError
from audial_live.remote_script.Audial import core as core_mod
from audial_live.remote_script.Audial import ops_events
from audial_live.remote_script.Audial.core import Core


class StubServer:
    """Just enough server for driving the core's push with a fake clock; `behind` is each connection's unsent bytes."""

    def __init__(self):
        self.sent, self.connections, self.clients, self._q, self.behind = [], {1: object()}, {1: "audial-app"}, [], {}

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

    def backlog(self, cid):
        return self.behind.get(cid, 0)


def _subscribed_core():
    live, song, app = make_live()
    now = [100.0]
    srv = StubServer()
    core = Core(lambda: song, lambda: app, live=live, server=srv, clock=lambda: now[0])
    srv._q.append((1, {"id": 1, "op": "events.subscribe", "args": {}}))
    core.tick("timer")
    srv.sent.clear()
    return core, srv, song, now


def _events(srv):
    return [m for _, m in srv.sent if m.get("event")]


def test_a_failing_state_read_waits_for_the_push_interval(monkeypatch):
    core, srv, song, now = _subscribed_core()
    calls = []

    def broken(ctx):
        calls.append(1)
        raise RuntimeError("Live is busy")

    monkeypatch.setattr(ops_events, "state", broken)
    now[0] += 0.06
    for _ in range(4):  # four ticks 10 ms apart: one attempt, not four
        core.tick("timer")
        now[0] += 0.01
    assert len(calls) == 1


def test_a_subscriber_that_stops_reading_gets_no_pile_up_then_the_latest_state():
    core, srv, song, now = _subscribed_core()
    srv.behind[1] = core_mod.MAX_EVENT_BACKLOG + 1  # the app stopped reading
    for tempo in (121.0, 122.0, 123.0):
        song.tempo = tempo
        now[0] += 0.06
        core.tick("timer")
    assert _events(srv) == []
    srv.behind[1] = 0  # it caught up: nothing changed since, but it is owed the latest state
    now[0] += 0.06
    core.tick("timer")
    ev = _events(srv)
    assert len(ev) == 1 and ev[0]["data"]["tempo"] == 123.0
    now[0] += 0.06
    core.tick("timer")
    assert len(_events(srv)) == 1  # and only once


@pytest.fixture
def app(stack):
    c = LiveClient(stack.session, timeout_s=10, client="audial-app")
    c.connect()
    c.call("turn.config", auto=True)
    yield c
    c.close()


@pytest.fixture
def agent(stack):
    c = LiveClient(stack.session, timeout_s=10, client="audial-live/app")
    c.connect()
    yield c
    c.close()


@pytest.mark.parametrize("method", ["undo", "redo"])
def test_the_agent_cannot_undo_or_redo_inside_its_turn(stack, app, agent, method):
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    with pytest.raises(LiveError) as e:
        agent.call("lom.call", target="song", method=method)
    assert e.value.code == "TURN_OPEN"
    assert "undo" not in stack.song.undo_log and "redo" not in stack.song.undo_log
    app.call("turn.end")
    with pytest.raises(LiveError):  # its next write is a new turn: still not
        agent.call("lom.call", target="song", method=method)
    app.call("turn.config", auto=False)  # without the app, Live's own undo is the agent's to use
    agent.call("lom.call", target="song", method=method)
    assert stack.song.undo_log[-1] == method


@pytest.mark.parametrize("op,args", [("turn.config", {"auto": False}), ("turn.begin", {}), ("turn.end", {}),
                                     ("turn.undo", {"id": "t1"})])
def test_only_the_app_controls_turns(stack, app, agent, op, args):
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    with pytest.raises(LiveError) as e:
        agent.call(op, **args)
    assert e.value.code == "FORBIDDEN"
    st = agent.call("turn.status")  # reading the turn state is fine
    assert st["auto"] is True and st["open"] == "t1"


def test_live_context_tells_the_agent_its_turn_was_undone(stack, app, agent):
    agent.call("lom.set", target="song", props={"tempo": 121.0})
    assert "note" not in agent.call("context.get")
    end = app.call("turn.end")
    assert "note" not in agent.call("context.get")
    app.call("turn.undo", id=end["id"])
    ctx = agent.call("context.get")
    assert "undid your last turn" in ctx["note"] and ctx["tempo"] == 120.0


def test_a_repeating_tick_error_is_logged_once_a_few_seconds_not_every_tick(monkeypatch):
    core, srv, song, now = _subscribed_core()
    lines = []
    core.log = lines.append

    def broken(ctx):
        raise RuntimeError("Live is busy")

    monkeypatch.setattr(ops_events, "state", broken)
    for _ in range(40):  # 4 s of ticks, a push attempt every 100 ms
        now[0] += 0.1
        core.tick("timer")
    errors = [x for x in lines if "tick error" in x]
    assert 1 <= len(errors) <= 2
