"""Turns: everything an agent changes between two of its turns becomes one Live undo step, so the app can undo
the latest turn.

Live (12.4) keeps one undo step open across ticks between song.begin_undo_step() and end_undo_step(), but inner
steps do not nest: an inner end_undo_step() closes the outer group. So while a turn is open, every other begin/end
(ours in ops_set, or an agent's through lom.call) is skipped.

A turn opens on the first write from the MCP server the app launched (client "audial-live/app"), once the app has
switched turns on (turn.config auto). It closes when the app ends it (the agent's turn is over), when the agent has
written nothing for idle_s with no job running (an interrupted turn must not swallow the user's later edits), when
the app's connection goes, or when this core stops or reloads.

Undo is refused when a later turn exists, when the turn changed nothing, or when the set changed since the turn
ended (fingerprint). After song.undo() the set must match how it was before the turn; if it doesn't (Live undid
something the fingerprint can't see, such as the user's own edit), the undo is redone and refused.
"""
import hashlib
import json

from .dispatch import NOT_YET, OpError, Pending

APP_CLIENT = "audial-app"
APP_SERVER_CLIENT = "audial-live/app"  # the audial-live MCP server started by the app (AUDIAL_APP_SOCKET set)
_EXEMPT = ("turn.", "events.", "set.ident", "context.", "dev.", "undo.")
IDLE_S = 30.0
VERIFY_S = 0.5
MAX_NOTE_CLIPS = 400
MAX_DEPTH = 4


_DEFAULTS = (("auto", False), ("open", None), ("last", None), ("seq", 0), ("closed", None), ("idle_s", IDLE_S))


def _st(ctx):
    st = ctx.cache.get("turns")
    if st is None:
        st = ctx.cache["turns"] = {}
    for k, v in _DEFAULTS:  # state carried over from an older core may lack newer fields
        if k not in st:
            st[k] = [] if k == "closed" else v
    return st


def turn_open(ctx):
    return _st(ctx)["open"] is not None


def _begin(ctx):
    st = _st(ctx)
    st["seq"] += 1
    tid = "t%d" % st["seq"]
    fp0 = fingerprint(ctx)
    ctx.song.begin_undo_step()
    st["open"] = {"id": tid, "fp0": fp0, "writes": 0, "last_write": ctx.clock()}
    return st["open"]


def auto_begin(ctx, client, op):
    """Called by the dispatcher before every non-read op."""
    st = _st(ctx)
    if not st["auto"] or client != APP_SERVER_CLIENT or op.startswith(_EXEMPT):
        return
    if st["open"] is None:
        try:
            _begin(ctx)
        except Exception as e:  # never let turn bookkeeping block the agent's change
            ctx.log("Audial: could not open a turn: %r" % (e,))
            return
    st["open"]["writes"] += 1
    st["open"]["last_write"] = ctx.clock()


def end_if_open(ctx):
    st = _st(ctx)
    if st["open"] is None:
        return None
    t = st["open"]
    st["open"] = None
    try:
        ctx.song.end_undo_step()
    except Exception:
        pass
    fp1 = fingerprint(ctx)
    st["last"] = {"id": t["id"], "fp0": t.get("fp0"), "fp1": fp1, "changed": fp1 != t.get("fp0"), "undone": False,
                  "writes": t.get("writes", 0)}
    st["closed"].append(t["id"])
    return st["last"]


def idle_tick(ctx, now, busy):
    """Close a turn the agent has stopped writing to (it was interrupted, or is only talking now)."""
    if "turns" not in ctx.cache:
        return
    st = _st(ctx)
    t = st["open"]
    if t and not busy and now - t.setdefault("last_write", now) >= st["idle_s"]:
        end_if_open(ctx)


def _public(last):
    if last is None:
        return None
    return {"id": last["id"], "changed": last["changed"], "undone": last["undone"]}


def op_config(ctx, a):
    st = _st(ctx)
    if a.get("idle_s") is not None:
        st["idle_s"] = max(0.05, float(a["idle_s"]))
    if "auto" in a:
        st["auto"] = bool(a["auto"])
        if not st["auto"]:
            end_if_open(ctx)
    return op_status(ctx, a)


def op_status(ctx, a):
    st = _st(ctx)
    return {"auto": st["auto"], "open": st["open"]["id"] if st["open"] else None, "last": _public(st["last"])}


def op_begin(ctx, a):
    st = _st(ctx)
    if st["open"] is not None:
        return {"id": st["open"]["id"], "already": True}
    return {"id": _begin(ctx)["id"]}


def op_end(ctx, a):
    """End the open turn. `ids` lists every Live turn closed since the last turn.end (several when an idle gap
    split the agent's turn; the app then offers no undo for it)."""
    st = _st(ctx)
    end_if_open(ctx)
    ids, st["closed"] = st["closed"], []
    last = st["last"]
    if not ids:
        return {"id": None, "ids": [], "changed": False, "writes": 0}
    return {"id": ids[-1], "ids": ids, "changed": bool(last and last["id"] == ids[-1] and last["changed"]),
            "writes": last["writes"] if last else 0}


