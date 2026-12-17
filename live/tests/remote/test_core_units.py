import json
import os
import socket
import time

import pytest

from audial_live.client import LiveClient, LiveError
from audial_live.remote_script.Audial.dispatch import NOT_YET, Dispatcher, OpError, Pending
from audial_live.remote_script.Audial.framing import MAX_LINE_BYTES, FrameError, LineFramer, encode
from audial_live.remote_script.Audial.server import SocketServer

# -- framing -----------------------------------------------------------------------------------------------------------


def test_message_split_across_chunks():
    f = LineFramer()
    assert f.feed(b'{"id":1,') == []
    assert f.feed(b'"op":"ping"}\n') == [{"id": 1, "op": "ping"}]


def test_two_messages_one_chunk():
    assert LineFramer().feed(b'{"a":1}\n{"b":2}\n') == [{"a": 1}, {"b": 2}]


def test_invalid_json():
    out = LineFramer().feed(b'nope\n{"id":2}\n')
    assert out == [FrameError("BAD_ARGS", ""), {"id": 2}]


def test_oversize_line():
    f = LineFramer(max_line=100)
    out = f.feed(b"x" * 101)
    assert out == [FrameError("TOO_LARGE", "")]
    assert f.feed(b'yyy\n{"ok":1}\n') == [{"ok": 1}]
    assert MAX_LINE_BYTES == 8 * 1024 * 1024


def test_utf8_split_mid_codepoint():
    data = '{"name":"R01 · Synth"}\n'.encode()
    cut = data.index("·".encode()) + 1
    f = LineFramer()
    assert f.feed(data[:cut]) == []
    assert f.feed(data[cut:]) == [{"name": "R01 · Synth"}]


def test_encode_roundtrip():
    m = {"name": "Pad · é", "n": [1, 2.5, None]}
    assert LineFramer().feed(encode(m)) == [m]


# -- server --------------------------------------------------------------------------------------------------------


def _server(tmp_path, ports=range(19950, 19960)):
    s = SocketServer("tok", {"script_version": "9", "live_version": "12"}, str(tmp_path / "s.json"), ports=ports)
    s.start()
    return s


def _talk(server, sock, payload, want=1, polls=200):
    sock.sendall(payload)
    got, buf = [], b""
    for _ in range(polls):
        reqs = server.poll()
        for cid, msg in reqs:
            server.send(cid, {"id": msg["id"], "ok": True, "result": "echo"})
        server.flush()
        sock.setblocking(False)
        try:
            buf += sock.recv(1 << 20)
        except BlockingIOError:
            pass
        except OSError:
            break
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            got.append(json.loads(line))
        if len(got) >= want:
            break
        time.sleep(0.002)
    return got


def test_hello_right_token_and_session_file(tmp_path):
    s = _server(tmp_path)
    try:
        sock = socket.create_connection(("127.0.0.1", s.port))
        r = _talk(s, sock, b'{"id":0,"op":"hello","args":{"token":"tok"}}\n')
        assert r[0]["ok"] and r[0]["result"]["script_version"] == "9"
        r = _talk(s, sock, b'{"id":1,"op":"ping"}\n')
        assert r[0] == {"id": 1, "ok": True, "result": "echo"}
        st = os.stat(tmp_path / "s.json")
        assert st.st_mode & 0o777 == 0o600
        data = json.loads((tmp_path / "s.json").read_text())
        assert set(data) >= {"port", "token", "pid", "script_version", "live_version", "started_at"}
        assert s._sock.getsockname()[0] == "127.0.0.1"
    finally:
        s.close()
    assert not (tmp_path / "s.json").exists()


