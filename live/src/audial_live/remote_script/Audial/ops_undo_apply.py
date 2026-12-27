"""Undo: put one action's Live changes back (what ops_undo recorded), or say what changed since.

Only the app's own connection ("audial-app") calls these, and never while a Live undo turn is open (TURN_OPEN) or a
tool call records its changes (BUSY).

undo.apply {changes, force, action?, check?}
  1. Each change's address is found again from what it says, never from refs or keys, so it works after Live
     restarts: a track by index, name and kind, else by its name when only one track has it; a device by its path and
     the names along it, else by those names when only one has them; a clip by its slot, or by where it starts and its
     name; a scene by its index and name, else its name when only one scene has it; a locator by where it is; a kept
     track by its mark. Anything else is a conflict: Assist never changes a different one instead.
  2. What is there now is compared with each change's after: a difference is a conflict that Undo anyway (force) can
     override. Some it can't (forceable false): what can't be found, what Assist didn't record before it went, what
     Live can't rebuild, a place something else holds now. With a conflict that isn't forced, nothing changes and the
     op raises CHANGED with data {"conflicts": [{"what", "why", "forceable", "path"?}], "forceable"}. With check,
     every conflict raises CHANGED (force or not), and without one the reply is {"ok": true, "changes": null}:
     nothing changes either way (the app asks this first when an action's files changed since too).
  3. Otherwise the changes go back in one Live undo step, newest first within each of these steps: what the action
     made goes, what moved moves back, values go back, kept things come back, the tracks, scenes and locators it made
     go, and what went is made again (its place is free by then). The reply is {"ok": true, "changes": [...]}: what the
     undo itself changed, read as ops_undo reads an action, so applying those in turn (Redo) puts the after state
     back. `action` names the undo's own record (in the marks of what it keeps). If Live refuses a step partway, the op
     raises PARTLY with what did change in data {"changes"}.

  set      The value goes back. Values Live only reports (a clip's start and end, has_envelopes) come back with the
           edits that change them. An arrangement clip whose start moved (Live trimmed its head) is copied back to
           where it started, and one Live cut short (a looping clip: its API can't lengthen one) is copied back in
           place, as a copy is one loop long; its end is checked once all else is back (PARTLY if it isn't).
  created  A clip, envelope, scene or locator is removed, and so is a track or device that hasn't changed since. One
           that has (when forced) is kept instead, muted or switched off (ops_keep). A clip that changed since and
           has automation isn't removed: nothing could bring it back.
  deleted  A clip, scene or locator is made again from what was recorded, and so is a track that held no devices.
           Live can't rebuild a device, nor what Assist didn't record before it went.
  moved    A device moves back. So does an arrangement clip recorded as gone from one place (deleted) and come in
           another (created) with the same content: its automation goes with it.
  kept     The values go back, and the kept mark with them: a kept track or device comes back as it was, and Redo keeps
           it again.

undo.kept lists the tracks and devices Assist keeps (a device only while it is switched off: one switched on may be the
user's). undo.purge_kept {items} removes them for good: a real delete in one Live undo step, recorded nowhere (the app
asks the user first; Assist can no longer undo the actions that kept them).
"""
import json
import os
import re

from . import lom, ops_keep, ops_media, ops_notes, ops_set, ops_undo
from .dispatch import NOT_YET, OpError, Pending
from .ops_turns import APP_CLIENT, turn_open

EPS = 1e-6
WAIT_S = 2.0  # how long a step may wait for Live (a routing's channels, the playhead on a locator)
PARK_GAP = 16.0  # beats past the set's last clip where arrangement clips wait while others move (as ops_set._move_many)
_try, _same, _key = ops_undo._try, ops_undo._same, ops_undo._key
_SONG_LIST = re.compile(r"^(scenes|cue_points)\[(\d+)\](?:\.(.+))?$")
_ENVELOPE = re.compile(r"^automation_envelope\((.+)\)$")
_PARAM = re.compile(r"^parameters\[(\d+)\]\.value$")
_SEND = re.compile(r"^mixer_device\.sends\[(\d+)\]\.value$")
# A clip's values Live only reports: they come back with the edits that change them
READ_ONLY = ("start_time", "end_time", "has_envelopes", "has_groove", "is_arrangement_clip", "is_midi_clip",
             "is_audio_clip", "file_path", "sample_length", "sample_rate", "length", "position", "gain_display_string")
_CLIP_FIRST = ("warping", "warp_mode", "looping")  # before the markers, which they change the meaning of
_CLIP_SPANS = ("loop_start", "loop_end", "start_marker", "end_marker")
_CLIP_REST = ("name", "color", "signature_numerator", "signature_denominator", "muted", "launch_mode",
              "launch_quantization", "legato", "velocity_amount", "gain", "pitch_coarse", "pitch_fine", "ram_mode")
_AUDIO_ONLY = ("warping", "warp_mode", "gain", "pitch_coarse", "pitch_fine", "ram_mode")
_NOTE_FIELDS = ("pitch", "start", "duration", "velocity", "mute", "probability", "velocity_deviation",
                "release_velocity")
_SAME_CLIP_SKIP = ops_undo.SESSION_DERIVED  # where a clip is, and what follows from its other values
_SAME_TRACK_SKIP = ("clips", "devices", "solo", "arm")  # listening isn't editing (as in the turn fingerprint)
_TRACK_MADE = ("name", "color", "mute", "solo", "arm", "current_monitoring_state")
# the steps, in the order they run
GONE, MOVED, VALUES, KEPT, GONE_SET, MADE, MADE_CLIPS, CHECKED = range(8)
_WORDS = {
    "name": "name", "color": "colour", "mute": "mute", "solo": "solo", "arm": "arm",
    "current_monitoring_state": "monitoring", "fold_state": "folding", "mixer_device.volume.value": "volume",
    "mixer_device.panning.value": "pan", "mixer_device.track_activator.value": "on/off",
    "mixer_device.crossfader.value": "crossfader", "mixer_device.cue_volume.value": "cue volume",
    "mixer_device.left_split_stereo.value": "left pan", "mixer_device.right_split_stereo.value": "right pan",
    "mixer_device.crossfade_assign": "crossfade side", "mixer_device.panning_mode": "pan mode",
    "input_routing_type": "input", "input_routing_channel": "input channel", "output_routing_type": "output",
    "output_routing_channel": "output channel", "view.is_collapsed": "collapsed", "loop_start": "loop start",
    "loop_end": "loop end", "start_marker": "start marker", "end_marker": "end marker", "looping": "loop",
    "muted": "on/off", "warp_markers": "warp markers", "warp_mode": "warp mode", "pitch_coarse": "pitch",
    "pitch_fine": "fine pitch", "start_time": "start", "end_time": "end", "has_envelopes": "automation",
}


class _No(Exception):
    """A conflict: what it is about, why, and whether Undo anyway may go ahead regardless."""

    def __init__(self, what, why, forceable=False, path=None):
        Exception.__init__(self, why)
        self.what, self.why, self.forceable, self.path = what, why, forceable, path

    def out(self):
        d = {"what": self.what, "why": self.why, "forceable": self.forceable}
        if self.path is not None:
            d["path"] = self.path
        return d


class _Plan(object):
    """What an undo will do: its steps, the units to read before anything changes, and its conflicts."""

    def __init__(self, ctx, act):
        self.ctx, self.act = ctx, act
        self.steps = []  # (step, order, fn): fn() changes Live, and may return (ready, hint) to finish on a later tick
        self.conflicts = []
        self.specs = []
        self.leaving = set()  # keys of the clips this undo removes or moves away: their places are free
        self.setting = set()  # keys of the clips whose settings this undo puts back: what Live trims of them is recorded
        self.checks = []  # run once every change is planned (is a place free?); each may raise _No
        self.device_moves, self.clip_moves = [], []
        self.made_tracks = {}  # key: {"t", "changed", "with_group"}
        self.scenes_out, self.scenes_in = [], []  # the scenes this undo removes; where it makes scenes again
        self.tracks_in = []  # where it makes tracks again

    def soft(self, what, why, path=None):
        self.conflicts.append(_No(what, why, True, path))

    def read(self, *spec):
        self.specs.append(spec)

    def step(self, phase, order, fn):
        self.steps.append((phase, order, fn))


# ---- comparing ------------------------------------------------------------------------------------------------------

def _eq(a, b):
    if isinstance(a, bool) or isinstance(b, bool):
        return a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(float(a) - float(b)) <= EPS * max(1.0, abs(float(a)), abs(float(b)))
    return a == b


def _same_value(a, b):
    """Exactly the same (numbers to within EPS)."""
    if isinstance(a, dict) and isinstance(b, dict):
        return set(a) == set(b) and all(_same_value(a[k], b[k]) for k in a)
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(_same_value(x, y) for x, y in zip(a, b))
    return _eq(a, b)


def _alike(a, b):
    """The same where both say (what one side couldn't read, None, matches anything)."""
    if a is None or b is None:
        return True
    if isinstance(a, dict) and isinstance(b, dict):
        return all(_alike(a[k], b[k]) for k in a if k in b)
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(_alike(x, y) for x, y in zip(a, b))
    return _eq(a, b)


