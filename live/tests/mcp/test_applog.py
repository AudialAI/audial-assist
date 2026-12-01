"""The action log the MCP server sends to the desktop app, the live_context tool, and `doctor --json`."""
import asyncio
import json
import os
import shutil
import socketserver
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler

import pytest

from audial_live import server as srv
from audial_live.applog import AppLog
from audial_live.live import Live


class _Hub(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def _hub():
    d = tempfile.mkdtemp(dir="/tmp")  # unix socket paths must stay short
    path = os.path.join(d, "hub.sock")
    got = []

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            n = int(self.headers.get("content-length", 0))
            got.append((self.path, json.loads(self.rfile.read(n))))
            self.send_response(204)
            self.send_header("content-length", "0")
            self.end_headers()

        def log_message(self, *a):
            pass

        def address_string(self):
            return "hub"

    s = _Hub(path, H)
    threading.Thread(target=s.serve_forever, daemon=True).start()
    return s, path, got, d


def _wait(pred, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.01)
    return False


def test_tool_calls_emit_start_and_end(stack, monkeypatch):
    hub, path, got, d = _hub()
    try:
        monkeypatch.setattr(srv, "_live", Live(stack.session))
        monkeypatch.setattr(srv, "applog", AppLog(path))
        res = asyncio.run(srv.mcp.call_tool("get_set", {}))
        assert not res.is_error
        assert _wait(lambda: len(got) >= 2)
        (p1, start), (p2, end) = got[:2]
        assert p1 == p2 == "/log"
        assert start["type"] == "tool" and start["phase"] == "start" and start["tool"] == "get_set"
        assert start["kind"] == "read" and start["title"] == "Read the whole set" and start["call"] == end["call"]
        assert end["phase"] == "end" and end["ok"] is True and end["ms"] > 0 and isinstance(end["summary"], str)
        assert len(end["summary"]) <= 300
    finally:
        hub.shutdown()
        srv._live.close()
        shutil.rmtree(d, ignore_errors=True)


def test_failed_tool_call_logs_the_error(stack, monkeypatch):
    hub, path, got, d = _hub()
    try:
        monkeypatch.setattr(srv, "_live", Live(stack.session))
        monkeypatch.setattr(srv, "applog", AppLog(path))
        from mcp.server.mcpserver.exceptions import ToolError
        try:
            res = asyncio.run(srv.mcp.call_tool("delete_tracks", {"tracks": ["no such track"]}))
            assert res.is_error
        except ToolError:
            pass
        assert _wait(lambda: any(e["phase"] == "end" for _, e in got))
        end = [e for _, e in got if e["phase"] == "end"][0]
        assert end["ok"] is False and end["error"] and end["kind"] == "destructive"
    finally:
        hub.shutdown()
        srv._live.close()
        shutil.rmtree(d, ignore_errors=True)


def test_emit_never_blocks_without_server():
    log = AppLog("/tmp/no-such-dir-audial/hub.sock")
    t0 = time.perf_counter()
    for i in range(1000):
        log.emit({"type": "tool", "phase": "start", "call": i})
    assert time.perf_counter() - t0 < 0.05


def test_windows_named_pipe_carries_the_same_http(monkeypatch):
    """On Windows the app listens on a named pipe (\\\\.\\pipe\\…), opened like a file. Here the "pipe" is this
    test's Unix hub, opened as a duplex file the same way, so the file-based path is what carries the events."""
    import socket

    from audial_live import applog

    hub, path, got, d = _hub()
    opened = []

    def open_pipe(name):
        opened.append(name)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(path)
        return s.makefile("rwb", buffering=0)

    try:
        monkeypatch.setattr(applog, "_open_pipe", open_pipe)
        log = AppLog(r"\\.\pipe\audial-assist-0123456789abcdef")
        for i in range(3):
            log.emit({"type": "tool", "phase": "start", "call": i})
        assert _wait(lambda: len(got) == 3)
        assert [e["call"] for _, e in got] == [0, 1, 2] and all(p == "/log" for p, _ in got)
        assert opened == [r"\\.\pipe\audial-assist-0123456789abcdef"]  # one connection, kept for every event
    finally:
        hub.shutdown()
        shutil.rmtree(d, ignore_errors=True)


def test_disabled_without_socket():
    log = AppLog(None)
    log.emit({"type": "tool"})
    assert log.enabled is False


def test_args_truncated():
    from audial_live.applog import trim

    out = trim({"name": "x" * 500, "notes": list(range(100)), "nested": {"s": "y" * 300}, "n": 3})
    assert len(out["name"]) <= 201 and len(out["notes"]) == 21 and out["notes"][-1] == "… 80 more"
    assert len(out["nested"]["s"]) <= 201 and out["n"] == 3


def test_live_context_tool(tool, stack):
    t = stack.song.create_midi_track(-1)
    t.name = "Bass"
    stack.song.view.selected_track = t
    ctx = tool("live_context")
    assert ctx["tempo"] == 120.0 and ctx["selected_track"]["name"] == "Bass" and "clip_notes" in ctx


def test_doctor_json_shape(stack, capsys, monkeypatch):
    from audial_live import cli

    monkeypatch.setattr(cli, "DEFAULT_SESSION", stack.session)
    with pytest.raises(SystemExit):
        cli.main(["doctor", "--json"])
    out = json.loads(capsys.readouterr().out)
    assert set(out) == {"prefs", "user_library", "script", "package", "live", "error"}
    assert out["live"]["version"] == "12.4.16" and out["live"]["round_trip_ms"] >= 0 and out["error"] is None


@pytest.fixture
def tool(stack, monkeypatch):
    monkeypatch.setattr(srv, "_live", Live(stack.session))

    def call(_tool, **args):
        res = asyncio.run(srv.mcp.call_tool(_tool, args))
        assert not res.is_error, res.content[0].text
        sc = res.structured_content
        if sc is None:
            return json.loads(res.content[0].text)
        return sc.get("result", sc) if isinstance(sc, dict) and set(sc) == {"result"} else sc

    yield call
    srv._live.close()


def test_mcp_server_names_itself_for_the_app(monkeypatch):
    from audial_live.live import Live

    assert Live("/nonexistent", client="audial-live/app").client.client_name == "audial-live/app"
    monkeypatch.setenv("AUDIAL_APP_SOCKET", "/tmp/x.sock")
    monkeypatch.setattr(srv, "_live", None)
    assert srv.live().client.client_name == "audial-live/app"
    monkeypatch.delenv("AUDIAL_APP_SOCKET")
    monkeypatch.setattr(srv, "_live", None)
    assert srv.live().client.client_name == "audial-live"
    monkeypatch.setattr(srv, "_live", None)


def test_set_data_tool_refuses_the_apps_keys(stack, monkeypatch):
    from mcp.server.mcpserver.exceptions import ToolError

    monkeypatch.setattr(srv, "_live", Live(stack.session))
    try:
        res = asyncio.run(srv.mcp.call_tool("set_data", {"key": "audial.chats", "value": "x"}))
        msg = res.content[0].text if res.is_error else ""
    except ToolError as e:
        msg = str(e)
    assert "reserved" in msg
    assert stack.song.get_data("audial.chats", None) is None
    srv._live.close()
