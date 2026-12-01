"""MIDI note ops (Live 11+ note API): add, get, remove, replace, modify — one round trip each."""
from .dispatch import OpError
from .lom import clip_of

NOTE_FIELDS = ("pitch", "start", "duration", "velocity", "mute", "probability", "velocity_deviation", "release_velocity")
BIG = 1.0e7


def _clip(ctx, v):
    c = clip_of(ctx, v)
    if not getattr(c, "is_midi_clip", False):
        raise OpError("BAD_ARGS", "not a MIDI clip")
    return c


def _check(n, i):
    if not isinstance(n, dict):
        if isinstance(n, (list, tuple)) and 3 <= len(n) <= 5:  # compact [pitch, start, duration, velocity?, mute?]
            n = dict(zip(("pitch", "start", "duration", "velocity", "mute"), n))
        else:
            raise OpError("BAD_ARGS", "note %d must be an object or [pitch, start, duration, velocity, mute]" % i)
    try:
        pitch = int(n["pitch"])
        start = float(n.get("start", n.get("start_time", 0.0)))
        dur = float(n["duration"])
    except (KeyError, TypeError, ValueError):
        raise OpError("BAD_ARGS", "note %d needs pitch, start and duration" % i)
    vel = float(n.get("velocity", 100))
    if not 0 <= pitch <= 127:
        raise OpError("BAD_ARGS", "note %d: pitch %d is outside 0..127" % (i, pitch))
    if dur <= 0:
        raise OpError("BAD_ARGS", "note %d: duration must be > 0" % i)
    if not 0 <= vel <= 127:
        raise OpError("BAD_ARGS", "note %d: velocity must be 0..127" % i)
    prob = float(n.get("probability", 1.0))
    if not 0 <= prob <= 1:
        raise OpError("BAD_ARGS", "note %d: probability must be 0..1" % i)
    return {
        "pitch": pitch, "start_time": start, "duration": dur, "velocity": vel, "mute": bool(n.get("mute", False)),
        "probability": prob, "velocity_deviation": float(n.get("velocity_deviation", 0.0)),
        "release_velocity": float(n.get("release_velocity", 64.0)),
    }


def note_specs(ctx, notes):
    if not isinstance(notes, list):
        raise OpError("BAD_ARGS", "notes must be a list")
    try:
        spec = ctx.live.Clip.MidiNoteSpecification
    except AttributeError:
        raise OpError("LIVE_ERROR", "this Live version has no MidiNoteSpecification (needs Live 11 or later)")
    return [spec(**_check(n, i)) for i, n in enumerate(notes)]


def _note_out(n, compact):
    if compact:
        return [n.pitch, n.start_time, n.duration, n.velocity, bool(n.mute), n.note_id]
    return {
        "id": n.note_id, "pitch": n.pitch, "start": n.start_time, "duration": n.duration, "velocity": n.velocity,
        "mute": bool(n.mute), "probability": n.probability, "velocity_deviation": n.velocity_deviation,
        "release_velocity": n.release_velocity,
    }


def op_add(ctx, a):
    c = _clip(ctx, a.get("clip"))
    ids = c.add_new_notes(tuple(note_specs(ctx, a.get("notes"))))
    try:
        ids = [int(x) for x in ids]
    except TypeError:
        ids = None
    return {"added": len(a.get("notes") or []), "ids": ids}


def _range(a):
    return (int(a.get("from_pitch", 0)), int(a.get("pitch_span", 128)), float(a.get("from_time", -BIG)),
            float(a.get("time_span", 2 * BIG)))


def op_get(ctx, a):
    c = _clip(ctx, a.get("clip"))
    notes = list(c.get_notes_extended(*_range(a)))
    notes.sort(key=lambda n: (n.start_time, n.pitch))
    compact = bool(a.get("compact"))
    out = {"notes": [_note_out(n, compact) for n in notes], "count": len(notes)}
    if compact:
        out["fields"] = ["pitch", "start", "duration", "velocity", "mute", "id"]
    return out


def op_remove(ctx, a):
    c = _clip(ctx, a.get("clip"))
    if a.get("ids") is not None:
        c.remove_notes_by_id([int(x) for x in a["ids"]])
        return {"removed": len(a["ids"])}
    before = len(c.get_notes_extended(*_range(a)))
    c.remove_notes_extended(*_range(a))
    return {"removed": before}


def op_replace(ctx, a):
    """Remove the notes in a range (default: all) and add new ones, in one step."""
    c = _clip(ctx, a.get("clip"))
    specs = note_specs(ctx, a.get("notes") or [])
    c.remove_notes_extended(*_range(a))
    ids = c.add_new_notes(tuple(specs)) if specs else []
    return {"added": len(specs), "ids": [int(x) for x in ids] if ids is not None else None}


_MOD = {"pitch": "pitch", "start": "start_time", "duration": "duration", "velocity": "velocity", "mute": "mute",
        "probability": "probability", "velocity_deviation": "velocity_deviation", "release_velocity": "release_velocity"}


def op_modify(ctx, a):
    """Change existing notes by id: [{"id": n, "velocity": 90, "start": 1.5, ...}]."""
    c = _clip(ctx, a.get("clip"))
    changes = {}
    for i, n in enumerate(a.get("notes") or []):
        if not isinstance(n, dict) or "id" not in n:
            raise OpError("BAD_ARGS", "note change %d needs an id" % i)
        changes[int(n["id"])] = n
    if not changes:
        raise OpError("BAD_ARGS", "notes must list changes with ids")
    vec = c.get_notes_by_id(list(changes))
    found = 0
    for note in vec:
        ch = changes.get(int(note.note_id))
        if ch is None:
            continue
        found += 1
        for key, attr in _MOD.items():
            if key in ch:
                setattr(note, attr, bool(ch[key]) if key == "mute" else (int(ch[key]) if key == "pitch" else float(ch[key])))
    c.apply_note_modifications(vec)
    return {"modified": found, "missing": len(changes) - found}


OPS = {
    "notes.add": op_add,
    "notes.get": op_get,
    "notes.remove": op_remove,
    "notes.replace": op_replace,
    "notes.modify": op_modify,
}