def _notes(rows):
    """Notes by what they are, not their ids: Live gives notes made again new ones."""
    def num(v):
        return round(float(v), 6) if isinstance(v, (int, float)) and not isinstance(v, bool) else v
    return sorted(tuple(num(r.get(k)) for k in _NOTE_FIELDS) for r in rows or [] if isinstance(r, dict))


def _same_clip(now, was):
    for k, v in was.items():
        if k in _SAME_CLIP_SKIP or k == "notes":
            continue
        if not _alike(now.get(k), v):
            return False
    return "notes" not in was or _same_value(_notes(now.get("notes")), _notes(was.get("notes")))


def _same_track(now, was):
    for k, v in was.items():
        if k not in _SAME_TRACK_SKIP and not _alike(now.get(k), v):
            return False

    def where(x):
        if "slot" in x:
            return ("slot", x["slot"])
        arr = x.get("arr") or {}
        return ("arr", round(float(arr.get("start") or 0.0), 6), arr.get("name"))
    a = dict((where(x), x.get("clip") or {}) for x in now.get("clips") or [])
    b = dict((where(x), x.get("clip") or {}) for x in was.get("clips") or [])
    if set(a) != set(b) or not all(_same_clip(a[k], b[k]) for k in b):
        return False
    return _alike(now.get("devices") or [], was.get("devices") or [])


def _same_mark(a, b):
    if a is None or b is None:
        return a is None and b is None
    return a.get("action") == b.get("action") and a.get("at") == b.get("at")


def _mark_of(x):
    return {"action": x.get("action"), "at": x.get("at")}


def _show(v):
    if isinstance(v, bool):
        return "on" if v else "off"
    if isinstance(v, float):
        return ("%.4f" % v).rstrip("0").rstrip(".")
    if isinstance(v, str):
        return repr(v)
    return "nothing" if v is None else str(v)


def _differs(plan, what, path, now, after):
    same = _same_value(_notes(now), _notes(after)) if path == "notes" else _same_value(now, after)
    if same:
        return
    if isinstance(now, (list, dict)) or isinstance(after, (list, dict)):
        why = "it changed since Assist left it"
    else:
        why = "it's %s now, not %s as Assist left it" % (_show(now), _show(after))
    plan.soft(what, why, path)


def _words(path):
    if path in _WORDS:
        return _WORDS[path]
    m = _SEND.match(path)
    if m:
        return "send %s" % chr(65 + int(m.group(1)))
    if path.startswith("data:"):
        return "its %r data" % path[5:]
    return path.replace("_", " ")


# ---- finding things again -------------------------------------------------------------------------------------------

def _name(x):
    return lom._safe_name(x)


def _track(ctx, at):
    """The track `at` names: by index, name and kind, else by its name when only one track has it. Raises _No."""
    want = (at or {}).get("track") or {}
    name, kind, i = want.get("name"), want.get("kind"), want.get("index")
    song = ctx.song
    if kind == "master":
        return song.master_track
    items = list(_try(lambda: song.return_tracks, [])) if kind == "return" else list(_try(lambda: song.tracks, []))

    def kind_of(t):
        return "return" if kind == "return" else ops_set._kind(t)
    if isinstance(i, int) and not isinstance(i, bool) and 0 <= i < len(items):
        t = items[i]
        if _name(t) == name and kind_of(t) == kind:
            return t
    named = [t for t in items if _name(t) == name]
    if len(named) == 1 and kind_of(named[0]) == kind:
        return named[0]
    label = name or "a track"
    if len(named) > 1:
        raise _No(label, "%d tracks are named %r now, so Assist can't tell which one it changed." % (len(named), name))
    raise _No(label, "Assist can't find the track %r: it was renamed or deleted since." % (name,))


def _marked(ctx, mark, at):
    """The track kept with `mark` (a group and its tracks share one: then also by name), or None."""
    hits = [t for t in ops_keep._tracks(ctx.song) if _same_mark(ops_keep.is_kept(t), mark)]
    if len(hits) > 1:
        name = ((at or {}).get("track") or {}).get("name")
        hits = [t for t in hits if _name(t) == name]
    return hits[0] if len(hits) == 1 else None


def _walk(t, path):
    """(object, names along the path) of the device or chain at `path` ([device, chain, device, ...]) on `t`."""
    x, names, items = None, [], _try(lambda: list(t.devices), [])
    for depth, j in enumerate(path or []):
        if not isinstance(j, int) or isinstance(j, bool) or not 0 <= j < len(items):
            return None
        x = items[j]
        names.append(_name(x))
        items = _try(lambda: list(x.chains) if depth % 2 == 0 else list(x.devices), [])
    return (x, names) if x is not None else None


def _dev_label(t, names):
    return "%s on %s" % ((names or ["a device"])[-1], _name(t))


def _device(ctx, t, path, names):
    """The device or chain at `path` on `t` whose names along the path are `names`; else the only one with those
    names. Raises _No."""
    hit = _walk(t, path)
    if hit is not None and (not names or hit[1] == names):
        return hit[0]
    label = _dev_label(t, names)
    if names:
        same = [x["obj"] for x in ops_undo.device_tree(ctx, t)[1].values()
                if x["names"] == names and len(x["path"]) == len(path or [])]
        if len(same) == 1:
            return same[0]
        if len(same) > 1:
            raise _No(label, "%d devices on %r are named like it now, so Assist can't tell which one it changed."
                      % (len(same), _name(t)))
    raise _No(label, "Assist can't find it on %r now." % _name(t))


def _clip_label(t, at, name=None):
    if name:
        return "%s: clip %r" % (_name(t), name)
    if "slot" in at:
        return "%s: the clip in slot %d" % (_name(t), at["slot"] + 1)
    return "%s: the clip at beat %s" % (_name(t), _show(float((at.get("arr") or {}).get("start") or 0.0)))


def _clip_at(ctx, t, at, name=None):
    """The clip `at` names on `t`: in its slot, or starting where it says with its name. Raises _No."""
    if "slot" in at:
        s = _try(lambda: list(t.clip_slots)[at["slot"]])
        if s is not None and _try(lambda: s.has_clip, False):
            return s.clip
        raise _No(_clip_label(t, at, name), "there's no clip there now.")
    arr = at.get("arr") or {}
    hits = [c for c in _try(lambda: list(t.arrangement_clips), [])
            if abs(_try(lambda: float(c.start_time), -1.0) - float(arr.get("start") or 0.0)) < EPS
            and _name(c) == (arr.get("name") or "")]
    if len(hits) == 1:
        return hits[0]
    raise _No(_clip_label(t, at, name), "Assist can't find it now: it was moved, renamed or deleted since.")


def _read(base, path):
    """The value at `path` from `base` as ops_undo records it: a parameter's raw value (None while automation or a
    mapping drives it), a plain property, set data ("data:<key>")."""
    if path.endswith(".value") and not path.startswith("data:"):
        p = _try(lambda: lom.walk(base, path[:-len(".value")]))
        if type(p).__name__ == "DeviceParameter":
            return ops_undo._pval(p)
    return ops_keep.read(base, path)


def _set(base, path, v):
    if path.startswith("data:"):
        base.set_data(path[5:], "" if v is None else v)
    else:
        ops_keep._put(base, path, v)


def _put(plan, base, path, v):
    """Set `path` on `base` back to `v`, noted for the undo's own record as lom.set is while an action records: the
    units' compare covers most values, and this the rest (set data, a drum pad's, a groove's)."""
    if path.startswith("data:"):
        target, attr = base, path
    else:
        parent_path, _, attr = path.rpartition(".")
        target = lom.walk(base, parent_path) if parent_path else base
    ops_keep._note(plan.act, target, attr, ops_keep.read(target, attr) if attr.startswith("data:") else
                   ops_keep._value(_try(lambda: getattr(target, attr))))
    _set(base, path, v)


def _option(t, path, name):
    """The routing (type or channel) Live offers `t` for `path` that is called `name`, or None."""
    side, _, what = path.partition("_routing_")
    for o in _try(lambda: list(getattr(t, "available_%s_routing_%ss" % (side, what))), []):
        if _try(lambda: o.display_name) == name:
            return o
    return None


def _put_routing(t, path, name):
    """Route `t` back. A channel can wait: Live lists a new type's channels on its next tick."""
    def go():
        o = _option(t, path, name)
        if o is None:
            side, _, what = path.partition("_routing_")
            return name == "" and what == "channel" and not _try(
                lambda: list(getattr(t, "available_%s_routing_channels" % side)), [1])
        setattr(t, path, o)
        return True
    if go():
        return None
    return go, "Live never offered the %s %r on %r" % (_words(path), name, _name(t))


def _waits(waits):
    """One wait for several."""
    waits = [w for w in waits if w is not None]
    if not waits:
        return None
    left = list(waits)

    def ready():
        left[:] = [w for w in left if not w[0]()]
        return not left
    return ready, "; ".join(w[1] for w in waits)


