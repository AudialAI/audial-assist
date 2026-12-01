import itertools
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
