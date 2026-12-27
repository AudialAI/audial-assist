"""While the app's tool server records an action (ops_undo), nothing Live's API can't rebuild is destroyed, and what
can't be undone at all is refused.

  A deleted track (a group: with every track in it)  kept: muted, unsoloed, disarmed and folded, and marked with
                                                     set_data("audial.kept", {"action", "at"}); recorded as "kept"
  A deleted device (on a track or in a chain)        kept: switched off ("Device On" 0) and listed in its track's
                                                     "audial.kept_devices"; recorded as "kept"
  A deleted or replaced clip                         goes only when it can be rebuilt exactly (rebuildable); else
                                                     refused. A clip put in the arrangement over one is checked too.
  An instrument loaded over the track's instrument   refused. A plug-in of unknown kind is loaded on a scratch track
                                                     first: an effect moves to the track, an instrument is refused.
  An envelope that is there already                  refused (a new one is fine: its undo clears it)
  lom.call                                           only RECORDABLE methods; IRREVERSIBLE ones refused with why;
                                                     PARTLY ones counted as untracked
  lom.set                                            recorded exactly against the object a unit names; on anything
                                                     else, counted as untracked
  dev.exec                                           off while an action is open, and for the app's tool server
What the action made itself (a track, a clip, a device it added, an envelope) is changed or deleted for real: nothing
of the user's goes with it. With no action open, nothing here does anything, except that a browser load still in
flight, whoever started it, holds back every other load until it lands (begin_load).

A kept entry is {"unit": "track"|"devices", "at", "kind": "kept", "path": "", "before": {path: value}, "after":
{path: value, "kept": {"action", "at"}}} (a device's adds "names"): `before` holds the values keeping changed,
`after` the same as kept, and the mark left in the set. Marks are JSON text, as the app's own set data is; "at" is
epoch milliseconds. Keeping is all or nothing: what can't be kept whole is left as it was and refused. A kept track
has no name for lookups (lom.find_track): only its id or index reaches it.
"""
import json
import os
import time

from . import lom
from .dispatch import OpError
from .ops_turns import APP_SERVER_CLIENT

CODE = "NOT_UNDOABLE"
KEPT_KEY = "audial.kept"
KEPT_DEVICES_KEY = "audial.kept_devices"
KEPT_MSG = "Kept muted so it can be undone: the user can remove it for good from Assist."
CLIP_MSG = ("That clip has automation or warping Assist can't put back exactly, so it wasn't removed. Ask the user to "
            "remove it.")
REPLACE_MSG = ("That would replace %s, which Assist can't put back. Load it on a new track, or ask the user to remove "
               "%s first.")
ENVELOPE_MSG = "That clip already has automation for %s, which Assist can't put back exactly. Ask the user first."
IRREVERSIBLE_MSG = "%s can't be undone, so Assist won't do it. The user can do it in Live."
EXEC_MSG = "dev.exec can't be undone, so it's off while Assist records changes."
UNLISTED_MSG = ("Assist can't undo %s, so it won't call it while it records changes. Use one of Assist's own tools "
                "instead, or ask the user to do it in Live.")
PROBE_MSG = ("That plug-in might be an instrument, which would replace %s, and Assist can't put that back. Load it on a "
             "new track, or ask the user to remove %s first.")
SCRATCH_NAME = "Audial scratch (safe to delete)"

# Every method audial-live's own tools pass to lom.call (tests/mcp/test_undo_refusals.py scans tools/*.py), and
# playing, looking and reading. What each changes is in what ops_undo reads (the unit its target is in; the whole set
# for most song methods) or isn't the set at all, except PARTLY's. lom.call refuses any other method while an action
# records. "undo" and "redo" are the song's only (ONLY_ON; a Looper's undo is IRREVERSIBLE): lom.op_call refuses
# the song's while an action records or a turn is open, so Live's undo never runs inside an action.
RECORDABLE = frozenset((
    # playing and launching
    "start_playing", "stop_playing", "continue_playing", "play_selection", "stop_all_clips", "jump", "jump_by",
    "jump_to_next_cue", "jump_to_prev_cue", "scrub_by", "fire", "fire_as_selected", "stop", "play",
    "set_fire_button_state", "jump_in_running_session_clip", "move_playing_pos", "scrub", "stop_scrub",
    # the view and the selection
    "show_view", "hide_view", "focus_view", "zoom_view", "scroll_view", "toggle_browse", "is_view_visible",
    "available_main_views", "select_device", "select_instrument", "select_all_notes", "deselect_all_notes",
    # reads
    "get_data", "get_selected_notes_extended", "beat_to_sample_time", "sample_to_beat_time", "get_beats_loop_length",
    "get_beats_loop_start", "get_current_beats_song_time", "get_current_smpte_song_time",
    # the song ("undo" and "redo" are refused in a turn, which every app action is in: see lom.op_call)
    "tap_tempo", "undo", "redo", "begin_undo_step", "end_undo_step", "capture_midi", "set_or_delete_cue",
    "re_enable_automation", "capture_and_insert_scene", "create_scene", "duplicate_scene", "delete_scene",
    "trigger_session_record", "set_data", "move_device", "create_take_lane",
    # clips
    "move_warp_marker", "remove_warp_marker", "duplicate_loop", "duplicate_region", "quantize",
    # devices: racks, the Looper, Simpler
    "insert_device", "delete_device", "insert_chain", "copy_pad", "store_variation", "recall_selected_variation",
    "recall_last_used_variation", "randomize_macros", "add_macro", "remove_macro", "double_speed", "half_speed",
    "double_length", "export_to_clip_slot", "reverse", "warp_as", "warp_double", "warp_half",
))
ONLY_ON = {"undo": "Song", "redo": "Song"}
# RECORDABLE methods that also change what no unit reads (a rack's variations and visible macros, a take lane, how a
# Simpler's sample is reversed or warped, the Looper's speed and length): each call counts as untracked.
PARTLY = frozenset(("store_variation", "add_macro", "remove_macro", "reverse", "warp_as", "warp_double", "warp_half",
                    "create_take_lane", "double_speed", "half_speed", "double_length"))