# ---- planning -------------------------------------------------------------------------------------------------------

def _plan(ctx, act, changes):
    plan = _Plan(ctx, act)
    pairs = _pairs(changes)
    moved_from = set(pairs.values())
    clips = {}  # a clip's settings go back together: key -> (track, clip, address, [(i, change)])
    for i, e in enumerate(changes):
        try:
            if not isinstance(e, dict) or not isinstance(e.get("unit"), str) or not isinstance(e.get("kind"), str):
                raise _No("a change Assist recorded", "Assist doesn't know how to undo it.")
            if i in moved_from:
                continue
            if i in pairs:
                _clip_move(ctx, plan, i, e, changes[pairs[i]])
            else:
                _one(ctx, plan, i, e, clips)
        except _No as no:
            plan.conflicts.append(no)
    for t, c, at, items in clips.values():
        try:
            _clip_settings(ctx, plan, t, c, at, items)
        except _No as no:
            plan.conflicts.append(no)
    if plan.device_moves:
        plan.step(MOVED, (0, 0), lambda: _move_devices(ctx, plan.device_moves))
    if plan.clip_moves:
        plan.step(MOVED, (1, 0), lambda: _move_clips(ctx, plan.clip_moves))
    _settle_groups(ctx, plan)
    for check in plan.checks:
        try:
            check()
        except _No as no:
            plan.conflicts.append(no)
    return plan


def _one(ctx, plan, i, e, clips):
    unit, kind, before = e["unit"], e["kind"], e.get("before")
    if kind == "deleted" and isinstance(before, dict) and before.get("unknown"):
        name = before.get("name") or _song_label(e.get("path") or "")
        raise _No(name, "Assist didn't record %s before it went, so it can't put it back." % name)
    if unit == "song":
        return _song(ctx, plan, i, e)
    at = e.get("at")
    if not isinstance(at, dict) or not isinstance(at.get("track"), dict):
        raise _No("a change Assist recorded", "Assist doesn't know where it was.")
    path = e.get("path") or ""
    if unit == "track" and kind in _TRACK_KINDS:
        return _TRACK_KINDS[kind](ctx, plan, i, e)
    if unit == "clip" and kind == "set":
        t = _track(ctx, at)
        c = _clip_at(ctx, t, at)
        clips.setdefault(_key(c), (t, c, at, []))[3].append((i, e))
        return None
    if unit == "clip" and kind == "created":
        return _envelope_made(ctx, plan, i, e) if _ENVELOPE.match(path) else _clip_made(ctx, plan, i, e)
    if unit == "clip" and kind == "deleted" and not path:
        return _clip_gone(ctx, plan, i, e)
    if unit == "devices" and kind in _DEVICE_KINDS:
        return _DEVICE_KINDS[kind](ctx, plan, i, e)
    raise _No("a change Assist recorded", "Assist doesn't know how to undo it.")


# ---- tracks ---------------------------------------------------------------------------------------------------------

def _track_set(ctx, plan, i, e):
    t = _track(ctx, e["at"])
    path, before = e.get("path") or "", e.get("before")
    what = "%s: %s" % (_name(t), _words(path))
    plan.read("track", t)
    routing = path in ops_undo.ROUTING
    now = _try(lambda: lom.encode(getattr(t, path).display_name, None)) if routing else _read(t, path)
    if now is None and path.endswith(".value"):
        raise _No(what, "it's automated or mapped now, so Assist can't set it back.", path=path)
    if routing and path.endswith("_type") and _option(t, path, before) is None:
        raise _No(what, "Live doesn't offer %r there now." % (before,), path=path)
    _differs(plan, what, path, now, e.get("after"))
    if routing:  # a type before its channel
        plan.step(VALUES, (0 if path.endswith("_type") else 1, -i), lambda: _put_routing(t, path, before))
    else:
        plan.step(VALUES, (0, -i), lambda: _put(plan, t, path, before))


def _track_made(ctx, plan, i, e):
    t = _track(ctx, e["at"])
    name = _name(t)
    s = ops_undo.track_state(ctx, t)
    changed = not _same_track(ops_undo._track_payload(s, s["tree"]), e.get("after") or {})
    for x in ops_keep._with_members(ctx.song, t):
        plan.read("track", x)  # a group's tracks go (or are kept) with it
    info = plan.made_tracks[_key(t)] = {"t": t, "changed": changed, "with_group": False}
    if changed:
        plan.soft(name, "it changed since Assist made it: Undo anyway keeps it, muted, instead of deleting it.")
    plan.step(GONE_SET, (0 if _try(lambda: t.is_foldable, False) else 1, -i), lambda: _track_goes(ctx, plan, info))


def _settle_groups(ctx, plan):
    """A group Assist made goes with its tracks, unless one of them is the user's or changed since: then the group is
    kept with every track in it."""
    for info in list(plan.made_tracks.values()):
        t = info["t"]
        if not _try(lambda: t.is_foldable, False):
            continue
        inside = ops_keep._with_members(ctx.song, t)[1:]
        mine = [plan.made_tracks.get(_key(x)) for x in inside]
        if not info["changed"] and any(m is None or m["changed"] for m in mine):
            info["changed"] = True
            plan.soft(_name(t), "a track in it changed since Assist made it: Undo anyway keeps the group, muted, "
                                "instead of deleting it.")
        for m in mine:
            if m is not None:
                m["with_group"] = True


def _track_goes(ctx, plan, info):
    if info["with_group"]:
        return None  # it goes, or is kept, with its group
    if info["changed"]:
        ops_keep.keep_track(ctx, plan.act, info["t"])
    else:
        _delete_track(ctx, info["t"])
    return None


def _delete_track(ctx, t):
    song = ctx.song
    ref = ctx.reg.ref(t)
    for j, x in enumerate(list(song.return_tracks)):
        if _same(x, t):
            song.delete_return_track(j)
            ctx.reg.forget(ref)
            return True
    for j, x in enumerate(list(song.tracks)):
        if _same(x, t):
            song.delete_track(j)
            ctx.reg.forget(ref)  # its id dies with it, as in track.delete
            return True
    return False  # gone already (with its group)


def _track_gone(ctx, plan, i, e):
    was, want = e.get("before") or {}, e["at"]["track"]
    name = want.get("name") or "a track"
    if was.get("devices"):
        raise _No(name, "Assist can't make %r again: Live can't rebuild its devices." % name)
    if want.get("kind") not in ("midi", "audio"):
        raise _No(name, "Assist can't make %r again: Live can't make a %s track that way." % (name, want.get("kind")))
    for x in was.get("clips") or []:
        why = _unbuildable(x.get("clip") or {})
        if why is not None:
            raise _No(name, "Assist can't make %r again: one of its clips %s." % (name, why))
    j = want.get("index") or 0
    plan.tracks_in.append(j)
    plan.checks.append(lambda: _track_room(ctx, plan, j, name))
    plan.step(MADE, (1, j), lambda: _make_track(ctx, plan, want, was))


def _track_room(ctx, plan, j, name):
    """A track goes back at its index once the tracks this undo removes are gone and those before it are back."""
    going = set()
    for info in plan.made_tracks.values():
        if not info["changed"] and not info["with_group"]:  # deleted, with what's in it
            going.update(_key(x) for x in ops_keep._with_members(ctx.song, info["t"]))
    tracks = set(_key(x) for x in _try(lambda: list(ctx.song.tracks), []))
    n = len(tracks - going) + len([k for k in plan.tracks_in if k < j])
    if j > n:
        raise _No(name, "Assist can't make %r again as track %d: the set doesn't have that many tracks now."
                  % (name, j + 1))


def _make_track(ctx, plan, want, was):
    song = ctx.song
    i = want.get("index") or 0
    if not 0 <= i <= len(song.tracks):
        raise OpError("LIVE_ERROR", "there's no place %d for %r now" % (i + 1, want.get("name")))
    (song.create_midi_track if want["kind"] == "midi" else song.create_audio_track)(i)
    t = song.tracks[i]
    for k, v in was.items():
        if v is None or k in ("clips", "devices", "fold_state") or k in ops_undo.ROUTING:
            continue
        if k in _TRACK_MADE or k.startswith("mixer_device."):
            _set(t, k, v)
    waits = [_put_routing(t, k, was[k]) for k in ops_undo.ROUTING if k.endswith("_type") and was.get(k) is not None]
    for x in was.get("clips") or []:
        _make_clip(ctx, t, x, x.get("clip") or {})
    later = [k for k in ops_undo.ROUTING if k.endswith("_channel") and was.get(k) is not None]
    return _waits(waits + [_put_routing(t, k, was[k]) for k in later])


def _kept_track(ctx, plan, i, e):
    before, after = e.get("before") or {}, e.get("after") or {}
    have = after.get("kept")
    t = _marked(ctx, have, e["at"]) if have else None
    if t is None:
        t = _track(ctx, e["at"])
    name = _name(t)
    plan.read("track", t)
    if not _same_mark(ops_keep.is_kept(t), have):
        plan.soft(name, "Assist's mark on it changed since.")
    for p in before:
        if p != "kept":
            _differs(plan, "%s: %s" % (name, _words(p)), p, _read(t, p), after.get(p))
    plan.step(KEPT, (0, -i), lambda: _rekeep_track(plan, t, before))


