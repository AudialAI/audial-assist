"""The Audial Remote Script's engine: socket server + dispatcher + ops, driven by Live's main-thread ticks."""
import importlib
import os
import sys
import time
from collections import deque

from . import (
    lom,
    ops_browser,
    ops_dev,
    ops_env,
    ops_events,
    ops_keep,
    ops_media,
    ops_mirror,
    ops_notes,
    ops_set,
    ops_turns,
    ops_undo,
    ops_undo_apply,
)
from .dispatch import TICK_BUDGET_S, Dispatcher
from .server import SocketServer

# Live keeps the surface.py it loaded at start, and a hot reload re-imports only the modules that copy lists, then
# this one. Modules added since (ops_keep, ops_mirror, ops_undo, ops_undo_apply) are reloaded here, so they never stay at
# the code first loaded. ops_keep goes first: ops_undo takes names from it, and ops_undo_apply from both.
for _late in (ops_keep, ops_mirror, ops_undo, ops_undo_apply):
    importlib.reload(_late)

SCRIPT_VERSION = "0.1.12"
SESSION_PATH = os.path.join(os.path.expanduser("~"), ".audial", "live", "session.json")
LINGER_S = 0.002  # after a reply, wait up to this long for the client's next request ...
LINGER_MAX_S = 0.008  # ... for at most this much of each tick in total
ERROR_LOG_EVERY_S = 5.0  # the same tick error is logged at most this often (Live's log isn't flooded)
MAX_EVENT_BACKLOG = 256 << 10  # a subscriber with this much unsent gets no new state until it catches up