@pytest.mark.parametrize("payload", [b'{"id":0,"op":"hello","args":{"token":"bad"}}\n', b'{"id":1,"op":"ping"}\n'])
def test_auth_required(tmp_path, payload):
    s = _server(tmp_path)
    try:
        sock = socket.create_connection(("127.0.0.1", s.port))
        r = _talk(s, sock, payload)
        assert r[0]["error"]["code"] == "AUTH"
        time.sleep(0.01)
        s.flush()
        sock.setblocking(True)
        sock.settimeout(1)
        assert sock.recv(10) == b""
    finally:
        s.close()


def test_port_fallback(tmp_path):
    blocker = socket.socket()
    blocker.bind(("127.0.0.1", 19960))
    blocker.listen(1)
    try:
        s = _server(tmp_path, ports=range(19960, 19963))
        assert s.port == 19961
        s.close()
    finally:
        blocker.close()


def test_large_reply_flushed_over_polls(tmp_path):
    s = _server(tmp_path)
    try:
        sock = socket.create_connection(("127.0.0.1", s.port))
        _talk(s, sock, b'{"id":0,"op":"hello","args":{"token":"tok"}}\n')
        sock.sendall(b'{"id":1,"op":"big"}\n')
        cid = None
        for _ in range(100):
            reqs = s.poll()
            if reqs:
                cid = reqs[0][0]
                break
            time.sleep(0.002)
        big = "x" * (5 << 20)
        s.send(cid, {"id": 1, "ok": True, "result": big})
        buf = b""
        sock.setblocking(False)
        for _ in range(2000):
            s.flush()
            try:
                buf += sock.recv(1 << 20)
            except BlockingIOError:
                time.sleep(0.001)
            if buf.endswith(b"\n"):
                break
        assert json.loads(buf)["result"] == big
    finally:
        s.close()


# -- dispatcher -------------------------------------------------------------------------------------------------------


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


def _d(ops, clock=None):
    return Dispatcher(ops, ctx=None, clock=clock or Clock())


def test_single_op_and_unknown():
    d = _d({"echo": lambda c, a: a})
    d.submit(1, {"id": 5, "op": "echo", "args": {"x": 1}})
    d.submit(1, {"id": 6, "op": "nope"})
    r = d.tick()
    assert r[0] == (1, {"id": 5, "ok": True, "result": {"x": 1}})
    assert r[1][1]["error"]["code"] == "UNKNOWN_OP"


def test_exception_becomes_live_error():
    def boom(c, a):
        raise RuntimeError("boom")

    d = _d({"boom": boom, "echo": lambda c, a: 1})
    d.submit(1, {"id": 1, "op": "boom"})
    d.submit(1, {"id": 2, "op": "echo"})
    r = d.tick()
    assert r[0][1]["error"] == {"code": "LIVE_ERROR", "message": "boom", "data": {"type": "RuntimeError"}}
    assert r[1][1]["ok"]


def test_batch_refs_and_bad_ref():
    d = _d({"a": lambda c, a: {"index": 3}, "echo": lambda c, a: a})
    d.submit(1, {"id": 1, "op": "batch", "args": {"steps": [
        {"id": "a", "op": "a"}, {"id": "b", "op": "echo", "args": {"i": {"$ref": "a/index"}}}]}})
    d.submit(1, {"id": 2, "op": "batch", "args": {"steps": [{"id": "b", "op": "echo", "args": {"i": {"$ref": "zz"}}}]}})
    r = d.tick()
    assert r[0][1]["result"]["steps"]["b"] == {"i": 3}
    assert r[1][1]["error"]["code"] == "BAD_REF" and r[1][1]["error"]["step"] == "b"