def _rekeep_track(plan, t, before):
    """Values and mark back as `before` says: unmuted and unmarked (a kept track comes back), or kept again (Redo)."""
    paths = [p for p in before if p != "kept"]
    was = dict((p, _read(t, p)) for p in paths)
    mark = ops_keep.is_kept(t)
    if mark is not None:
        was["kept"] = mark
    for p in paths:
        _set(t, p, before[p])
    want = before.get("kept")
    t.set_data(ops_keep.KEPT_KEY, json.dumps(want) if want else "")  # "" is no mark (ops_keep.is_kept)
    now = dict((p, None) for p in paths)
    if want:
        now["kept"] = want
    plan.act["extra"].append({"what": "track", "obj": t, "before": was, "after": now})


_TRACK_KINDS = {"set": _track_set, "created": _track_made, "deleted": _track_gone, "kept": _kept_track}


# ---- clips ----------------------------------------------------------------------------------------------------------

def _pairs(changes):
    """{index of an arrangement clip made: index of the one gone that it came from}. Live moves a clip by copying it
    and deleting the original, so a move records both: they move back as one (same track first)."""
    made, gone = [], []
    for i, e in enumerate(changes):
        if not isinstance(e, dict) or e.get("unit") != "clip" or e.get("path") != "" or "arr" not in (
                e.get("at") or {}):
            continue
        if e.get("kind") == "created" and isinstance(e.get("after"), dict):
            made.append(i)
        elif e.get("kind") == "deleted" and isinstance(e.get("before"), dict) and not e["before"].get("unknown"):
            gone.append(i)
    out, used = {}, set()
    for same_track in (True, False):
        for i in made:
            for j in gone:
                if i in out or j in used:
                    continue
                if same_track and changes[i]["at"].get("track") != changes[j]["at"].get("track"):
                    continue
                if _same_clip(changes[i]["after"], changes[j]["before"]):
                    out[i] = j
                    used.add(j)
    return out


def _delete_clip(t, c):
    if _try(lambda: c.is_arrangement_clip, False):
        t.delete_clip(c)
        return None
    for s in list(t.clip_slots):
        if _try(lambda: s.has_clip, False) and _same(s.clip, c):
            s.delete_clip()
    return None


def _clip_made(ctx, plan, i, e):
    at, after = e["at"], e.get("after") or {}
    t = _track(ctx, at)
    c = _clip_at(ctx, t, at, after.get("name"))
    what = _clip_label(t, at, after.get("name"))
    plan.read("track", t)
    plan.leaving.add(_key(c))
    now = ops_undo.clip_state(ctx, c)
    if not _same_clip(now, after) or _drawn(now, after):
        if not ops_keep.rebuildable(c):
            raise _No(what, "it changed since Assist made it, and has automation or warping nothing could put back, "
                            "so Assist won't remove it.")
        plan.soft(what, "it changed since Assist made it: Undo anyway removes it as it is now.")
    plan.step(GONE, (0, -i), lambda: _delete_clip(t, c))


def _drawn(now, after):
    """Whether an arrangement clip's own end moved since (drawn out or cut short): comparing its settings leaves out
    where it is, and a looping clip's end isn't in them."""
    return bool(now.get("is_arrangement_clip")) and not _eq(now.get("end_time"), after.get("end_time"))


def _envelope_made(ctx, plan, i, e):
    at, param = e["at"], (e.get("after") or {}).get("param")
    t = _track(ctx, at)
    c = _clip_at(ctx, t, at)
    what = "%s: automation for %s" % (_clip_label(t, at, _name(c)), param)
    p = _try(lambda: lom.walk(t, _ENVELOPE.match(e["path"]).group(1)))
    if p is None or _name(p) != param:
        raise _No(what, "Assist can't find that control on %r now." % _name(t))
    plan.read("track", t)
    if _try(lambda: c.automation_envelope(p)) is None:
        plan.soft(what, "it was taken off since.")

    def clear():
        if _try(lambda: c.automation_envelope(p)) is not None:
            c.clear_envelope(p)
    plan.step(GONE, (0, -i), clear)


def _unbuildable(was):
    """Why clip `was` (as ops_undo records one) can't be made again exactly; None when it can."""
    if was.get("has_envelopes"):
        return "had automation"
    if was.get("is_midi_clip"):
        return None
    if not was.get("is_audio_clip"):
        return "is of a kind Assist didn't record"
    f = was.get("file_path")
    if not isinstance(f, str) or not f or not os.path.isfile(f):
        return "has lost its audio file"
    rows = [r for r in was.get("warp_markers") or [] if not r.get("shadow")]
    if not rows or abs(float(rows[0]["beat"])) > EPS or abs(float(rows[0]["sample"])) > EPS:
        return "was warped in a way Assist can't rebuild"
    return None


def _clip_gone(ctx, plan, i, e):
    at, was = e["at"], e.get("before") or {}
    t = _track(ctx, at)
    what = _clip_label(t, at, was.get("name"))
    why = _unbuildable(was)
    if why is not None:
        raise _No(what, "Assist can't make it again: it %s." % why)
    plan.read("track", t)
    if "slot" in at:
        j = at["slot"]
        plan.checks.append(lambda: _slot_free(plan, t, j, what))
    else:
        start, end = float(was.get("start_time") or 0.0), float(was.get("end_time") or 0.0)
        if was.get("is_audio_clip") and not any(not _try(lambda: s.has_clip, True) for s in t.clip_slots):
            raise _No(what, "Assist needs a free clip slot on %r to make it again." % _name(t))
        plan.checks.append(lambda: _span_free(plan, t, start, end, what))
    plan.step(MADE_CLIPS, (0, -i), lambda: _make_clip(ctx, t, at, was))


def _slots_then(plan):
    """For each scene of the set as this undo leaves it, where it is now: its index, or None for one it makes again.
    A deleted clip's slot is where it was before the action, so a scene the action made or deleted moves it."""
    out = [n for n, s in enumerate(plan.ctx.song.scenes) if not any(_same(s, x) for x in plan.scenes_out)]
    for k in sorted(plan.scenes_in):
        out.insert(k, None)
    return out


def _slot_free(plan, t, j, what):
    then = _slots_then(plan)
    if not 0 <= j < len(then):
        raise _No(what, "slot %d isn't there now." % (j + 1))
    if then[j] is None:
        return  # in a scene the undo makes again
    s = list(t.clip_slots)[then[j]]
    if _try(lambda: s.has_clip, False) and _key(s.clip) not in plan.leaving:
        raise _No(what, "something is in slot %d on %r now, so Assist can't put it back." % (j + 1, _name(t)))


def _span_free(plan, t, start, end, what, but=None):
    """Live overwrites what a clip lands on: the place must be free, but for what this undo moves away, and the edges
    of clips it sets back that can be made again (as when an action lands a clip on them: ops_keep.check_span)."""
    for c in _try(lambda: list(t.arrangement_clips), []):
        if _key(c) in plan.leaving or _same(c, but) or (_key(c) in plan.setting and ops_keep.rebuildable(c)):
            continue
        if _try(lambda: c.start_time < end - EPS and c.end_time > start + EPS, False):
            raise _No(what, "something is where it was on %r now (%s), so Assist can't put it back." % (
                _name(t), _clip_label(t, {"arr": {"start": c.start_time}}, _name(c)).split(": ", 1)[1]))


def _clip_move(ctx, plan, i, made, gone):
    t = _track(ctx, made["at"])
    c = _clip_at(ctx, t, made["at"], made["after"].get("name"))
    was = gone["before"]
    home = _track(ctx, gone["at"])
    what = _clip_label(t, made["at"], was.get("name"))
    plan.read("track", t)
    plan.read("track", home)
    plan.leaving.add(_key(c))
    start, end = float(was.get("start_time") or 0.0), float(was.get("end_time") or 0.0)
    length = _try(lambda: float(c.length))  # a copy is one clip length long (one loop, for a looping clip)
    if length is None or abs(length - (end - start)) > EPS:
        raise _No(what, "Live can only move a copy of it %s beats long, not %s as it was, so Assist can't move it "
                        "back." % (_show(length), _show(end - start)))
    now = ops_undo.clip_state(ctx, c)
    if _drawn(now, made["after"]):
        plan.soft(what, "it was drawn out or cut short since: Undo anyway moves it back %s beats long, as it was."
                  % _show(end - start))
    elif not _same_clip(now, made["after"]):
        plan.soft(what, "it changed since Assist moved it: Undo anyway moves it back as it is now.")
    plan.checks.append(lambda: _span_free(plan, home, start, end, what, but=c))
    plan.clip_moves.append((t, c, home, start))