class Core(object):
    version = SCRIPT_VERSION

    def __init__(self, song_fn, app_fn, live=None, server=None, log=None, session_path=SESSION_PATH, ports=None,
                 clock=time.monotonic):
        self.log = log or (lambda msg: None)
        self.clock = clock
        self.live = live
        self.features = {}
        self.ctx = lom.Ctx(song_fn, app_fn, live=live, log=self.log, clock=clock,
                           config={"budget_s": TICK_BUDGET_S, "linger_s": LINGER_S,
                                   "linger_max_s": LINGER_MAX_S})
        ops = {}
        for table in (lom.OPS, ops_set.OPS, ops_notes.OPS, ops_browser.OPS, ops_media.OPS, ops_env.OPS, ops_turns.OPS,
                      ops_events.OPS, ops_mirror.OPS, ops_undo.OPS, ops_undo_apply.OPS):
            ops.update(table)
        ops.update(ops_dev.make(self))
        ops.update(ops_events.make(self))
        self.subscribers = set()  # connections that get state events
        self.last_state = None
        self.last_push = None
        self.behind = set()  # subscribers skipped while they weren't reading: owed the latest state
        self._tick_error = {"what": None, "at": None, "repeats": 0}
        self.dispatch = Dispatcher(ops, ctx=self.ctx, clock=clock)
        self.intervals = {}
        self.slices = deque(maxlen=500)
        self._last = {}
        self._busy = False
        self.reload_requested = False
        if server is None:
            kw = {"ports": ports} if ports is not None else {}
            server = SocketServer(os.urandom(24).hex(), self.info, session_path, log=self.log, **kw)
        else:
            # A hot reload passes the previous core's server, built from the previous code: move it onto this code's
            # class (its sockets and connections stay) and add what newer versions keep per server.
            if type(server) is not SocketServer and type(server).__name__ == "SocketServer":
                server.__class__ = SocketServer
            if not hasattr(server, "clients"):
                server.clients = {}
            server._info = self.info
        self.server = server
        self.dispatch.before_write = self._before_write
        self.dispatch.after_write = self._after_write
        self.ctx.current_client = lambda: self.server.client_of(self.dispatch.cid)
        # an undo action belongs to the connection that began it, while that one is open (ops_undo)
        self.ctx.current_cid = lambda: self.dispatch.cid
        self.ctx.client_of = lambda cid: self.server.client_of(cid)

    def _before_write(self, cid, op):
        client = self.server.client_of(cid)
        try:  # the mirror must never block a write (its code may even be missing after a partial reload)
            ops_mirror.begin_write(self.ctx, client, op)
        except Exception as e:
            self.log("Audial: mirror: %r" % (e,))
        try:
            ops_undo.begin_write(self.ctx, client, op)
        except Exception as e:
            self.log("Audial: undo: %r" % (e,))
        try:  # what the op adds while a browser load is in flight is Assist's, not the item landing
            ops_keep.begin_write(self.ctx)
        except Exception as e:
            self.log("Audial: load: %r" % (e,))
        ops_turns.auto_begin(self.ctx, client, op)

    def _after_write(self, cid, op, ok):
        try:
            ops_keep.end_write(self.ctx)
        except Exception as e:
            self.log("Audial: load: %r" % (e,))
        try:  # an undo record counts the writes that resolved nothing in Live
            ops_undo.end_write(self.ctx, self.server.client_of(cid), op, ok)
        except Exception as e:
            self.log("Audial: undo: %r" % (e,))

    def start(self):
        return self.server.start()

    def _serve(self, budget):
        """Read what is ready, run queued work for up to `budget`, send replies. True if anything came or went."""
        server, dispatch = self.server, self.dispatch
        active = False
        for cid, msg in server.poll():
            dispatch.submit(cid, msg)
            active = True
        for cid in server.closed_connections():
            dispatch.drop(cid)
            self.subscribers.discard(cid)
            self.behind.discard(cid)
            if server.clients.pop(cid, None) == ops_turns.APP_CLIENT:
                # The app quit or lost Live: never leave an undo group open with nobody to close it.
                try:
                    ops_turns.op_config(self.ctx, {"auto": False})
                except Exception as e:
                    self.log("Audial: could not end the turn: %r" % (e,))
            if not server.connections:
                self.ctx.reg.clear()
                self.ctx.cache.pop("mirror", None)  # its tracks are keyed by the refs just dropped
                self.ctx.cache.pop("mirror_touch", None)
        if dispatch.has_work():
            t0 = self.clock()
            for cid, reply in dispatch.tick(budget):
                server.send(cid, reply)
                active = True
            self.slices.append(self.clock() - t0)
        server.flush()
        return active

    def _push(self):
        """Send the state to subscribers when it changed, at most every PUSH_INTERVAL_S. A subscriber that isn't
        reading gets nothing queued (states are latest-wins); it is sent the latest once it has caught up."""
        now = self.clock()
        if self.last_push is not None and now - self.last_push < ops_events.PUSH_INTERVAL_S:
            return
        self.last_push = now  # before reading: a state() that raises waits for the next interval too
        st = ops_events.state(self.ctx)
        changed = st != self.last_state
        self.last_state = st
        targets = self.subscribers if changed else (self.behind & self.subscribers)
        if not targets:
            self.behind.clear()
            return
        backlog = getattr(self.server, "backlog", None)
        msg = {"event": "state", "data": st}
        behind = set()
        for cid in targets:  # closed connections leave the set in _serve; send() ignores unknown ids
            if backlog is not None and backlog(cid) > MAX_EVENT_BACKLOG:
                behind.add(cid)
            else:
                self.server.send(cid, msg)
        self.behind = behind
        self.server.flush()

    def _log_tick_error(self, e):
        what, now, last = repr(e), self.clock(), self._tick_error
        if what == last["what"] and now - last["at"] < ERROR_LOG_EVERY_S:
            last["repeats"] += 1
            return
        more = " (%d more since the last report)" % last["repeats"] if what == last["what"] and last["repeats"] else ""
        self.log("Audial tick error: %s%s" % (what, more))
        self._tick_error = {"what": what, "at": now, "repeats": 0}

    def cleanup(self):
        """Remove Live listeners this core added (before a reload or shutdown)."""
        try:
            ops_env.cleanup(self.ctx)
        except Exception:
            pass

    def stop(self):
        self.end_turn()
        self.cleanup()
        self.server.close()

    def end_turn(self):
        """Close an open turn's undo group (before a reload or shutdown nobody else would)."""
        try:
            ops_turns.end_if_open(self.ctx)
        except Exception as e:
            self.log("Audial: could not end the turn: %r" % (e,))

    def adopt(self, old):
        """Take over from the core a hot reload replaces: its open turn is closed, and the app's subscription and
        turn settings carry on (the app's connection stays open across the reload)."""
        try:
            ops_turns.end_if_open(old.ctx)  # this code's turns module: the old core may predate end_turn()
        except Exception as e:
            self.log("Audial: could not end the old core's turn: %r" % (e,))
        self.subscribers = set(getattr(old, "subscribers", ()))
        st = old.ctx.cache.get("turns")
        if st is not None:
            self.ctx.cache["turns"] = st
        # Track ids (#n) are registry numbers: keep the registry, so a reload never renumbers tracks under the
        # assistant, and with it the mirror's baseline (whose tracks are keyed by those numbers). An older registry
        # takes this code's class (methods only; the data stays).
        reg = getattr(old.ctx, "reg", None)
        if reg is not None:
            try:
                reg.__class__ = lom.Registry
                self.ctx.reg = reg
            except Exception as e:
                self.log("Audial: could not keep track ids across the reload: %r" % (e,))
            else:
                mirror = old.ctx.cache.get("mirror")
                if mirror is not None:
                    self.ctx.cache["mirror"] = mirror

    def info(self):
        app = None
        try:
            app = self.ctx.app
        except Exception:
            pass
        live_version = None
        if app is not None:
            try:
                live_version = "%d.%d.%d" % (app.get_major_version(), app.get_minor_version(), app.get_bugfix_version())
            except Exception:
                pass
        feats = dict(self.features)
        live = self.live
        if live is not None:
            for name, holder in (("create_audio_clip", "Track.Track"), ("create_midi_clip", "Track.Track"),
                                 ("insert_device", "Track.Track"), ("begin_undo_step", "Song.Song"),
                                 ("note_specification", "Clip.MidiNoteSpecification")):
                mod, _, cls = holder.partition(".")
                try:
                    obj = getattr(getattr(live, mod), cls)
                    feats[name] = True if name == "note_specification" else hasattr(obj, name)
                except Exception:
                    feats[name] = False
        feats["dev_exec"] = os.path.exists(ops_dev.DEV_EXEC_FLAG)
        ops = self.dispatch.ops
        feats["locators"] = "cue.add" in ops and "cue.delete" in ops  # named locators (import_audio's project)
        return {
            "script_version": SCRIPT_VERSION,
            "live_version": live_version,
            "python": sys.version.split()[0],
            "features": feats,
            "port": getattr(self.server, "port", None) if hasattr(self, "server") else None,
        }

    def tick(self, source):
        if self._busy:
            return
        self._busy = True
        try:
            now = self.clock()
            last = self._last.get(source)
            if last is not None:
                self.intervals.setdefault(source, deque(maxlen=300)).append(now - last)
            self._last[source] = now
            cfg = self.ctx.config
            budget = cfg.get("budget_s", TICK_BUDGET_S)
            self.dispatch.wrote = False
            active = self._serve(budget)
            # Linger: a client that just got a reply usually sends its next request within a millisecond, so wait
            # briefly for it instead of leaving it to the next tick (~10 ms away). Capped per tick, so Live's own
            # work on the main thread always gets most of the time — and only while this tick has just read: Live
            # applies many changes between ticks, so a request after a write must see the next tick.
            linger, cap = cfg.get("linger_s", LINGER_S), cfg.get("linger_max_s", LINGER_MAX_S)
            while active and linger > 0 and not self.dispatch.wrote:
                left = cap - (self.clock() - now)
                if left <= 0 or not self.server.wait(min(linger, left)):
                    break
                active = self._serve(min(budget, max(left, 0.001)))
            ops_turns.idle_tick(self.ctx, self.clock(), self.dispatch.has_work())
            ops_keep.tidy_load(self.ctx)  # a browser load that timed out: has it landed since?
            if self.subscribers:
                self._push()
        except Exception as e:  # never let a bug take down Live's tick
            self._log_tick_error(e)
        finally:
            self._busy = False