def op_undo(ctx, a):
    st = _st(ctx)
    last = st["last"]
    tid = a.get("id")
    if st["open"] is not None:
        raise OpError("TURN_OPEN", "the assistant's turn is still running")
    if last is None or last["id"] != tid or last["undone"]:
        raise OpError("NO_TURN", "only the latest turn can be undone, once")
    if not last["changed"]:
        raise OpError("NO_CHANGES", "that turn didn't change the set")
    if fingerprint(ctx) != last["fp1"]:
        raise OpError("EDITED", "the set changed since that turn")
    ctx.song.undo()
    t0 = ctx.clock()
    seen = {"at": None}

    def check(deadline):
        now = ctx.clock()
        if seen["at"] is not None and now - seen["at"] < 0.1:
            return NOT_YET  # fingerprint at most every 100 ms
        seen["at"] = now
        if fingerprint(ctx) == last["fp0"]:
            last["undone"] = True
            return {"id": tid, "undone": True}
        if now - t0 < VERIFY_S:
            return NOT_YET
        try:
            ctx.song.redo()  # Live undid something else: put it back
        except Exception:
            pass
        raise OpError("EDITED", "Live's last undo step wasn't this turn (the set changed since); nothing was undone")

    return Pending(check, timeout_s=5.0, hint="Live didn't finish the undo")


# -- fingerprint ----------------------------------------------------------------------------------------------------
def _try(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _num(x):
    return round(float(x), 4) if isinstance(x, (int, float)) and not isinstance(x, bool) else x


def _param(p):
    """A parameter's value, unless automation drives it (playback moves it without anyone editing)."""
    if p is None or _try(lambda: p.automation_state, 0):
        return None
    return _num(_try(lambda: p.value))


def _notes_hash(clip):
    notes = _try(lambda: clip.get_notes_extended(0, 128, -1e6, 2e6), ())
    rows = sorted((n.pitch, _num(n.start_time), _num(n.duration), _num(n.velocity), bool(n.mute)) for n in notes or ())
    return hashlib.sha1(repr(rows).encode("utf-8")).hexdigest()[:16]


_CLIP_PROPS = ("name", "color", "length", "looping", "loop_start", "loop_end", "start_marker", "end_marker", "muted",
               "start_time", "end_time", "gain", "pitch_coarse", "pitch_fine", "warping", "warp_mode")


def _clip(c, budget):
    row = [_num(_try(lambda k=k: getattr(c, k))) for k in _CLIP_PROPS]
    if _try(lambda: c.is_midi_clip, False) and budget[0] > 0:
        budget[0] -= 1
        row.append(_notes_hash(c))
    return row


def _mixer(md):
    if md is None:
        return None
    return [_param(_try(lambda: md.volume)), _param(_try(lambda: md.panning)),
            [_param(s) for s in _try(lambda: list(md.sends), [])]]


def _device(d, depth=0):
    row = [_try(lambda: d.class_name), _try(lambda: d.name), [_param(p) for p in _try(lambda: list(d.parameters), [])]]
    if depth < MAX_DEPTH and _try(lambda: d.can_have_chains, False):
        row.append([[_try(lambda: ch.name), _try(lambda: bool(ch.mute)), _mixer(_try(lambda: ch.mixer_device)),
                     [_device(x, depth + 1) for x in _try(lambda: list(ch.devices), [])]]
                    for ch in _try(lambda: list(d.chains), [])])
    return row


def _routing(t):
    return [_try(lambda: t.output_routing_type.display_name), _try(lambda: t.input_routing_type.display_name)]


def _track(t, budget):
    # Solo and arm are left out: listening isn't editing, and the app's undo shouldn't be blocked by it.
    slots = []
    for s in _try(lambda: list(t.clip_slots), []):
        has = _try(lambda: bool(s.has_clip), False)
        slots.append(_clip(s.clip, budget) if has else None)
    return [_try(lambda: t.name), _try(lambda: t.color), _try(lambda: bool(t.mute)), _mixer(_try(lambda: t.mixer_device)),
            _routing(t), [_device(d) for d in _try(lambda: list(t.devices), [])], slots,
            [_clip(c, budget) for c in _try(lambda: list(t.arrangement_clips), [])]]


def fingerprint(ctx):
    """A hash of what a user would see as 'the set changed': tracks, mixer, devices (inside racks too), clips and
    their notes. Values that automation drives are left out."""
    song = ctx.song
    budget = [MAX_NOTE_CLIPS]
    master = _try(lambda: song.master_track)
    tempo_automated = _try(lambda: master.mixer_device.song_tempo.automation_state, 0)
    data = [
        None if tempo_automated else _num(_try(lambda: song.tempo)),
        _try(lambda: song.signature_numerator), _try(lambda: song.signature_denominator),
        _num(_try(lambda: song.loop_start)), _num(_try(lambda: song.loop_length)),
        [_try(lambda: s.name) for s in _try(lambda: list(song.scenes), [])],
        [_track(t, budget) for t in _try(lambda: list(song.tracks), [])],
        [_track(t, budget) for t in _try(lambda: list(song.return_tracks), [])],
        _track(master, budget) if master is not None else None,
    ]
    return hashlib.sha1(json.dumps(data, default=str, separators=(",", ":")).encode("utf-8")).hexdigest()


def _app_only(fn):
    """Turn control belongs to the app's own connection; an agent (or any other client) may only read the status."""
    def op(ctx, a):
        who = getattr(ctx, "current_client", None)
        if who is not None and who() != APP_CLIENT:
            raise OpError("FORBIDDEN", "turns are run by the Audial Assist app")
        return fn(ctx, a)
    return op


OPS = {
    "turn.config": _app_only(op_config),
    "turn.status": op_status,
    "turn.begin": _app_only(op_begin),
    "turn.end": _app_only(op_end),
    "turn.undo": _app_only(op_undo),
}