def _clip_settings(ctx, plan, t, c, at, items):
    """A clip's settings go back together. An arrangement clip whose start moved (Live trimmed its head) is copied
    back to where it started, as Live's API can't move a clip's start; one whose end doesn't come back with its
    settings (Live cut a looping clip short, and its API can't lengthen one) is copied back in place, as a copy is one
    loop long. Its end is checked once everything else is back."""
    label = _clip_label(t, at, _name(c))
    plan.read("track", t)
    plan.setting.add(_key(c))
    now = ops_undo.clip_state(ctx, c)
    vals, start, end = {}, None, None
    for _i, e in items:
        path, before, after = e.get("path") or "", e.get("before"), e.get("after")
        what = "%s %s" % (label, _words(path))
        cur = now.get(path) if path in now or path in ("notes", "warp_markers") else _read(c, path)
        _differs(plan, what, path, cur, after)
        if path == "start_time" and now.get("is_arrangement_clip") and not _eq(before, after):
            start = float(before)
        elif path == "end_time":
            end = float(before)
        elif path == "has_envelopes" and before and not after:
            raise _No(label, "Assist can't put back the automation that went from it.")
        elif path not in READ_ONLY:
            vals[path] = before
    order = (0, -max(i for i, _e in items))
    if not now.get("is_arrangement_clip") or (start is None and end is None):
        plan.step(VALUES, order, lambda: _clip_values(ctx, c, vals, plan))
        return
    s0 = start if start is not None else float(now.get("start_time") or 0.0)
    e0 = end if end is not None else float(now.get("end_time") or s0)
    plan.checks.append(lambda: _span_free(plan, t, s0, e0, label, but=c))
    box = [c]  # the clip as it ends up: a copy, when it's copied back

    def put_back():
        if start is not None:
            box[0] = _replace_clip(ctx, plan, t, c, vals, start)
            return
        _clip_values(ctx, c, vals, plan)
        if not _ends_at(c, end):
            box[0] = _replace_clip(ctx, plan, t, c, {}, s0)
    plan.step(VALUES, order, put_back)
    if end is not None:
        plan.step(CHECKED, order, lambda: _end_back(box[0], end))


def _ends_at(c, end):
    return abs(_try(lambda: float(c.end_time), -1.0) - end) < EPS


def _end_back(c, end):
    if not _ends_at(c, end):
        raise OpError("LIVE_ERROR", "Live didn't give %r back its end at beat %s" % (_name(c), _show(end)))


def _clip_values(ctx, c, vals, plan=None):
    """Set a clip's values in an order Live takes: warping and looping, then its markers, the rest, its notes and warp
    markers. A value no unit compares (plan given) is noted for the undo's own record."""
    audio = _try(lambda: bool(c.is_audio_clip), False)
    for k in _CLIP_FIRST:
        if k in vals and (audio or k not in _AUDIO_ONLY):
            setattr(c, k, vals[k])
    spans = dict((k, vals[k]) for k in _CLIP_SPANS if vals.get(k) is not None)
    if spans:
        _set_spans(c, spans)
    for k, v in vals.items():
        if k in _CLIP_FIRST or k in _CLIP_SPANS or k in READ_ONLY or k in ("notes", "warp_markers"):
            continue
        if not audio and k in _AUDIO_ONLY:
            continue
        if plan is not None and k not in ops_undo.CLIP_FIELDS:
            _put(plan, c, k, v)
        else:
            _set(c, k, v)
    if "notes" in vals and not audio:
        c.remove_notes_extended(0, 128, -ops_notes.BIG, 2 * ops_notes.BIG)
        specs = ops_notes.note_specs(ctx, [dict(r) for r in vals["notes"] or []])
        if specs:
            c.add_new_notes(tuple(specs))
    if "warp_markers" in vals and audio:
        _put_markers(ctx, c, vals["warp_markers"] or [])


def _set_spans(c, spans):
    """Loop and markers: Live refuses a start past its end, so what it refuses is tried again once the rest is set."""
    left = dict(spans)
    for _ in range(3):
        for k in list(left):
            try:
                setattr(c, k, left[k])
            except Exception:
                continue
            if _eq(_try(lambda: getattr(c, k)), left[k]):
                left.pop(k)
        if not left:
            return
    raise OpError("LIVE_ERROR", "Live didn't take the clip's %s back" % ", ".join(_words(k) for k in sorted(left)))


def _put_markers(ctx, c, rows):
    want = [(float(r["beat"]), float(r["sample"])) for r in rows if not r.get("shadow")]
    if not want:
        return
    if not _try(lambda: c.warping, False):
        c.warping = True

    def have():
        return [(r["beat"], r["sample"]) for r in ops_set._warp_rows(c) if not r.get("shadow")]

    def near(a, b):
        return abs(a[0] - b[0]) < ops_media.MARKER_EPS and abs(a[1] - b[1]) < ops_media.MARKER_EPS
    for m in want:
        if not any(near(m, x) for x in have()):
            why = ops_media._add_marker_why(ctx, c, m[0], m[1])
            if why is not None:
                raise OpError("LIVE_ERROR", "Live didn't put the warp marker at beat %s back (%s)" % (_show(m[0]), why))
    for x in have():
        if not any(near(x, m) for m in want):
            c.remove_warp_marker(x[0])


def _vals_of(was):
    audio = was.get("is_audio_clip")
    vals = dict((k, was[k]) for k in _CLIP_FIRST + _CLIP_SPANS + _CLIP_REST
                if was.get(k) is not None and (audio or k not in _AUDIO_ONLY))
    if not audio:
        vals["notes"] = was.get("notes") or []
    elif was.get("warp_markers"):
        vals["warp_markers"] = was["warp_markers"]
    return vals


def _make_clip(ctx, t, at, was):
    """Make clip `was` (as ops_undo records one) again where `at` says: in its slot, or in the arrangement (an audio
    clip is built in a free slot first, so Live's own warping of a new file can't land on anything)."""
    slots = list(t.clip_slots)
    if was.get("is_midi_clip"):
        if "slot" in at:
            s = slots[at["slot"]]
            s.create_clip(max(float(was.get("end_marker") or 0.0), float(was.get("loop_end") or 0.0), 0.25))
            c = s.clip
        else:
            start = float(was["start_time"])
            c = _midi_clip(t, start, float(was["end_time"]) - start)
        _clip_values(ctx, c, _vals_of(was))
        return c
    if "slot" in at:
        s = slots[at["slot"]]
        s.create_audio_clip(was["file_path"])
        _clip_values(ctx, s.clip, _vals_of(was))
        return s.clip
    free = [s for s in slots if not _try(lambda: s.has_clip, True)]
    if not free:
        raise OpError("LIVE_ERROR", "no free clip slot on %r to make %r again in" % (_name(t), was.get("name")))
    s = free[0]
    s.create_audio_clip(was["file_path"])
    try:
        _clip_values(ctx, s.clip, _vals_of(was))
        c = ops_set._paste(t, s.clip, float(was["start_time"]))
    finally:
        if _try(lambda: s.has_clip, False):
            s.delete_clip()
    if c is None:
        raise OpError("LIVE_ERROR", "Live didn't put %r back in the arrangement" % was.get("name"))
    return c


def _midi_clip(t, start, length):
    if hasattr(t, "create_midi_clip"):
        c = t.create_midi_clip(start, length)
        if c is None:
            hits = [x for x in t.arrangement_clips if abs(x.start_time - start) < EPS]
            c = hits[-1] if hits else None
    else:  # older Live: build it in a free slot and copy it to the arrangement
        free = [s for s in t.clip_slots if not s.has_clip]
        if not free:
            raise OpError("LIVE_ERROR", "no free clip slot on %r to build a clip in" % _name(t))
        free[0].create_clip(length)
        c = ops_set._paste(t, free[0].clip, start)
        free[0].delete_clip()
    if c is None:
        raise OpError("LIVE_ERROR", "Live didn't make the clip")
    return c


def _park_at(song, moves=()):
    """Beats past every arrangement clip (and the moves' farthest jump), where clips can wait without landing on any."""
    last = 0.0
    for t in ops_set._arr_tracks(song):
        for c in _try(lambda: list(t.arrangement_clips), []):
            last = max(last, _try(lambda: float(c.end_time), 0.0))
    span = max([abs(new - float(c.start_time)) for _t, c, _d, new in moves] or [0.0])
    return last + span + PARK_GAP


def _replace_clip(ctx, plan, t, c, vals, start):
    p = ops_set._paste(t, c, _park_at(ctx.song))
    if p is None:
        raise OpError("LIVE_ERROR", "Live didn't copy %r" % _name(c))
    t.delete_clip(c)
    _clip_values(ctx, p, vals, plan)
    out = ops_set._paste(t, p, start)
    if out is None:
        raise OpError("LIVE_ERROR", "Live didn't put %r back where it started" % _name(p))
    t.delete_clip(p)
    return out