# Methods that destroy what nothing can put back: refused while an action records, with what they'd do. A MIDI
# clip's crop is the one exception (its notes and markers are read): see _irreversible.
IRREVERSIBLE = {
    "crop": "Cropping a sample",
    "insert_slice": "Changing a sample's slices",
    "move_slice": "Changing a sample's slices",
    "remove_slice": "Changing a sample's slices",
    "clear_slices": "Changing a sample's slices",
    "reset_slices": "Changing a sample's slices",
    "clear": "Clearing the Looper",
    "record": "Recording into the Looper",
    "overdub": "Overdubbing in the Looper",
    "half_length": "Halving the Looper's length",
    "save_preset_to_compare_ab_slot": "Saving over a device's A/B compare preset",
    "delete_selected_variation": "Deleting a rack variation",
}
# Live's own instruments, for device.load's insert by name (anything else it inserts is an effect)
NATIVE_INSTRUMENTS = frozenset((
    "Analog", "Bass", "Collision", "Drift", "Drum Rack", "Drum Sampler", "Electric", "Emit", "External Instrument",
    "Impulse", "Instrument Rack", "Meld", "Operator", "Poli", "Sampler", "Simpler", "Tension", "Vector FM",
    "Vector Grain", "Wavetable",
))
_NATIVE = frozenset(n.lower() for n in NATIVE_INSTRUMENTS)
EFFECT_ROOTS = ("audio_effects", "midi_effects")
INSTRUMENT_ROOTS = ("instruments", "sounds", "drums")
PLUGIN_CLASSES = ("PluginDevice", "AuPluginDevice")  # Live's class for a VST, and for an Audio Unit
MIXER_KNOBS = ("volume", "panning", "track_activator", "crossfader", "cue_volume", "song_tempo", "left_split_stereo",
               "right_split_stereo")
AUDIO_EXTS = (".wav", ".aif", ".aiff", ".flac", ".mp3", ".ogg", ".m4a", ".mp4", ".aac", ".alac", ".caf")
PRESET_EXTS = (".adv", ".adg", ".vstpreset", ".fxp", ".fxb", ".aupreset", ".amxd")  # device presets, Max devices
INSTRUMENT, AUDIO_EFFECT, MIDI_EFFECT = 1, 2, 4  # Live's DeviceType
ROUTING = ("input_routing_type", "input_routing_channel", "output_routing_type", "output_routing_channel")  # compared
EPS = 1e-6
_key = lom.Registry._key


