"""Load surface.py the way Live does, against stand-in `Live` and `_Framework` modules, and drive a few ticks."""
import importlib
import json
import sys
import types

from fake_live import make_live

from audial_live.client import LiveClient


class _ControlSurface(object):
    def __init__(self, c_instance):
        self._c = c_instance
        self.logged = []

    def song(self):
        return self._c.song()

    def log_message(self, msg):
        self.logged.append(msg)

    def update_display(self):
        pass

    def disconnect(self):
        pass


class _Timer(object):
    instances = []

    def __init__(self, callback, interval, repeat):
        self.callback, self.interval, self.repeat, self.running = callback, interval, repeat, False
        _Timer.instances.append(self)

    def start(self):
        self.running = True

    def stop(self):
        self.running = False


def test_surface_loads_and_serves(tmp_path, monkeypatch):
    live, song, app = make_live()
    live.Base = types.SimpleNamespace(Timer=_Timer)
    fw = types.ModuleType("_Framework")
    cs = types.ModuleType("_Framework.ControlSurface")
    cs.ControlSurface = _ControlSurface
    monkeypatch.setitem(sys.modules, "Live", live)
    monkeypatch.setitem(sys.modules, "_Framework", fw)
    monkeypatch.setitem(sys.modules, "_Framework.ControlSurface", cs)
    from audial_live.remote_script.Audial import core as core_mod

    monkeypatch.setattr(core_mod, "SESSION_PATH", str(tmp_path / "s.json"))
    surface_mod = importlib.import_module("audial_live.remote_script.Audial.surface")
    importlib.reload(surface_mod)
    pkg = importlib.import_module("audial_live.remote_script.Audial")
    # A starting surface asks the launcher to open Audial Assist, which reads the real ~/.audial/live/open-app.json and
    # runs `open -g -b <bundle id>`. Here it must only be asked: the real one opened the app on the developer's computer
    # every time the tests ran.
    from audial_live.remote_script.Audial import launcher

    asked = []
    monkeypatch.setattr(launcher, "open_app_if_requested", lambda *a, **kw: asked.append(True) or False)
    monkeypatch.setattr(launcher, "_STARTED", [])  # a Live that has just started
    c_instance = types.SimpleNamespace(song=lambda: song)
    # Core picks ports 9890-9899 by default; use a private range for the test
    orig = core_mod.Core.__init__

    def init(self, *a, **kw):
        kw.setdefault("ports", range(19980, 19990))
        kw.setdefault("session_path", str(tmp_path / "s.json"))
        orig(self, *a, **kw)

    monkeypatch.setattr(core_mod.Core, "__init__", init)
    surf = pkg.create_instance(c_instance)
    try:
        assert surf._core is not None, surf.logged
        assert asked == [True]  # the surface asks once, at start
        assert surf._core.features.get("timer") == "1 ms"
        sess = json.loads((tmp_path / "s.json").read_text())
        client = LiveClient(tmp_path / "s.json", timeout_s=5)
        import threading
        import time

        stop = []

        def ticker():
            while not stop:
                surf._on_timer()
                time.sleep(0.001)

        th = threading.Thread(target=ticker, daemon=True)
        th.start()
        hello = client.connect()
        assert hello["script_version"] == "0.1.10"
        assert hello["live_version"] == "12.4.16"
        assert client.call("ping") == {"pong": True}
        assert client.call("song.info")["tempo"] == 120.0
        # hot reload keeps the connection open
        assert client.call("dev.reload") == {"reloading": True}
        time.sleep(0.05)
        assert client.call("ping") == {"pong": True}
        stop.append(1)
        th.join(1)
        client.close()
        assert sess["port"] >= 19980
    finally:
        surf.disconnect()