def _move_clips(ctx, moves):
    """Each clip back to its place, by way of a place past the set's end (as ops_set._move_many): moved straight
    there, one could land on another still to move."""
    song = ctx.song
    off = _park_at(song, moves) - min(float(c.start_time) for _t, c, _d, _n in moves)
    parked = []
    for t, c, home, new in moves:
        p = ops_set._paste(t, c, float(c.start_time) + off)
        if p is None:
            raise OpError("LIVE_ERROR", "Live didn't copy %r" % _name(c))
        t.delete_clip(c)
        parked.append((t, p, home, new))
    for t, p, home, new in parked:
        if ops_set._paste(home, p, new) is None:
            raise OpError("LIVE_ERROR", "Live didn't put %r back" % _name(p))
        t.delete_clip(p)


# ---- devices --------------------------------------------------------------------------------------------------------

def _device_set(ctx, plan, i, e):
    at, names, path = e["at"], e.get("names") or [], e.get("path") or ""
    t = _track(ctx, at)
    d = _device(ctx, t, at.get("device"), names)
    what = "%s: %s" % (_dev_label(t, names), e.get("param") or _words(path))
    plan.read("devices", t)
    m = _PARAM.match(path)
    if m and e.get("param") is not None:
        p = _try(lambda: list(d.parameters)[int(m.group(1))])
        if p is None or _name(p) != e["param"]:
            raise _No(what, "Assist can't find that control on it now.", path=path)
    now = _read(d, path)
    if now is None and path.endswith(".value"):
        raise _No(what, "it's automated or mapped now, so Assist can't set it back.", path=path)
    _differs(plan, what, path, now, e.get("after"))
    plan.step(VALUES, (0, -i), lambda: _put(plan, d, path, e.get("before")))


def _device_made(ctx, plan, i, e):
    at, names = e["at"], e.get("names") or []
    t = _track(ctx, at)
    d = _device(ctx, t, at.get("device"), names)
    what = _dev_label(t, names)
    if len(at.get("device") or []) % 2 == 0:
        raise _No(what, "Live can't remove a rack's chain for Assist, so it can't undo adding it.")
    plan.read("devices", t)
    node = (ops_undo.device_tree(ctx, t)[1].get(_key(d)) or {}).get("node")
    if node is None or not _alike(node, e.get("after")):
        _i, on = ops_keep._device_on(d)
        if on is None or not _try(lambda: bool(on.is_enabled), False) or _try(lambda: int(on.automation_state), 0):
            raise _No(what, "it changed since Assist added it, and its on/off switch is mapped or automated, so Assist "
                            "can't switch it off to keep it.")
        plan.soft(what, "it changed since Assist added it: Undo anyway switches it off and keeps it instead of "
                        "deleting it.")
        plan.step(GONE, (1, -i), lambda: _keep_device(ctx, plan, d))
    else:
        plan.step(GONE, (1, -i), lambda: _delete_device(ctx, d))


def _keep_device(ctx, plan, d):
    if not ops_keep.keep_device(ctx, plan.act, d):
        _delete_device(ctx, d)


def _delete_device(ctx, d):
    parent = ops_set._device_parent(ctx, d)
    for j, x in enumerate(list(parent.devices)):
        if _same(x, d):
            parent.delete_device(j)
            return True
    return False


def _device_gone(ctx, plan, i, e):
    t = _track(ctx, e["at"])
    raise _No(_dev_label(t, e.get("names")), "Assist can't put it back: Live can't rebuild a device that went.")


def _device_moved(ctx, plan, i, e):
    before, after, names = e.get("before") or {}, e.get("after") or {}, e.get("names") or []
    t = _track(ctx, {"track": after.get("track")})
    d = _device(ctx, t, after.get("device"), names)
    what = _dev_label(t, names)
    if len(after.get("device") or []) % 2 == 0:
        raise _No(what, "Live can't move a rack's chain back for Assist.")
    if not hasattr(ctx.song, "move_device"):
        raise _No(what, "This version of Live can't move a device back.")
    where = ops_keep._walk_devices(_try(lambda: list(t.devices), []), (), [], d)
    if where is None or list(where[0]) != list(after.get("device") or []):
        plan.soft(what, "it was moved since Assist moved it: Undo anyway puts it back where it was.")
    home = _track(ctx, {"track": before.get("track")})
    plan.read("devices", t)
    plan.read("devices", home)
    plan.device_moves.append((d, home, list(before.get("device") or [0])))


def _move_devices(ctx, moves):
    """Each device back to its place in the list it came from, shallowest first. That list as it was is the devices
    now in it that stayed, in their order, with the moved ones at the places they had: each goes right after the one
    that was before it."""
    song = ctx.song
    moving = set(_key(d) for d, _t, _p in moves)
    groups = {}
    for d, home, path in sorted(moves, key=lambda m: (len(m[2]), m[2][-1])):
        groups.setdefault((len(path), _key(home), tuple(path[:-1])), (home, path[:-1], []))[2].append((d, path[-1]))
    for k in sorted(groups, key=lambda g: g[0]):
        home, chain_path, ms = groups[k]
        hit = _walk(home, chain_path) if chain_path else (home, [])
        if hit is None:
            raise OpError("LIVE_ERROR", "the rack %r came from isn't where it was" % _name(ms[0][0]))
        parent = hit[0]
        stay = [x for x in parent.devices if _key(x) not in moving]
        want = [None] * (len(stay) + len(ms))
        for d, j in ms:
            if j >= len(want) or want[j] is not None:
                raise OpError("LIVE_ERROR", "the devices around %r changed, so Assist couldn't put it back in its "
                                            "place" % _name(d))
            want[j] = d
        rest = iter(stay)
        want = [x if x is not None else next(rest) for x in want]
        for d, j in ms:
            others = [x for x in parent.devices if not _same(x, d)]
            pos = 0 if j == 0 else [n for n, x in enumerate(others) if _same(x, want[j - 1])][0] + 1
            song.move_device(d, parent, pos)


def _kept_device(ctx, plan, i, e):
    at, names = e["at"], e.get("names") or []
    before, after = e.get("before") or {}, e.get("after") or {}
    t = _track(ctx, at)
    d = _device(ctx, t, at.get("device"), names)
    what = _dev_label(t, names)
    plan.read("devices", t)
    have = after.get("kept")
    listed = [x for x in ops_keep.kept_devices(t) if _same_mark(_mark_of(x), have)] if have else []
    if have and not listed:
        plan.soft(what, "Assist's mark on it changed since.")
    for p in before:
        if p == "kept":
            continue
        now = _read(d, p)
        if now is None and p.endswith(".value"):
            raise _No(what, "its on/off switch is automated or mapped now, so Assist can't set it back.", path=p)
        _differs(plan, what, p, now, after.get(p))
    plan.step(KEPT, (1, -i), lambda: _rekeep_device(plan, t, d, names, before, have))


def _rekeep_device(plan, t, d, names, before, have):
    """Values and the track's list back as `before` says: switched on and unlisted, or kept again (Redo)."""
    paths = [p for p in before if p != "kept"]
    was = dict((p, _read(d, p)) for p in paths)
    listed = ops_keep.kept_devices(t)
    mine = [x for x in listed if have and _same_mark(_mark_of(x), have) and x.get("names") == names] or [
        x for x in listed if have and _same_mark(_mark_of(x), have)]
    if mine:
        was["kept"] = _mark_of(mine[0])
    for p in paths:
        _set(d, p, before[p])
    rest = [x for x in listed if not (mine and x is mine[0])]
    want = before.get("kept")
    if want:
        where = ops_keep._walk_devices(list(t.devices), (), [], d)
        rest.append(dict(_mark_of(want), device=list(where[0]) if where else [], names=where[1] if where else names))
    t.set_data(ops_keep.KEPT_DEVICES_KEY, json.dumps(rest))
    now = dict((p, None) for p in paths)
    if want:
        now["kept"] = want
    plan.act["extra"].append({"what": "device", "obj": d, "before": was, "after": now})


_DEVICE_KINDS = {"set": _device_set, "created": _device_made, "deleted": _device_gone, "moved": _device_moved,
                 "kept": _kept_device}


# ---- the song: its settings, scenes and locators --------------------------------------------------------------------

def _song_label(path):
    m = _SONG_LIST.match(path or "")
    if m is None:
        return "the set"
    return "%s %d" % ("Scene" if m.group(1) == "scenes" else "Locator", int(m.group(2)) + 1)


def _scene_label(j, name):
    return "Scene %r" % name if name else "Scene %d" % (j + 1)


def _scene(ctx, j, name):
    """The scene at `j` when it has `name`, else the only scene with that name. Raises _No."""
    scenes = list(_try(lambda: ctx.song.scenes, []))
    if 0 <= j < len(scenes) and _name(scenes[j]) == name:
        return scenes[j]
    named = [x for x in scenes if _name(x) == name]
    if len(named) == 1:
        return named[0]
    label = _scene_label(j, name)
    if len(named) > 1:
        raise _No(label, "%d scenes are named %r now, so Assist can't tell which one it changed." % (len(named), name))
    raise _No(label, "Assist can't find the scene %r: it was renamed or deleted since." % (name,))