def test_batch_stop_on_error_and_optional():
    calls = []

    def rec(c, a):
        calls.append(a.get("n"))
        if a.get("fail"):
            raise OpError("NOT_FOUND", "x")
        return a.get("n")

    d = _d({"rec": rec})
    d.submit(1, {"id": 1, "op": "batch", "args": {"steps": [
        {"op": "rec", "args": {"n": 1}}, {"op": "rec", "args": {"n": 2, "fail": True}}, {"op": "rec", "args": {"n": 3}}]}})
    r = d.tick()[0][1]
    assert r["error"]["step"] == "1" and calls == [1, 2]
    d.submit(1, {"id": 2, "op": "batch", "args": {"steps": [
        {"op": "rec", "args": {"n": 4, "fail": True}, "optional": True}, {"op": "rec", "args": {"n": 5}}]}})
    r = d.tick()[0][1]
    assert r["ok"] and r["result"]["steps"] == {"0": None, "1": 5} and "0" in r["result"]["errors"]


def test_pending_resolves_later_and_times_out():
    clock = Clock()
    state = {"ready": False}
    d = _d({"wait": lambda c, a: Pending(lambda dl: {"ok": 1} if state["ready"] else NOT_YET, timeout_s=1.0,
                                         hint="hint here")}, clock)
    d.submit(1, {"id": 1, "op": "wait"})
    assert d.tick() == []
    state["ready"] = True
    assert d.tick()[0][1]["result"] == {"ok": 1}
    state["ready"] = False
    d.submit(1, {"id": 2, "op": "wait"})
    assert d.tick() == []
    clock.t = 2.0
    r = d.tick()[0][1]
    assert r["error"]["code"] == "TIMEOUT" and "hint here" in r["error"]["message"]


def test_pending_inside_batch():
    state = {"n": 0}

    def later(c, a):
        def check(dl):
            state["n"] += 1
            return 42 if state["n"] >= 3 else NOT_YET
        return Pending(check)

    d = _d({"later": later, "echo": lambda c, a: a})
    d.submit(1, {"id": 1, "op": "batch", "args": {"steps": [
        {"id": "x", "op": "later"}, {"id": "y", "op": "echo", "args": {"v": {"$ref": "x"}}}]}})
    assert d.tick() == [] and d.tick() == []
    assert d.tick()[0][1]["result"]["steps"]["y"] == {"v": 42}


def test_budget_defers():
    clock = Clock()

    def slow(c, a):
        clock.t += 0.010
        return a.get("n")

    d = _d({"slow": slow}, clock)
    for i in range(5):
        d.submit(1, {"id": i, "op": "slow", "args": {"n": i}})
    assert len(d.tick(0.025)) == 3
    assert len(d.tick(0.025)) == 2


def test_order_per_connection():
    state = {"go": False}
    d = _d({"wait": lambda c, a: Pending(lambda dl: 1 if state["go"] else NOT_YET), "echo": lambda c, a: 2})
    d.submit(1, {"id": 1, "op": "wait"})
    d.submit(1, {"id": 2, "op": "echo"})
    d.submit(2, {"id": 3, "op": "echo"})
    r = d.tick()
    assert [x[1]["id"] for x in r] == [3]
    state["go"] = True
    assert [x[1]["id"] for x in d.tick()] == [1, 2]


# -- client --------------------------------------------------------------------------------------------------------


def test_stale_session_file(tmp_path):
    p = tmp_path / "s.json"
    p.write_text(json.dumps({"port": 1, "token": "t", "pid": 999999}))
    with pytest.raises(LiveError) as e:
        LiveClient(p).connect()
    assert e.value.code == "NOT_RUNNING" and "Audial" in e.value.message
    # Plugin users have no audial-live on PATH: the fix runs through uvx.
    assert "`uvx audial-live install`" in e.value.message


def test_client_pipelines_and_errors(stack):
    c = stack.client
    res = c.call_many([("ping", {})] * 100)
    assert res == [{"pong": True}] * 100
    with pytest.raises(LiveError) as e:
        c.call("lom.get", target="song.tracks[5]")
    assert e.value.code == "NOT_FOUND"


