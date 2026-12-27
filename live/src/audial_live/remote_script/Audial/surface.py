"""Live control surface for Audial. The only module that imports Live's own Python packages.

Ticks come from Live's display timer (~10 Hz) and, when Live offers one, a faster Live.Base.Timer. Every tick
polls the socket and runs queued work on Live's main thread for at most the slice budget.
"""
import importlib
import sys
import traceback

import Live  # noqa: F401  (Live's embedded module)
from _Framework.ControlSurface import ControlSurface

from . import core as _core

_PKG = __name__.rpartition(".")[0]
_RELOAD_ORDER = ("framing", "dispatch", "ops_turns", "lom", "ops_keep", "ops_set", "ops_notes", "ops_browser", "ops_media",
                 "ops_env", "ops_events", "ops_mirror", "ops_undo", "ops_undo_apply", "ops_dev", "server", "core")
TIMER_INTERVAL_MS = 1


class AudialSurface(ControlSurface):
    def __init__(self, c_instance):
        ControlSurface.__init__(self, c_instance)
        self._core = None
        self._timer = None
        try:
            self._core = _core.Core(self.song, Live.Application.get_application, live=Live, log=self.log_message)
            port = self._core.start()
            self.log_message("Audial %s listening on 127.0.0.1:%d" % (_core.SCRIPT_VERSION, port))
        except Exception:
            self.log_message("Audial failed to start: " + traceback.format_exc())
            return
        self._start_timer()
        try:
            from . import launcher
            launcher.open_app_when_live_starts()
        except Exception:
            pass

    def _start_timer(self):
        timer_cls = getattr(getattr(Live, "Base", None), "Timer", None)
        if timer_cls is None:
            self._core.features["timer"] = "not available"
            return
        try:
            self._timer = timer_cls(callback=self._on_timer, interval=TIMER_INTERVAL_MS, repeat=True)
            self._timer.start()
            self._core.features["timer"] = "%d ms" % TIMER_INTERVAL_MS
        except Exception as e:
            self._timer = None
            self._core.features["timer"] = "failed: %r" % (e,)

    def _on_timer(self):
        c = self._core
        if c is not None:
            c.tick("timer")
            if c.reload_requested:
                self._reload()

    def update_display(self):
        ControlSurface.update_display(self)
        c = self._core
        if c is not None:
            c.tick("display")
            if c.reload_requested:
                self._reload()

    def _reload(self):
        """Re-import the engine modules from disk and rebuild the core; connections stay open."""
        old = self._core
        old.reload_requested = False
        try:
            old.server.flush()
            old.cleanup()
            mod = None
            for name in _RELOAD_ORDER:
                full = _PKG + "." + name
                if full in sys.modules:
                    mod = importlib.reload(sys.modules[full])
            new = mod.Core(self.song, Live.Application.get_application, live=Live, log=self.log_message,
                           server=old.server)
            new.features.update({k: v for k, v in old.features.items() if k == "timer"})
            if hasattr(new, "adopt"):
                new.adopt(old)
            self._core = new
            self.log_message("Audial reloaded (%s)" % new.version)
        except Exception:
            self._core = old
            self.log_message("Audial reload failed: " + traceback.format_exc())

    def disconnect(self):
        if self._timer is not None:
            try:
                self._timer.stop()
            except Exception:
                pass
            self._timer = None
        if self._core is not None:
            try:
                self._core.stop()
            except Exception:
                pass
            self._core = None
        ControlSurface.disconnect(self)