def _cue(ctx, time):
    """The locator at beat `time` (Live keeps one per beat). Raises _No."""
    hits = [q for q in _try(lambda: list(ctx.song.cue_points), []) if abs(_try(lambda: float(q.time), -1.0) - time) < EPS]
    if len(hits) == 1:
        return hits[0]
    raise _No("The locator at beat %s" % _show(time), "Assist can't find it: it was moved or deleted since.")


def _song(ctx, plan, i, e):
    song, path, kind = ctx.song, e.get("path") or "", e["kind"]
    before, after = e.get("before"), e.get("after")
    plan.read("song")
    m = _SONG_LIST.match(path)
    label = _song_label(path)
    if kind == "set":
        base, attr = song, path
        if m is not None:
            if not m.group(3):
                raise _No(label, "Assist doesn't know how to undo it.")
            j, attr, item = int(m.group(2)), m.group(3), e.get("item") or {}
            if m.group(1) == "scenes":
                base = _scene(ctx, j, item.get("name") or "")
                label = _scene_label(j, item.get("name"))
            else:
                if not isinstance(item.get("time"), (int, float)):
                    raise _No(label, "Assist doesn't know which locator it was.")
                base = _cue(ctx, float(item["time"]))
                label = "The locator at beat %s" % _show(float(item["time"]))
        what = "%s: %s" % (label, _words(attr))
        if m is not None and m.group(1) == "cue_points" and attr == "time" and not _eq(before, after):
            raise _No(label, "Live doesn't let Assist move a locator back.")
        _differs(plan, what, path, _read(base, attr), after)
        plan.step(VALUES, (0, -i), lambda: _put(plan, base, attr, before))
        return
    if m is None or m.group(3):
        raise _No(label, "Assist doesn't know how to undo it.")
    j = int(m.group(2))
    if m.group(1) == "scenes":
        (_scene_made if kind == "created" else _scene_gone)(ctx, plan, i, j, before, after)
    else:
        (_cue_made if kind == "created" else _cue_gone)(ctx, plan, i, j, before, after)


def _scene_made(ctx, plan, i, j, before, after):
    song = ctx.song
    name = (after or {}).get("name") or ""
    label = _scene_label(j, name)
    s = _scene(ctx, j, name)
    if not _alike(ops_undo._props(s, ops_undo.SCENE_PROPS), after or {}):
        plan.soft(label, "it changed since Assist made it: Undo anyway removes it as it is now.")

    def empty():
        k = [n for n, x in enumerate(song.scenes) if _same(x, s)][0]
        for t in song.tracks:
            slot = _try(lambda: list(t.clip_slots)[k])
            if slot is not None and _try(lambda: slot.has_clip, False) and _key(slot.clip) not in plan.leaving:
                raise _No(label, "it has clips in it now, so Assist won't remove it.")
    plan.checks.append(empty)
    plan.scenes_out.append(s)

    def remove():
        for n, x in enumerate(list(song.scenes)):
            if _same(x, s):
                song.delete_scene(n)
    plan.step(GONE_SET, (2, -i), remove)


def _scene_gone(ctx, plan, i, j, before, after):
    plan.scenes_in.append(j)
    plan.step(MADE, (0, j), lambda: _make_scene(ctx, j, before or {}))


def _make_scene(ctx, j, was):
    song = ctx.song
    if j > len(song.scenes):
        raise OpError("LIVE_ERROR", "there's no place %d for scene %r now" % (j + 1, was.get("name")))
    song.create_scene(j)
    s = song.scenes[j]
    for k in ops_undo.SCENE_PROPS:
        v = was.get(k)
        if v is None or (k in ("tempo", "time_signature_numerator", "time_signature_denominator") and v < 0):
            continue  # a new scene has no tempo or signature of its own
        setattr(s, k, v)


def _at_playhead(ctx, time, fn):
    """Call fn with the playhead at beat `time` (Live moves it on its next tick), then put the playhead back: also
    when fn fails, or Live never moves it there."""
    song = ctx.song
    was = song.current_song_time
    song.current_song_time = time

    def back():
        song.current_song_time = was

    def ready():
        try:
            if abs(float(song.current_song_time) - time) > EPS:
                return False
            fn()
        except Exception:
            _try(back)
            raise
        back()
        return True
    return None if ready() else (ready, "Live didn't move the playhead to beat %s" % _show(float(time)), back)


def _cue_made(ctx, plan, i, j, before, after):
    song = ctx.song
    time = (after or {}).get("time")
    if not isinstance(time, (int, float)):
        raise _No("Locator %d" % (j + 1), "Assist doesn't know where it was.")
    q = _cue(ctx, float(time))
    label = "The locator at beat %s" % _show(float(time))
    if not _alike(ops_undo._props(q, ops_undo.CUE_PROPS), after or {}):
        plan.soft(label, "it changed since Assist made it: Undo anyway removes it as it is now.")
    if _try(lambda: song.is_playing, False):
        raise _No(label, "Live is playing: stop it, then undo (Live removes a locator where the playhead is).")
    at = float(q.time)

    def toggle():
        song.set_or_delete_cue()
        if any(_same(x, q) for x in song.cue_points):
            raise OpError("LIVE_ERROR", "Live didn't remove the locator at beat %s" % _show(at))
    plan.step(GONE_SET, (3, -i), lambda: _at_playhead(ctx, at, toggle))


def _cue_gone(ctx, plan, i, j, before, after):
    song = ctx.song
    was = before or {}
    at = float(was.get("time") or 0.0)
    label = "The locator at beat %s" % _show(at)
    if any(abs(_try(lambda: float(x.time), -1.0) - at) < EPS for x in song.cue_points):
        raise _No(label, "there's a locator at beat %s now." % _show(at))
    if _try(lambda: song.is_playing, False):
        raise _No(label, "Live is playing: stop it, then undo (Live adds a locator where the playhead is).")

    def toggle():
        song.set_or_delete_cue()
        hits = [x for x in song.cue_points if abs(float(x.time) - at) < EPS]
        if not hits:
            raise OpError("LIVE_ERROR", "Live didn't add the locator at beat %s" % _show(at))
        if was.get("name"):
            hits[0].name = was["name"]
    plan.step(MADE, (2, j), lambda: _at_playhead(ctx, at, toggle))


# ---- running --------------------------------------------------------------------------------------------------------

def _resized(changes):
    """The undo's own changes, with a clip it copied back in place to give it its end back (_clip_settings) as that
    clip's end set, not a clip gone and one made: so Redo leaves it for Live to cut short again as it did, by what
    lands on its tail, instead of making it again."""
    def place(e):
        at = e.get("at") or {}
        if e.get("unit") != "clip" or e.get("path") != "" or "arr" not in at:
            return None
        return json.dumps(at.get("track"), sort_keys=True), round(float(at["arr"].get("start") or 0.0), 6)
    made = [(i, place(e)) for i, e in enumerate(changes) if e.get("kind") == "created" and place(e) is not None]
    out, used, gone = list(changes), set(), set()
    for j, e in enumerate(changes):
        if e.get("kind") != "deleted" or place(e) is None or not isinstance(e.get("before"), dict):
            continue
        was = e["before"]
        for i, where in made:
            now = changes[i].get("after") or {}
            if i in used or where != place(e) or _eq(now.get("end_time"), was.get("end_time")):
                continue
            if _same_clip(now, was):
                out[i] = {"unit": "clip", "at": changes[i]["at"], "kind": "set", "path": "end_time",
                          "before": was.get("end_time"), "after": now.get("end_time")}
                used.add(i)
                gone.add(j)
                break
    return [x for n, x in enumerate(out) if n not in gone]


def _why(e):
    return e.message if isinstance(e, OpError) else (str(e) or type(e).__name__)