def _try(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _same(a, b):
    if a is None or b is None:
        return False
    try:
        return bool(a == b)
    except Exception:  # a deleted object can refuse to compare
        return False


def recording(ctx):
    """The open action (ops_undo), when the op running now is a write from the app's tool server; else None."""
    st = ctx.cache.get("undo")
    if st is None or st["open"] is None or not getattr(ctx, "writing", False):
        return None
    who = getattr(ctx, "current_client", None)
    try:
        if who is None or who() != APP_SERVER_CLIENT:
            return None
    except Exception:
        return None
    return st["open"]


def changes_nothing(ctx):
    """The op running now changes nothing in the set (playback): it isn't counted as untracked (ops_undo)."""
    act = recording(ctx)
    if act is not None:
        act["op_touched"] = True


def takes_land_where_read(ctx):
    """transport.play_range record=true: Live records takes on every armed track (and the selected one, with auto-arm).
    When each of those is a track the open action reads in full (it touched it, made it, or reads the whole set), the
    takes are in the record, so the op changes nothing more; an armed track it doesn't read keeps it counted as
    untracked (ops_undo.end_write), since its takes would be missing."""
    act = recording(ctx)
    if act is None:
        return
    for t in _try(lambda: list(ctx.song.tracks), []):
        armed = _try(lambda: bool(t.can_be_armed and (t.arm or getattr(t, "implicit_arm", False))), False)
        k = _key(t)
        if armed and not act["all"] and ("track", k) not in act["units"] and k in act["tracks0"]:
            return
    act["op_touched"] = True


def unrecorded(ctx, act=None):
    """The op running now changes something no unit reads: it is counted as untracked (ops_undo.end_write)."""
    act = act or recording(ctx)
    if act is not None:
        act["op_partial"] = True


def _mark(act):
    return {"action": act["id"], "at": int(time.time() * 1000)}


def _json(raw):
    if isinstance(raw, (dict, list)):
        return raw
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


def is_kept(t):
    """The mark ({"action", "at"}) on a track Assist kept instead of deleting it; None for any other track."""
    raw = _try(lambda: t.get_data(KEPT_KEY, None))
    if raw is None or raw == "":
        return None
    v = _json(raw)
    return v if isinstance(v, dict) else {"action": None, "at": None}


def kept_devices(t):
    """The devices Assist kept on track `t`, as the track lists them: [{"action", "at", "device", "names"}]."""
    v = _json(_try(lambda: t.get_data(KEPT_DEVICES_KEY, None)))
    return v if isinstance(v, list) else []


# ---- where things are, and what the action made itself ----------------------------------------------------------------

def _tracks(song):
    master = _try(lambda: song.master_track)
    return list(_try(lambda: song.tracks, [])) + list(_try(lambda: song.return_tracks, [])) + (
        [master] if master is not None else [])


def _walk_devices(devs, path, names, x):
    """(path, names) of device or chain `x` among `devs` and their racks' chains, as ops_undo addresses them."""
    for i, d in enumerate(devs):
        p, nm = path + (i,), names + [lom._safe_name(d)]
        if _same(d, x):
            return p, nm
        for j, ch in enumerate(_try(lambda: list(d.chains), [])):
            cp, cn = p + (j,), nm + [lom._safe_name(ch)]
            if _same(ch, x):
                return cp, cn
            hit = _walk_devices(_try(lambda: list(ch.devices), []), cp, cn, x)
            if hit is not None:
                return hit
    return None


def track_of(ctx, x):
    """The track `x` is on (itself, for a track): by its parents, else by looking through every track's devices."""
    y = x
    for _ in range(12):
        if y is None:
            break
        if type(y).__name__ == "Track":
            return y
        y = _try(lambda: y.canonical_parent)
    for t in _tracks(ctx.song):
        if _walk_devices(_try(lambda: list(t.devices), []), (), [], x) is not None:
            return t
    return None


def was_there(act, t):
    """True when track `t` was in the set as action `act` began."""
    return _key(t) in act["tracks0"]


def _made_clip(act, clip, track):
    """True when the action made `clip` itself: its track is new, or wasn't holding it when first read."""
    tk = _key(track)
    if tk not in act["tracks0"]:
        return True
    u = act["units"].get(("track", tk))
    if u is None or "before" not in u:
        return False
    return _key(clip) not in set(k for k, _i, _s in u["before"]["clips"])


def _made_device(act, dev, track):
    tk = _key(track)
    if tk not in act["tracks0"]:
        return True
    tree = act["trees"].get(tk)
    return tree is not None and _key(dev) not in tree[1]


def _mixer_path(md, p, prefix):
    if md is None:
        return None
    for n in MIXER_KNOBS:
        if _same(p, _try(lambda: getattr(md, n))):
            return "%smixer_device.%s" % (prefix, n)
    for i, x in enumerate(_try(lambda: list(md.sends), [])):
        if _same(p, x):
            return "%smixer_device.sends[%d]" % (prefix, i)
    return None


def _param_path(t, p):
    """The LOM path of parameter `p` from its track ("mixer_device.volume", "devices[0].chains[1].devices[0]
    .parameters[3]"); None when it isn't one of the track's."""
    hit = _mixer_path(_try(lambda: t.mixer_device), p, "")
    if hit is not None:
        return hit

    def look(devs, prefix):
        for i, d in enumerate(devs):
            here = "%sdevices[%d]" % (prefix, i)
            for j, x in enumerate(_try(lambda: list(d.parameters), [])):
                if _same(p, x):
                    return "%s.parameters[%d]" % (here, j)
            for j, ch in enumerate(_try(lambda: list(d.chains), [])):
                where = "%s.chains[%d]." % (here, j)
                found = _mixer_path(_try(lambda: ch.mixer_device), p, where) or look(
                    _try(lambda: list(ch.devices), []), where)
                if found is not None:
                    return found
        return None

    return look(_try(lambda: list(t.devices), []), "")


_ONE = ("view", "mixer_device", "sample", "groove_pool", "clip") + MIXER_KNOBS
_MANY = ("drum_pads", "chains", "return_chains", "devices", "parameters", "clip_slots", "scenes", "cue_points",
         "grooves", "sends")


def _seg(parent, x):
    """The LOM path segment from `parent` to `x` ("sample", "drum_pads[3]"); None when it isn't one of these."""
    for n in _ONE:
        if _same(_try(lambda: getattr(parent, n)), x):
            return n
    for n in _MANY:
        for i, y in enumerate(_try(lambda: list(getattr(parent, n)), [])):
            if _same(y, x):
                return "%s[%d]" % (n, i)
    return None


def _base(ctx, x):
    """The unit an object itself is addressed by: ("song" | "track" | "clip" | "devices"), or None."""
    name = type(x).__name__
    if _same(x, ctx.song):
        return "song"
    if name == "Track":
        return "track"
    if name == "Clip":
        return "clip"
    if name in ("Chain", "DrumChain") or (name.endswith("Device") and name != "MixerDevice"):
        return "devices"
    return None


def _locate(ctx, x):
    """(unit, base, path prefix) for a value set on `x`: the nearest object up its LOM path that ops_undo addresses (a
    track, a clip, a device or chain, the song) and the path to `x` from it ("drum_pads[0].", "groove_pool.grooves[1]
    .", "clip_slots[2]."). None when there is none: the change goes unrecorded."""
    unit = _base(ctx, x)
    if unit is not None:
        return (unit, x, "")
    for t in _tracks(ctx.song):  # a track's view and mixer, whose parent Live may not give
        if _same(x, _try(lambda: t.view)):
            return ("track", t, "view.")
        md = _try(lambda: t.mixer_device)
        if _same(x, md):
            return ("track", t, "mixer_device.")
        hit = _mixer_path(md, x, "") if type(x).__name__ == "DeviceParameter" else None
        if hit is not None:
            return ("track", t, hit + ".")
    segs, y = [], x
    for _ in range(8):
        parent = _try(lambda: y.canonical_parent)
        seg = _seg(parent, y) if parent is not None else None
        if seg is None:
            return None
        segs.append(seg)
        unit = _base(ctx, parent)
        if unit is not None:
            return (unit, parent, ".".join(reversed(segs)) + ".")
        y = parent
    return None


def _is_view(ctx, x):
    """The song's or the application's view, the application or its browser: what nobody's set holds."""
    app = _try(lambda: ctx.app)
    outside = [_try(lambda: ctx.song.view), app, _try(lambda: app.view), _try(lambda: app.browser)]
    return any(_same(x, y) for y in outside if y is not None)


def _value(v):
    """A value recorded exactly: a plain one; None (not recorded) for anything else (an object, a list)."""
    return v if isinstance(v, (bool, int, float, str)) else None


def read(base, path):
    """The value at `path` from `base` ("data:<key>" for set data); None when it can't be read."""
    if path.startswith("data:"):
        return _value(_try(lambda: base.get_data(path[5:], None)))
    return _value(_try(lambda: lom.walk(base, path)))


def _note(act, target, attr, before):
    """Record `attr` of `target` exactly: its value the first time the action set it, read again at the end, where
    `target` is then (ops_undo._extra_changes)."""
    k = (_key(target), attr)
    if k in act["valued"]:
        return
    act["valued"].add(k)
    act["extra"].append({"what": "value", "target": target, "attr": attr, "before": before})


def placed(ctx, target, attr):
    """(unit, base, path) a value recorded with _note has now; None when its object can't be placed any more."""
    loc = _locate(ctx, target)
    if loc is None or (attr.startswith("data:") and loc[2]):
        return None
    return loc[0], loc[1], loc[2] + attr


def read_first(ctx, obj):
    """Have the open action read what `obj` belongs to before it changes (ops_undo), without the set mirror's
    bookkeeping lom.touch does as well."""
    from . import ops_undo  # here: ops_undo imports this module
    ops_undo.on_touch(ctx, obj)


def before_set(ctx, obj, path):
    """lom.set is about to set `path` on `obj`: while an action records, what it changes is read first and the value
    recorded exactly, against the nearest object a unit names (_locate). Setting a view (the selection, what is shown)
    changes nothing in the set; a value nothing can place, or an object one, counts as untracked."""
    act = recording(ctx)
    if act is None:
        return
    parent_path, _, last = str(path).rpartition(".")
    parent = _try(lambda: lom.walk(obj, parent_path) if parent_path else obj)
    if parent is None:
        return  # lom.set reports the bad path
    if _is_view(ctx, parent):
        changes_nothing(ctx)
        return
    read_first(ctx, parent)
    before = _try(lambda: getattr(parent, last))
    if _locate(ctx, parent) is None or (before is not None and _value(before) is None and last not in ROUTING):
        unrecorded(ctx, act)  # nothing reads it again at the end: what it changes may be missing from the record
        return
    if last not in ROUTING:  # a track's routings are compared, by name, with the track
        _note(act, parent, last, _value(before))


# ---- keeping ------------------------------------------------------------------------------------------------------

def _grouped(t):
    return _try(lambda: bool(t.is_grouped), False)


def _with_members(song, t):
    """`t` and, for a group, every track inside it (nested groups' too), in the set's order."""
    out = [t]
    for x in _try(lambda: list(song.tracks), []):
        g = x
        while _grouped(g):
            g = _try(lambda: g.group_track)
            if _same(g, t):
                out.append(x)
                break
    return out


def _put(obj, path, value):
    parent_path, _, last = path.rpartition(".")
    setattr(lom.walk(obj, parent_path) if parent_path else obj, last, value)


def _plain(v):
    return v if isinstance(v, (bool, int, float, str)) or v is None else str(v)


def _keep_values(t):
    """({path: now}, {path: as kept}) for a track: it plays nothing (muted, no solo), records nothing, is folded."""
    want = [("mute", True), ("solo", False)]
    if _try(lambda: t.can_be_armed, False):
        want.append(("arm", False))
    if _try(lambda: t.is_foldable, False):
        want.append(("fold_state", 1))
    want.append(("view.is_collapsed", True))
    before, after = {}, {}
    for path, v in want:
        was = _try(lambda: lom.walk(t, path))
        if was is not None:
            before[path], after[path] = _plain(was), v
    return before, after


def keep_track(ctx, act, t):
    """Keep track `t` (a group: with every track in it) instead of deleting it; the op's reply. Tracks the action
    made are kept with it, unrecorded: its undo deletes them. All or nothing: if one can't be kept, what was done is
    put back and the delete refused."""
    tracks = _with_members(ctx.song, t)
    for x in tracks:
        lom.touch(ctx, x)  # each one read before it changes: a group's tracks weren't resolved
    mark = _mark(act)
    plans = [(x,) + _keep_values(x) for x in tracks if is_kept(x) is None]  # kept already: nothing changes
    done, marked = [], []
    try:
        for x, before, after in plans:
            for path, v in after.items():
                _put(x, path, v)
                done.append((x, path, before[path]))
        for x, _b, _a in plans:
            x.set_data(KEPT_KEY, json.dumps(mark))
            marked.append(x)
    except Exception as e:
        for x, path, was in reversed(done):
            _try(lambda: _put(x, path, was))
        for x in marked:
            _try(lambda: x.set_data(KEPT_KEY, ""))  # "" is no mark (is_kept)
        raise OpError("NOT_RECORDED", "Assist couldn't keep %r so it can be undone (%r), so nothing was deleted."
                      % (lom._safe_name(t), e))
    for x, before, after in plans:
        if was_there(act, x):
            act["extra"].append({"what": "track", "obj": x, "before": before, "after": dict(after, kept=mark)})
    return {"kept": [lom._safe_name(x) for x in tracks], "message": KEPT_MSG}


def _device_on(dev):
    params = _try(lambda: list(dev.parameters), [])
    for i, p in enumerate(params):
        if lom._safe_name(p) == "Device On" or _try(lambda: p.original_name) == "Device On":
            return i, p
    return (0, params[0]) if params else (None, None)


def keep_device(ctx, act, dev):
    """Keep `dev` switched off instead of deleting it. False when the action made it: delete it for real. Switched
    off first and listed only then; one whose switch is mapped or automated, or won't go off, is refused unchanged."""
    lom.touch(ctx, dev)  # its track's devices read before it changes
    name = lom._safe_name(dev)
    t = track_of(ctx, dev)
    if t is None:
        raise OpError("NOT_RECORDED", "Assist couldn't tell which track %r is on, so it wasn't deleted." % name)
    if _made_device(act, dev, t):
        return False
    i, on = _device_on(dev)
    where = _walk_devices(_try(lambda: list(t.devices), []), (), [], dev)
    if on is None or where is None:
        raise OpError("NOT_RECORDED", "Assist couldn't switch %r off, so it wasn't deleted." % name)
    if not _try(lambda: bool(on.is_enabled), False) or _try(lambda: int(on.automation_state), 0) == 1:
        raise OpError("NOT_RECORDED", "%r's on/off switch is mapped or automated, so Assist can't switch it off to keep "
                                      "it, and didn't delete it. Ask the user to remove it." % name)
    path, names = list(where[0]), where[1]
    listed = kept_devices(t)
    was, off = float(on.value), float(on.min)
    if was == off and any(x.get("device") == path and x.get("names") == names for x in listed):
        return True  # kept already
    mark = _mark(act)
    try:
        on.value = off
        if float(on.value) != off:
            raise RuntimeError("it stayed on")
        t.set_data(KEPT_DEVICES_KEY, json.dumps(listed + [dict(mark, device=path, names=names)]))
    except Exception as e:
        _try(lambda: setattr(on, "value", was))
        raise OpError("NOT_RECORDED", "Assist couldn't switch %r off and mark it so it can be undone (%r), so it "
                                      "wasn't deleted." % (name, e))
    key = "parameters[%d].value" % i
    act["extra"].append({"what": "device", "obj": dev, "before": {key: was},
                         "after": {key: off, "kept": mark}})
    return True


# ---- refusing -------------------------------------------------------------------------------------------------------

def rebuildable(c):
    """True when undo can rebuild clip `c` exactly from what ops_undo reads of it: a MIDI clip, or an audio clip whose
    file is there and whose first warp marker is at [0, 0]; neither with envelopes."""
    if _try(lambda: bool(c.has_envelopes), True):
        return False
    if _try(lambda: bool(c.is_midi_clip), False):
        return True
    if not _try(lambda: bool(c.is_audio_clip), False):
        return False
    path = _try(lambda: c.file_path)
    if not isinstance(path, str) or not path or not os.path.isfile(path):
        return False
    first = _try(lambda: list(c.warp_markers)[0])
    return first is not None and abs(float(first.beat_time)) < EPS and abs(float(first.sample_time)) < EPS


def check_clip(ctx, c, act=None):
    """While an action records: refuse removing or replacing clip `c` unless it can be rebuilt exactly, or the action
    made it."""
    act = act or recording(ctx)
    if act is None or c is None:
        return
    t = track_of(ctx, c)
    if t is not None and _made_clip(act, c, t):
        return
    if not rebuildable(c):
        raise OpError(CODE, CLIP_MSG)


def check_span(ctx, track, start, end, but=None, act=None):
    """While an action records: refuse putting a clip over [start, end) of `track`'s arrangement when a clip there
    (other than `but`) can't be rebuilt exactly: Live trims or removes what it lands on. `end` None: the new clip's
    length isn't known, so every clip that ends after `start` counts."""
    act = act or recording(ctx)
    if act is None:
        return
    for c in _try(lambda: list(track.arrangement_clips), []):
        if not _same(c, but) and (end is None or c.start_time < end - EPS) and c.end_time > start + EPS:
            check_clip(ctx, c, act)


def at_risk(ctx, track, start, act=None):
    """True while an action records and a clip on `track`'s arrangement that ends after `start` can't be rebuilt:
    only then does what a new clip at `start` covers need measuring."""
    act = act or recording(ctx)
    if act is None:
        return False
    for c in _try(lambda: list(track.arrangement_clips), []):
        if _try(lambda c=c: c.end_time, 0.0) > start + EPS:
            try:
                check_clip(ctx, c, act)
            except OpError:
                return True
    return False


def instrument_of(owner):
    """The instrument on a track or chain (not inside its racks), or None."""
    for d in _try(lambda: list(owner.devices), []):
        if _try(lambda: int(d.type)) == INSTRUMENT:
            return d
    return None


def check_replace(ctx, owner, name=None):
    """Refuse loading an instrument onto `owner` when it has one (Live would replace it); `name` is a native device
    being inserted by name (only an instrument replaces)."""
    if name is not None and str(name).lower() not in _NATIVE:
        return
    old = instrument_of(owner)
    if old is not None:
        n = lom._safe_name(old)
        raise OpError(CODE, REPLACE_MSG % (n, n))


def load_kind(root, path, name, track):
    """What loading this browser item onto `track` puts there: "instrument" (from Live's instrument, sound or drum
    roots, or a sample on a MIDI track: it becomes a Simpler), "effect" (from Live's effect roots), "other" (a sample
    on an audio track) or None: anything else. Folder names don't count: the Plug-Ins root is grouped by format and
    maker ("Native Instruments" holds effects), and any folder can hold anything."""
    if str(name or "").lower().endswith(AUDIO_EXTS):
        return "instrument" if _try(lambda: bool(track.has_midi_input), False) else "other"
    root = str(root or "").split(":")[0]
    if root in EFFECT_ROOTS:
        return "effect"
    if root in INSTRUMENT_ROOTS:
        return "instrument"
    return None


def is_device_item(item):
    """True for a browser item that loads as devices: a device or plug-in, or a device preset (.adv, .adg,
    .vstpreset ...). Only these are tried on a scratch track (check_load)."""
    return bool(_try(lambda: item.is_device, False)) or lom._safe_name(item).lower().endswith(PRESET_EXTS)


def check_load(ctx, act, track, slot, root, path, name, device=True):
    """Refuse a browser load that would replace what Assist can't put back: the hot-swap target (unless the action
    made it), the track's instrument, or a slot's clip that can't be rebuilt. "probe": the item is a device of
    unknown kind (`device`: is_device_item) and the track has an instrument, so it is loaded onto a scratch track
    first (place_probed); anything else of unknown kind is refused."""
    hot = _try(lambda: ctx.app.browser.hotswap_target)
    if hot is not None:
        t = track_of(ctx, hot)
        mine = _base(ctx, hot) == "devices" and t is not None and _made_device(act, hot, t)
        if not mine:
            n = lom._safe_name(hot) or "the selected device"
            raise OpError(CODE, REPLACE_MSG % (n, n))
        return None
    if slot is not None:
        if _try(lambda: slot.has_clip, False):
            check_clip(ctx, slot.clip, act)
        return None
    kind = load_kind(root, path, name, track)
    old = instrument_of(track)
    if old is None or kind in ("effect", "other"):
        return None
    n = lom._safe_name(old)
    if kind == "instrument" or not device:
        raise OpError(CODE, REPLACE_MSG % (n, n))
    if not hasattr(ctx.song, "move_device"):
        raise OpError(CODE, PROBE_MSG % (n, n))
    return "probe"


def scratch_track(ctx):
    """A MIDI track at the end of the set to load an item of unknown kind onto (the action made it: it is deleted for
    real, and its undo has nothing of it). If it can't be named, it is deleted again and the load refused."""
    song = ctx.song
    song.create_midi_track(len(song.tracks))
    t = list(song.tracks)[-1]
    try:
        t.name = SCRATCH_NAME
    except Exception as e:
        drop_scratch(ctx, t)
        raise OpError("LIVE_ERROR", "Assist couldn't set up the track it tries plug-ins on (%r), so nothing was "
                                    "loaded." % (e,))
    return t


def drop_scratch(ctx, t):
    song = ctx.song
    for i, x in enumerate(list(song.tracks)):
        if _same(x, t):
            song.delete_track(i)
            return


# ---- a browser load in flight -----------------------------------------------------------------------------------------
# Live loads a browser item on a later tick, onto whatever track is selected then, and it can take longer than the op
# waits. Another load meanwhile would select its own track, and the first item would land there (and replace its
# instrument). So one load is in flight at a time, whoever starts it, until its item lands or it can't any more: another
# set is open, the Remote Script reloads (the record goes with it), or LOAD_GRACE_S passes after the op stopped waiting.
# 120 s: a load that hasn't landed by then almost certainly never will (a missing plug-in, a preset Live can't open),
# and the slowest plug-ins (big sample libraries, a first-run licence check) still land inside it, on top of the op's own
# wait.
LOAD_GRACE_S = 120.0
LOAD_SCAN_S = 0.1  # how often the set is looked through for a load that timed out (Live's display rate)
LAND_SETTLE_S = 0.2  # after a late landing, how long Live's arming is put back (as ops_browser.LOAD_ARM_SETTLE_S)
BUSY_MSG = ("An earlier load (%r) is still finishing in Live, and a new one now could put it on the wrong track. Wait "
            "a few seconds, then try again (Assist waits for it for up to %d s more).")


def begin_load(ctx, name, track, scratch=None, slot=None, arms=None, timeout_s=0.0, plugin=False):
    """Browser item `name` is about to be loaded onto `track` (it is the scratch track `scratch` when the item is tried
    there first) or into `slot`. `plugin`: the item is a plug-in (from the browser's Plug-Ins), which may land under
    its maker's name (came). Until it lands, no other load starts (check_loading). Returns the record (end_load)."""
    clip = _try(lambda: slot.clip) if slot is not None and _try(lambda: slot.has_clip, False) else None
    rec = {"name": name, "song": ctx.song, "track": track, "scratch": scratch, "slot": slot, "plugin": bool(plugin),
           "clip": None if clip is None else _key(clip), "devices": _device_keys(ctx), "arms": arms or {},
           "waiting": True, "until": ctx.clock() + timeout_s + LOAD_GRACE_S, "scan_at": 0.0, "landed": None}
    ctx.cache["loading"] = rec
    return rec


def _device_keys(ctx):
    out = set()
    for t in _tracks(ctx.song):
        out.update(_key(d) for d in _try(lambda t=t: list(t.devices), []))
    return out


def begin_write(ctx):
    """Before each write op (core) while a load is in flight: the devices there are now. What the op itself adds
    (end_write) is Assist's, never the item landing: Live lands a load only between ticks, never inside an op."""
    rec = ctx.cache.get("loading")
    if rec is not None:
        rec["pre"] = _device_keys(ctx)


def end_write(ctx):
    rec = ctx.cache.get("loading")
    pre = rec.pop("pre", None) if rec is not None else None
    if pre is not None:
        rec["devices"].update(_device_keys(ctx) - pre)


def end_load(ctx, rec):
    """Load `rec` landed, or never started: other loads may go."""
    if rec is not None and ctx.cache.get("loading") is rec:
        ctx.cache.pop("loading", None)


def load_timed_out(ctx, rec):
    """The op loading `rec` stopped waiting, but Live may still land it: for LOAD_GRACE_S more, other loads are refused
    and its scratch track stays selected, until it lands (tidy_load). False when it had landed already."""
    if rec is None or ctx.cache.get("loading") is not rec:
        return False
    rec["waiting"], rec["until"] = False, ctx.clock() + LOAD_GRACE_S
    return True


def check_loading(ctx):
    """Refuse a browser load while an earlier one is in flight: it would land on the track this one selects."""
    rec = ctx.cache.get("loading")
    if rec is not None and not _load_over(ctx, rec):
        raise OpError("BUSY", BUSY_MSG % (rec["name"], max(1, int(rec["until"] - ctx.clock() + 0.999))))


def _load_over(ctx, rec):
    """True, and the record ended, once load `rec` can't land any more: another set is open, or its time is up (its
    scratch track goes too, unless the producer has used it)."""
    if not _same(rec["song"], ctx.song):
        end_load(ctx, rec)
        return True
    if ctx.clock() > rec["until"]:
        _finish_load(ctx, rec)
        return True
    return False


def _finish_load(ctx, rec):
    end_load(ctx, rec)
    t = rec["scratch"]
    if t is not None and _ours(rec, t):
        _try(lambda: drop_scratch(ctx, t))


def _ours(rec, t):
    """True while scratch track `t` holds only what load `rec` puts there (nothing yet, or the item): Assist's."""
    devs = _try(lambda: list(t.devices), [])
    return not _has_clips(t) and len(landed(devs, rec["name"], True)) == len(devs)


def tidy_load(ctx):
    """Each tick (core), for a load that timed out: once its item has landed, the load is over. Live arming the track
    it landed on (and so, with Exclusive Arm, disarming the producer's), before it lands or just after, is put back,
    and the scratch track goes. A scratch track that is gone, or holds anything else (a clip, another device), is the
    producer's: it is left, and no longer parked, while loads still wait for the item."""
    rec = ctx.cache.get("loading")
    if rec is None or rec["waiting"] or _load_over(ctx, rec):
        return
    now = ctx.clock()
    if rec["landed"] is not None:
        lom.restore_arms(ctx, rec["arms"])
        if now - rec["landed"] >= LAND_SETTLE_S:
            _finish_load(ctx, rec)
        return
    if now < rec["scan_at"]:
        return
    rec["scan_at"] = now + LOAD_SCAN_S
    t = rec["scratch"]
    if t is not None and (not any(_same(x, t) for x in _try(lambda: list(ctx.song.tracks), [])) or not _ours(rec, t)):
        rec["scratch"] = rec["track"] = None
    if _landed_on(ctx, rec) is not None:
        rec["landed"] = now
        lom.restore_arms(ctx, rec["arms"])
        return
    t = rec["track"]
    if t is None or not _try(lambda: bool(t.arm), False) or rec["arms"].get(ctx.reg.ref(t)):
        rec["arms"] = lom.arm_states(ctx)  # as they are before it lands, unless Live has begun by arming its track


def _landed_on(ctx, rec):
    """Where load `rec`'s item is, once it has landed: a new clip in its slot; the item on its own track (came); or a
    new device named like it on any other track (the selection moved before it landed)."""
    slot = rec["slot"]
    if slot is not None:
        c = _try(lambda: slot.clip) if _try(lambda: slot.has_clip, False) else None
        return slot if c is not None and _key(c) != rec["clip"] else None
    want = _stem(rec["name"])
    for t in _tracks(ctx.song):
        if _same(t, rec["track"]):
            if came(rec, t):
                return t
        elif any(_named(lom._safe_name(d), want) for d in _new(rec, t)):
            return t
    return None


def _new(rec, t):
    """The devices on track `t` that weren't in the set when load `rec` began, nor added by Assist since."""
    return [d for d in _try(lambda: list(t.devices), []) if _key(d) not in rec["devices"]]


def came(rec, t):
    """What load `rec`'s item has put on track `t`, its own (the scratch track, or the track it loads onto): the new
    devices that are the item (landed); on the scratch track, nothing else is expected, so its name may be anywhere
    in theirs. A plug-in loaded straight onto its track may be named otherwise than its browser item ('FabFilter Pro-Q
    3' for 'Pro-Q 3', a maker's own name): when no device there is named like it, a new plug-in device is it."""
    new, scratch = _new(rec, t), _same(t, rec["scratch"])
    got = landed(new, rec["name"], scratch)
    if not got and rec.get("plugin") and not scratch:
        got = [d for d in new if _try(lambda d=d: str(d.class_name), "") in PLUGIN_CLASSES]
    return got


def parked(ctx):
    """Keys of the scratch track a load in flight is tried on: Assist's, not the user's, so no action records it
    (ops_undo) nor the mirror, and deleting it deletes it."""
    rec = ctx.cache.get("loading")
    t = rec["scratch"] if rec is not None else None
    return set([_key(t)]) if t is not None else set()


def _stem(name):
    x = str(name or "").strip().lower()
    for e in PRESET_EXTS + AUDIO_EXTS:
        if x.endswith(e):
            x = x[:-len(e)]
    return x.strip()


def _named(device, want, anywhere=False):
    """True when a device named `device` is what loading browser item `want` (a _stem) gives: its name starts with
    the item's whole words ('Kontakt 7 (16 out)' for 'Kontakt 7'), never only part of them ('Q' isn't 'Pro-Q 3', nor
    'Serum' 'Serum 2'). `anywhere`: the words may come later in its name too ('FabFilter Pro-Q 3')."""
    got = _stem(device)
    i = got.find(want) if want else -1
    while i >= 0 and (anywhere or i == 0):
        j = i + len(want)
        if (i == 0 or not got[i - 1].isalnum()) and (j == len(got) or not got[j].isalnum()):
            return True
        i = got.find(want, i + 1)
    return False


def landed(devices, name, anywhere=False):
    """Those of `devices`, new on the track browser item `name` is loaded onto, that the load gave. A device preset
    (.adv, .vstpreset ...) loads as the device it holds, named anything ('Lush Hall.vstpreset' as 'ValhallaRoom'), and
    a sample as a Simpler, so every new device counts (no other load runs meanwhile: check_loading); a plug-in or
    device counts by its name (_named)."""
    if str(name or "").strip().lower().endswith(PRESET_EXTS + AUDIO_EXTS):
        return list(devices)
    want = _stem(name)
    return [d for d in devices if _named(lom._safe_name(d), want, anywhere)]


def _has_clips(t):
    return bool(_try(lambda: len(t.arrangement_clips), 0)) or any(
        _try(lambda s=s: bool(s.has_clip), False) for s in _try(lambda: list(t.clip_slots), []))


def place_probed(ctx, scratch, track, before, name):
    """The item `name` loaded onto `scratch` (its devices from index `before` on): an effect is moved to `track` where
    Live would have put it (a MIDI effect before the instrument, an audio effect after the selected device, or last);
    an instrument is refused. The scratch track is deleted either way, unless something else landed on it too: then
    it is left as it is (not Assist's alone), and nothing is moved."""
    song = ctx.song
    new = list(scratch.devices)[before:]
    if len(landed(new, name, True)) != len(new) or _has_clips(scratch):
        raise OpError("LIVE_ERROR", "Something besides %r landed on the track %r that Assist tries plug-ins on, so "
                                    "Assist left that track as it is and put nothing on %s."
                      % (name, SCRATCH_NAME, lom._safe_name(track)))
    try:
        if not new:
            raise OpError("LIVE_ERROR", "nothing loaded")
        if any(_try(lambda: int(d.type)) not in (AUDIO_EFFECT, MIDI_EFFECT) for d in new):
            n = lom._safe_name(instrument_of(track))
            raise OpError(CODE, REPLACE_MSG % (n, n))
        devs = list(track.devices)
        if all(_try(lambda: int(d.type)) == MIDI_EFFECT for d in new):
            at = next((i for i, d in enumerate(devs) if _try(lambda: int(d.type)) == INSTRUMENT), 0)
        else:
            sel = _try(lambda: track.view.selected_device)
            at = next((i + 1 for i, d in enumerate(devs) if _same(d, sel)), len(devs))
        for j, d in enumerate(new):
            song.move_device(d, track, at + j)
    finally:
        drop_scratch(ctx, scratch)


def _clip_made(ctx, act, clip):
    t = track_of(ctx, clip)
    return t is not None and _made_clip(act, clip, t)


def _env(clip, p):
    return _try(lambda: clip.automation_envelope(p))


def check_envelope(ctx, act, clip, p):
    """Refuse changing or clearing clip `clip`'s envelope for `p` when it had one before the action."""
    if _env(clip, p) is None or (_key(clip), _key(p)) in act["envs"] or _clip_made(ctx, act, clip):
        return
    raise OpError(CODE, ENVELOPE_MSG % lom._safe_name(p))


def _automatable(t):
    """Every parameter on track `t` a clip's envelope can be for: the mixer's, and every device's and chain's."""
    out = _mixer_params(_try(lambda: t.mixer_device))

    def look(devs):
        for d in devs:
            out.extend(_try(lambda: list(d.parameters), []))
            for ch in _try(lambda: list(d.chains), []):
                out.extend(_mixer_params(_try(lambda: ch.mixer_device)))
                look(_try(lambda: list(ch.devices), []))

    look(_try(lambda: list(t.devices), []))
    return out


def _mixer_params(md):
    if md is None:
        return []
    out = list(_try(lambda: list(md.sends), []))
    for n in MIXER_KNOBS:
        p = _try(lambda: getattr(md, n))
        if p is not None:
            out.append(p)
    return out


def check_clear_all(ctx, act, clip):
    """Refuse clearing a clip's envelopes when one of them was there before the action (or can't be told apart)."""
    if not _try(lambda: bool(clip.has_envelopes), True) or _clip_made(ctx, act, clip):
        return
    t = track_of(ctx, clip)
    found = [p for p in (_automatable(t) if t is not None else []) if _env(clip, p) is not None]
    old = [p for p in found if (_key(clip), _key(p)) not in act["envs"]]
    if old or not found:
        raise OpError(CODE, ENVELOPE_MSG % (lom._safe_name(old[0]) if old else "a parameter"))


def new_envelope(ctx, act, clip, p, create):
    """Make clip `clip`'s envelope for `p` with `create`, recorded so its undo can clear it (a clip the action made
    goes whole)."""
    if _clip_made(ctx, act, clip):
        return create(p)
    t = track_of(ctx, clip)
    path = _param_path(t, p) if t is not None else None
    if path is None:
        raise OpError("NOT_RECORDED", "Assist couldn't record which parameter %r this automates, so it didn't add "
                                      "it." % lom._safe_name(p))
    env = create(p)
    if env is not None:
        act["envs"].add((_key(clip), _key(p)))
        act["extra"].append({"what": "envelope", "obj": clip, "param": p, "path": path, "name": lom._safe_name(p)})
    return env


def refuse(what):
    raise OpError(CODE, IRREVERSIBLE_MSG % what)


def check_exec(ctx):
    """dev.exec runs any code in Live: off while an action is open, and for the app's tool server at any time."""
    st = ctx.cache.get("undo")
    who = getattr(ctx, "current_client", None)
    if (st is not None and st["open"] is not None) or _try(who if who is not None else (lambda: None)) == (
            APP_SERVER_CLIENT):
        raise OpError(CODE, EXEC_MSG)


def _irreversible(obj, method):
    """What `method` on `obj` would do that can't be undone, in words; None when it can be."""
    if method == "undo" and type(obj).__name__ != "Song":
        return "Undoing in the Looper"
    if type(obj).__name__ == "Clip" and method in ("crop", "duplicate_loop"):
        if method == "crop" and _try(lambda: bool(obj.is_audio_clip), True):
            return "Cropping an audio clip"
        if _try(lambda: bool(obj.has_envelopes), True):  # its envelopes are cut or copied with it
            return "Cropping a clip with automation" if method == "crop" else "Doubling a clip with automation"
        return None  # a MIDI clip's notes and markers are read
    return IRREVERSIBLE.get(method)


def check_call(ctx, obj, method):
    """lom.call while an action records: what can't be undone, and any method not listed, is refused."""
    what = _irreversible(obj, method)
    if what is not None:
        refuse(what)
    only = ONLY_ON.get(method)
    if (method not in RECORDABLE and method not in IRREVERSIBLE) or (only and type(obj).__name__ != only):
        raise OpError(CODE, UNLISTED_MSG % method)


def call(ctx, act, obj, method, fn, args, kwargs):
    """Make lom.call's call while an action records: a device deleted is kept, a destination checked first, set data
    recorded exactly, what no unit reads counted as untracked."""
    if method in PARTLY:
        unrecorded(ctx, act)
    if method == "delete_device" and args:
        dev = lom._index(list(obj.devices), int(args[0]), "device")
        if keep_device(ctx, act, dev):
            return None
    elif method == "delete_scene" and args:
        i = int(args[0])
        for t in list(ctx.song.tracks):
            slot = _try(lambda: list(t.clip_slots)[i])
            if slot is not None and _try(lambda: slot.has_clip, False):
                check_clip(ctx, slot.clip, act)
    elif method == "copy_pad" and len(args) > 1:
        dest = [p for p in _try(lambda: list(obj.drum_pads), []) if _try(lambda: int(p.note)) == int(args[1])]
        if dest and len(_try(lambda: list(dest[0].chains), [])):
            refuse("Copying onto a drum pad that has a sound")
    elif method == "export_to_clip_slot" and args and _try(lambda: args[0].has_clip, False):
        check_clip(ctx, args[0].clip, act)
    elif method == "insert_device" and args:
        check_replace(ctx, obj, args[0])
    elif method == "set_data" and args:
        attr = "data:" + str(args[0])
        if placed(ctx, obj, attr) is None:
            unrecorded(ctx, act)
        else:
            _note(act, obj, attr, read(obj, attr))
    return fn(*args, **kwargs)
