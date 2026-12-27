import asyncio
import itertools
import json
import os
import sys
import threading
import time

import pytest

sys.path.insert(0, os.path.dirname(__file__))

from fake_live import make_live  # noqa: E402

from audial_live.client import LiveClient  # noqa: E402
from audial_live.remote_script.Audial.core import Core  # noqa: E402

_port_base = itertools.count(0)


class Stack:
    """The real Core (server + dispatcher + ops) on a fake Live, ticked by a thread like Live's timer."""

    def __init__(self, tmp_path, tick_s=0.001):
        self.live, self.song, self.app = make_live()
        self.song.record_dir = str(tmp_path)
        self.song.defer_routing = True  # behave like Live: routing channel lists update on the next tick
        n = next(_port_base) % 40
        self.session = tmp_path / "session.json"
        self.core = Core(lambda: self.song, lambda: self.app, live=self.live, session_path=str(self.session),
                         ports=range(19890 + n * 5, 19895 + n * 5))
        self.core.start()
        self.lock = threading.Lock()
        self._stop = False
        self.tick_s = tick_s
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        self.client = LiveClient(self.session, timeout_s=10)
        self.client.connect()

    speed = 40.0  # the fake transport runs 40x real time

    def _run(self):
        last = time.monotonic()
        while not self._stop:
            with self.lock:
                now = time.monotonic()
                self.song._tick()
                if self.song.is_playing:
                    self.song._time += (now - last) * self.song.tempo / 60.0 * self.speed
                last = now
                self.core.tick("timer")
            time.sleep(self.tick_s)

    def close(self):
        self.client.close()
        self._stop = True
        self.thread.join(2)
        self.core.stop()


@pytest.fixture
def stack(tmp_path):
    s = Stack(tmp_path)
    yield s
    s.close()


@pytest.fixture
def fake():
    return make_live()


# the MCP tools end to end: MCP server → client → socket → Core → fake Live
@pytest.fixture
def tool(stack, monkeypatch, tmp_path):
    from audial_live import server as srv
    from audial_live.live import Live
    monkeypatch.setattr(srv, "_live", Live(stack.session))
    monkeypatch.setenv("AUDIAL_LIVE_STORE", str(tmp_path / "store.json"))
    from audial_live.tools import snapshots
    monkeypatch.setattr(snapshots, "STORE", tmp_path / "store.json")

    def call(_tool, **args):
        res = asyncio.run(srv.mcp.call_tool(_tool, args))
        if res.is_error:
            raise AssertionError(res.content[0].text)
        if res.structured_content is not None:
            sc = res.structured_content
            return sc.get("result", sc) if isinstance(sc, dict) and set(sc) == {"result"} else sc
        return json.loads(res.content[0].text)

    def fails(_tool, **args):
        from mcp.server.mcpserver.exceptions import ToolError
        try:
            res = asyncio.run(srv.mcp.call_tool(_tool, args))
        except ToolError as e:
            return str(e)
        assert res.is_error, "expected the tool to fail"
        return res.content[0].text

    call.fails = fails
    yield call
    srv._live.close()


@pytest.fixture(autouse=True)
def _undo_history_dir(tmp_path, monkeypatch):
    """Keep every test's undo history under tmp_path, never the real home."""
    monkeypatch.setenv("AUDIAL_UNDO_DIR", str(tmp_path / "undo"))