def _run(ctx, plan, act):
    """Every step in one Live undo step (Live keeps one open across ticks); then what the undo itself changed. A step
    may wait for Live: (ready, hint) or (ready, hint, cleanup), where cleanup runs if the wait never ends. The undo
    keeps its own deadline, short of the dispatcher's, so it always replies with what it did change."""
    song = ctx.song
    steps = [fn for _p, _o, fn in sorted(plan.steps, key=lambda s: (s[0], s[1]))]
    st = {"i": 0, "wait": None, "hint": None, "since": None, "cleanup": None, "open": False, "done": False}
    budget = WAIT_S * (len(steps) + 1) + 5.0
    until = ctx.clock() + budget
    try:
        song.begin_undo_step()
        st["open"] = True
    except Exception:
        pass

    def close():
        if st["open"]:
            st["open"] = False
            _try(song.end_undo_step)
        ctx.cache.pop(ops_undo.APPLYING, None)

    def give_up(why):
        cleanup, st["wait"], st["cleanup"] = st["cleanup"], None, None
        if cleanup is not None:
            _try(cleanup)
        return why

    def advance():
        """NOT_YET while a step waits for Live, None once every step ran, else why one failed."""
        while True:
            if st["wait"] is not None:
                try:
                    done = st["wait"]()
                except Exception as e:
                    return give_up(_why(e))
                if not done:
                    if ctx.clock() - st["since"] >= WAIT_S:
                        return give_up(st["hint"])
                    return NOT_YET if ctx.clock() < until else give_up("Live didn't finish the undo in time")
                st["wait"], st["cleanup"] = None, None
            if st["i"] >= len(steps):
                return None
            fn = steps[st["i"]]
            st["i"] += 1
            try:
                w = fn()
            except Exception as e:
                return _why(e)
            if isinstance(w, tuple):  # wait for Live; any other return is the step's own
                st["wait"], st["hint"], st["since"] = w[0], w[1], ctx.clock()
                st["cleanup"] = w[2] if len(w) > 2 else None

    def finish(why):
        st["done"] = True
        close()
        try:
            out, unread = _resized(ops_undo.changes(ctx, act)), None
        except Exception as e:
            out, unread = None, "Assist couldn't read what it changed in Live (%r)" % (e,)
        if why is None and unread is None:
            return {"ok": True, "changes": out}
        if why is None:
            raise OpError("NOT_RECORDED", "The undo went through, but %s." % unread, data={"unread": unread})
        if unread is not None:  # never an empty list for changes nobody could read
            raise OpError("PARTLY", "Live stopped this undo partway (%s), so only part of it was put back, and %s."
                          % (why, unread), data={"unread": unread})
        raise OpError("PARTLY", "Live stopped this undo partway (%s), so only part of it was put back." % why,
                      data={"changes": out})

    def check(deadline=None):
        r = advance()
        return r if r is NOT_YET else finish(r)

    def timed_out():  # the dispatcher's deadline, past the undo's own: only if Live stopped ticking it
        if not st["done"]:
            give_up(None)
            close()
            ctx.log("Audial: undo: apply %s timed out; what it changed wasn't read" % act["id"])

    r = check()
    if r is not NOT_YET:
        return r
    ctx.cache[ops_undo.APPLYING] = True  # until it ends: a new action's writes would land in this Live undo step
    return Pending(check, timeout_s=budget + 10.0, hint="Live didn't finish the undo", on_timeout=timed_out)


# ---- ops ------------------------------------------------------------------------------------------------------------

def _app_only(ctx):
    who = getattr(ctx, "current_client", None)
    if who is not None and who() != APP_CLIENT:
        raise OpError("FORBIDDEN", "Only the Audial Assist app undoes Assist's changes.")


def _not_now(ctx):
    if turn_open(ctx):
        raise OpError("TURN_OPEN", "the assistant's turn is still running")
    if ctx.cache.get(ops_undo.APPLYING):
        raise OpError("BUSY", "Assist is still undoing a change in Live. Try again when it's done.")
    st = ctx.cache.get("undo")
    act = st["open"] if st is not None else None
    client_of = getattr(ctx, "client_of", None)
    if act is not None and (client_of is None or _try(lambda: client_of(act["cid"])) is not None):
        raise OpError("BUSY", "Assist is still recording a change in Live (%s). Try again when it's done." % act["id"])


def op_apply(ctx, a):
    _app_only(ctx)
    _not_now(ctx)
    changes = a.get("changes")
    if not isinstance(changes, list):
        raise OpError("BAD_ARGS", "undo.apply needs the action's changes")
    if not changes:
        return {"ok": True, "changes": []}
    action = a.get("action") if isinstance(a.get("action"), str) and a.get("action") else "undo"
    act = ops_undo.new_action(ctx, action)
    plan = _plan(ctx, act, changes)
    hard = [c for c in plan.conflicts if not c.forceable]
    check = bool(a.get("check"))  # only say what changed since, and change nothing (the app asks before files too)
    if hard or (plan.conflicts and (check or not a.get("force"))):
        msg = ("Part of this can't be undone, so nothing was undone: %s: %s" % (hard[0].what, hard[0].why) if hard
               else "What this would undo changed since, so nothing was undone.")
        raise OpError("CHANGED", msg, data={"conflicts": [c.out() for c in plan.conflicts], "forceable": not hard})
    if check:
        return {"ok": True, "changes": None}
    ops_undo._capture(ctx, act, plan.specs)  # what the undo will change, read before it does
    return _run(ctx, plan, act)


def _off(d):
    _i, on = ops_keep._device_on(d)
    was, off = _try(lambda: float(on.value)), _try(lambda: float(on.min))
    return was is not None and off is not None and was == off


def _listed(ctx, t, x):
    """(device, path, names) of kept device `x` ({"device", "names", ...} in its track's list), or None if it's gone.
    Only one switched off counts (ops_keep switches kept ones off): one that is on may be the user's, and Remove for
    good deletes for real."""
    path, names = x.get("device") or [], x.get("names") or []
    hit = _walk(t, path)
    if hit is not None and hit[1] == names and _off(hit[0]):
        d = hit[0]
    else:  # moved along since: the only switched-off one with its names
        same = [y["obj"] for y in ops_undo.device_tree(ctx, t)[1].values()
                if y["names"] == names and len(y["path"]) == len(path) and _off(y["obj"])]
        if len(same) != 1:
            return None
        d = same[0]
    where = ops_keep._walk_devices(_try(lambda: list(t.devices), []), (), [], d)
    return (d, list(where[0]), where[1]) if where is not None else None


def op_kept(ctx, a):
    """What Assist keeps instead of having deleted it: {"tracks": [{"track", "kept"}], "devices": [{"track",
    "device", "names", "kept"}]}, where each is now; "kept" is its mark ({"action", "at"})."""
    _app_only(ctx)
    tracks, devices = [], []
    for t in ops_keep._tracks(ctx.song):
        at = ops_undo._addr(ctx, t)
        if at is None:
            continue
        mark = ops_keep.is_kept(t)
        if mark is not None:
            tracks.append(dict(at, kept=_mark_of(mark)))
        for x in ops_keep.kept_devices(t):
            hit = _listed(ctx, t, x)
            if hit is not None:
                devices.append(dict(at, device=hit[1], names=hit[2], kept=_mark_of(x)))
    return {"tracks": tracks, "devices": devices}


def _purge_device(ctx, x):
    try:
        t = _track(ctx, x)
    except _No:
        return False
    found = [(y, _listed(ctx, t, y)) for y in ops_keep.kept_devices(t)]  # where each is, before anything moves up
    mine = [(y, h) for y, h in found if _same_mark(_mark_of(y), x.get("kept")) and y.get("names") == x.get("names")]
    exact = [(y, h) for y, h in mine if h is not None and h[1] == list(x.get("device") or [])]
    if not mine:
        return False
    y0, h0 = (exact or mine)[0]
    if h0 is not None:
        _delete_device(ctx, h0[0])
    rest = []
    for y, h in found:
        if y is y0:
            continue
        if h is None:  # not found now (switched on, or moved off its path): its entry stays as it is
            rest.append(y)
            continue
        where = ops_keep._walk_devices(list(t.devices), (), [], h[0])
        if where is not None:  # else it went with the one removed (it was inside it)
            rest.append(dict(y, device=list(where[0]), names=where[1]))
    t.set_data(ops_keep.KEPT_DEVICES_KEY, json.dumps(rest))
    return h0 is not None


def _purge_track(ctx, x):
    want = x.get("track") or {}
    hits = [t for t in ops_keep._tracks(ctx.song)
            if _same_mark(ops_keep.is_kept(t), x.get("kept")) and _name(t) == want.get("name")]
    if len(hits) > 1:
        hits = [t for t in hits if (ops_undo._addr(ctx, t) or {}).get("track") == want] or hits[:1]
    if not hits:
        return False
    strays = [repr(_name(m)) for m in ops_keep._with_members(ctx.song, hits[0])[1:] if ops_keep.is_kept(m) is None]
    if strays:  # the user put them in it since: deleting the group would delete them
        raise OpError("REFUSED", "%r holds tracks Assist didn't keep (%s), so Assist didn't remove it."
                      % (_name(hits[0]), ", ".join(strays)))
    return _delete_track(ctx, hits[0])


def op_purge_kept(ctx, a):
    """Remove kept tracks and devices for good ({"items": what undo.kept lists}): {"removed", "gone" (not there any
    more), "failed"?}. A real delete, recorded nowhere, in one Live undo step: a group goes with its tracks."""
    _app_only(ctx)
    _not_now(ctx)
    items = a.get("items")
    if not isinstance(items, list) or not all(isinstance(x, dict) for x in items):
        raise OpError("BAD_ARGS", "undo.purge_kept needs the items undo.kept lists")
    devices = [x for x in items if "device" in x]
    tracks = sorted((x for x in items if "device" not in x), key=lambda x: (x.get("track") or {}).get("index") or 0)

    def run():
        out = {"removed": [], "gone": []}
        for x, purge in [(x, _purge_device) for x in devices] + [(x, _purge_track) for x in tracks]:
            try:
                out["removed" if purge(ctx, x) else "gone"].append(x)
            except Exception as e:
                out.setdefault("failed", []).append({"item": x, "why": _why(e)})
        return out
    return ops_set._undo_step(ctx, run)


OPS = {
    "undo.apply": op_apply,
    "undo.kept": op_kept,
    "undo.purge_kept": op_purge_kept,
}