def test_linger_answers_back_to_back_requests_within_a_tick(tmp_path):
    """With Live's ticks 50 ms apart, sequential requests still get answered in a few ms (and in ~a tick without)."""
    import statistics
    import time

    from conftest import Stack

    st = Stack(tmp_path, tick_s=0.05)
    try:
        c = st.client

        def median_ms(n=15):
            c.call("ping")
            out = []
            for _ in range(n):
                t0 = time.perf_counter()
                c.call("ping")
                out.append((time.perf_counter() - t0) * 1000)
            return statistics.median(out)

        fast = median_ms()
        # a write ends the tick's linger: the next request waits for Live's next tick, when Live has applied it
        c.call("ping")
        t0 = time.perf_counter()
        c.call("lom.set", target="song", props={"tempo": 121.0})
        c.call("lom.get", target="song", props=["tempo"])
        after_write = (time.perf_counter() - t0) * 1000
        assert after_write > 30, after_write
        assert c.call("dev.config", linger_ms=0)["linger_ms"] == 0
        time.sleep(0.15)  # let the tick that is still lingering end
        slow = median_ms()
        assert fast < 10 and slow > 30, (fast, slow)
    finally:
        st.close()


def test_core_upgrades_a_server_from_before_a_reload(tmp_path):
    """A hot reload hands the new core the old SocketServer instance, built from the previous code."""
    from fake_live import make_live

    from audial_live.remote_script.Audial.core import Core

    live, song, app = make_live()
    real = SocketServer("tok", {}, str(tmp_path / "s.json"), ports=range(19970, 19975))
    legacy_cls = type("SocketServer", (object,), {k: v for k, v in SocketServer.__dict__.items()
                                                  if k not in ("client_of", "__dict__", "__weakref__")})
    old = legacy_cls.__new__(legacy_cls)
    old.__dict__.update(real.__dict__)
    del old.clients
    core = Core(lambda: song, lambda: app, live=live, server=old, session_path=str(tmp_path / "s.json"))
    assert isinstance(core.server, SocketServer)
    assert core.server.clients == {}
    core._before_write(1, "lom.set")  # no AttributeError
    core.tick("timer")


def test_reload_closes_the_open_turn_and_keeps_subscribers_and_turn_settings(tmp_path):
    """A hot reload (e.g. the app's Install button) must not strand an undo group or drop the app's subscription."""
    from fake_live import make_live

    from audial_live.remote_script.Audial import ops_turns
    from audial_live.remote_script.Audial.core import Core

    live, song, app = make_live()
    real = SocketServer("tok", {}, str(tmp_path / "s.json"), ports=range(19975, 19980))
    old = Core(lambda: song, lambda: app, live=live, server=real, session_path=str(tmp_path / "s.json"))
    ops_turns.op_config(old.ctx, {"auto": True, "idle_s": 12})
    ops_turns.auto_begin(old.ctx, "audial-live/app", "lom.set")
    old.subscribers.add(7)
    new = Core(lambda: song, lambda: app, live=live, server=real, session_path=str(tmp_path / "s.json"))
    new.adopt(old)
    assert [x for x in song.undo_log if x in ("begin", "end")] == ["begin", "end"]
    assert new.subscribers == {7}
    st = ops_turns.op_status(new.ctx, {})
    assert st["auto"] is True and st["open"] is None and st["last"]["id"] == "t1"
    assert new.ctx.cache["turns"]["idle_s"] == 12


def test_adopt_works_with_a_core_from_older_code(tmp_path):
    """The core being replaced may predate end_turn() and the newer turn fields."""
    import types

    from fake_live import make_live

    from audial_live.remote_script.Audial import ops_turns
    from audial_live.remote_script.Audial.core import Core

    live, song, app = make_live()
    real = SocketServer("tok", {}, str(tmp_path / "s.json"), ports=range(19965, 19970))
    old_ctx = types.SimpleNamespace(cache={"turns": {"auto": True, "open": {"id": "t3", "fp0": "x", "writes": 1},
                                                     "last": None, "seq": 3}}, song=song, clock=lambda: 0.0, log=print)
    song.begin_undo_step()
    old = types.SimpleNamespace(ctx=old_ctx, subscribers={5})
    new = Core(lambda: song, lambda: app, live=live, server=real, session_path=str(tmp_path / "s.json"))
    new.adopt(old)
    assert song.undo_log[-1] == "end"
    assert new.subscribers == {5}
    assert ops_turns.op_status(new.ctx, {})["last"]["id"] == "t3"
    ops_turns.idle_tick(new.ctx, 100.0, False)  # no KeyError on the old fields


