"""What the app shows about Live (pushed to subscribed connections), the set's own id, and the live context.

A connection that sends events.subscribe gets {"event": "state", "data": {...}} lines (no "id") whenever the state
changes, at most every PUSH_INTERVAL_S. The state is a dozen cheap reads, so it is polled rather than built from
listeners: nothing to add or remove when tracks come and go.
"""
import os

from . import ops_turns

PUSH_INTERVAL_S = 0.05
SET_ID_KEY = "audial.set_id"
UNDONE_NOTE = ("The user undid your last turn from Audial Assist: everything it changed in Live is back to how it "
               "was before. Don't make those changes again unless they ask.")


def _try(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _kind(song, t):
    if t == song.master_track:
        return "master"
    if any(t == r for r in song.return_tracks):
        return "return"
    if _try(lambda: t.is_foldable, False):
        return "group"
    return "midi" if _try(lambda: t.has_midi_input, False) else "audio"


def _track_index(song, t):
    for i, x in enumerate(song.tracks):
        if x == t:
            return i
    return None


def _selected_track(ctx, song):
    t = _try(lambda: song.view.selected_track)
    if t is None:
        return None
    return {"index": _track_index(song, t), "ref": _try(lambda: ctx.reg.ref(t)), "name": _try(lambda: t.name, ""),
            "kind": _kind(song, t)}


def _detail_clip(ctx, song):
    c = _try(lambda: song.view.detail_clip)
    if c is None:
        return None
    parent = _try(lambda: c.canonical_parent)
    if parent is not None and hasattr(parent, "has_clip"):  # a session clip: its parent is the clip slot
        track = parent.canonical_parent
        slot = next((i for i, s in enumerate(track.clip_slots) if s == parent), None)
        start = None
    else:
        track, slot = parent, None
        start = _try(lambda: float(c.start_time))
    return {
        "track": _track_index(song, track) if track is not None else None,
        "track_ref": _try(lambda: ctx.reg.ref(track)) if track is not None else None,
        "track_name": _try(lambda: track.name, ""),
        "slot": slot,
        "start": start,
        "name": _try(lambda: c.name, ""),
        "length": _try(lambda: float(c.length)),
        "is_midi": bool(_try(lambda: c.is_midi_clip, False)),
    }


def _set_id(song):
    v = _try(lambda: song.get_data(SET_ID_KEY, None))
    return v if isinstance(v, str) and v else None


def state(ctx):
    song = ctx.song
    playing = bool(_try(lambda: song.is_playing, False))
    turn = ops_turns.op_status(ctx, {})
    return {
        "tempo": _try(lambda: round(float(song.tempo), 3)),
        "playing": playing,
        "position": _try(lambda: round(float(song.current_song_time), 2)) if playing else None,
        "signature": [_try(lambda: int(song.signature_numerator), 4), _try(lambda: int(song.signature_denominator), 4)],
        "file_path": str(_try(lambda: song.file_path, "") or ""),
        "name": str(_try(lambda: song.name, "") or ""),
        "set_id": _set_id(song),
        "selected_track": _selected_track(ctx, song),
        "detail_clip": _detail_clip(ctx, song),
        "turn": {"open": turn["open"], "last": turn["last"]},
    }


def op_set_ident(ctx, a):
    """The set's own id, kept inside the set (Song.set_data: saved with it, outside Live's undo)."""
    song = ctx.song
    sid = _set_id(song)
    if a.get("renew") or (sid is None and a.get("create")):
        sid = os.urandom(6).hex()
        song.set_data(SET_ID_KEY, sid)
    return {"set_id": sid, "file_path": str(_try(lambda: song.file_path, "") or ""),
            "name": str(_try(lambda: song.name, "") or "")}


def op_context_get(ctx, a):
    """The state plus how many notes the clip in Live's detail view holds (for "this clip")."""
    out = state(ctx)
    notes = None
    c = _try(lambda: ctx.song.view.detail_clip)
    if c is not None and _try(lambda: c.is_midi_clip, False):
        notes = len(_try(lambda: c.get_notes_extended(0, 128, -1e6, 2e6), ()) or ())
    out["clip_notes"] = notes
    last = (out.get("turn") or {}).get("last")
    if last and last.get("undone") and not (out["turn"] or {}).get("open"):
        out["note"] = UNDONE_NOTE
    return out


def make(core):
    def op_subscribe(ctx, a):
        core.subscribers.add(core.dispatch.cid)
        st = state(ctx)
        core.last_state = st
        core.last_push = core.clock()
        return st

    return {"events.subscribe": op_subscribe}


OPS = {
    "set.ident": op_set_ident,
    "context.get": op_context_get,
}