def test_the_control_surface_version_is_the_packages():
    """The app compares them to decide whether Live's installed control surface needs updating."""
    import audial_live
    from audial_live.remote_script.Audial import core
    assert core.SCRIPT_VERSION == audial_live.__version__


def _core(song, app, live, real, tmp_path):
    from audial_live.remote_script.Audial.core import Core
    return Core(lambda: song, lambda: app, live=live, server=real, session_path=str(tmp_path / "s.json"))


def test_reload_keeps_track_ids_and_the_mirror_baseline(tmp_path):
    """A hot reload (the app updating the control surface) must not renumber tracks under the assistant."""
    from fake_live import make_live

    from audial_live.remote_script.Audial import ops_mirror

    live, song, app = make_live()
    real = SocketServer("tok", {}, str(tmp_path / "s.json"), ports=range(19935, 19940))
    old = _core(song, app, live, real, tmp_path)
    t = song.create_midi_track(-1)
    t.name = "Bass"
    ref = old.ctx.reg.ref(t)
    ops_mirror.op_mark(old.ctx, {})
    new = _core(song, app, live, real, tmp_path)
    new.adopt(old)
    assert new.ctx.reg.ref(t) == ref and new.ctx.reg.peek(ref) == t
    t.mute = True
    assert ops_mirror.op_changes(new.ctx, {})["lines"] == ['Track #%d "Bass": muted' % ref]


def test_reload_upgrades_a_registry_from_older_code(tmp_path):
    """0.1.1's Registry has no peek(): the adopted one gets the new class."""
    from fake_live import make_live

    from audial_live.remote_script.Audial.lom import Registry

    live, song, app = make_live()
    real = SocketServer("tok", {}, str(tmp_path / "s.json"), ports=range(19940, 19945))
    old = _core(song, app, live, real, tmp_path)
    legacy = type("Registry", (object,), {k: v for k, v in Registry.__dict__.items()
                                          if k not in ("peek", "__dict__", "__weakref__")})
    old.ctx.reg.__class__ = legacy
    t = song.create_midi_track(-1)
    ref = old.ctx.reg.ref(t)
    new = _core(song, app, live, real, tmp_path)
    new.adopt(old)
    assert new.ctx.reg.peek(ref) == t


def test_reloading_core_reloads_the_mirror_even_when_the_surface_doesnt_list_it():
    """Live keeps the surface.py it loaded at start; an older one's reload list lacks ops_mirror. Reloading core (which
    every reload does last) must bring the mirror's new code too."""
    import importlib

    from audial_live.remote_script.Audial import core, ops_mirror
    ops_mirror.MAX_LINES = 999  # stands for the old code still in memory
    importlib.reload(core)
    assert ops_mirror.MAX_LINES == 20


def test_a_failing_mirror_hook_never_blocks_a_write(stack, monkeypatch):
    """The mirror is a nice-to-have: if its code is missing or broken (a half-reloaded control surface), every write
    to Live must still go through."""
    from audial_live.client import LiveClient
    from audial_live.remote_script.Audial import ops_mirror
    monkeypatch.delattr(ops_mirror, "begin_write")
    stack.song.create_midi_track(-1)
    agent = LiveClient(stack.session, timeout_s=5, client="audial-live/app")
    agent.call("track.set", track=0, props={"mute": True})
    assert stack.song.tracks[0].mute
