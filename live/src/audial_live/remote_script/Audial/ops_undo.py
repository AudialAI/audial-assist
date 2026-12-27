"""Undo capture: what each of Assist's tool calls changes in Live, before and after.

The app's tool server ("audial-live/app") opens an action with undo.begin before a tool runs and closes it with
undo.end after. While one is open, each object that server's writes resolve comes through lom.touch to on_touch: the
first time something is touched, the unit it belongs to is read (its before). undo.end reads every unit again and
returns what differs as change entries, which the app keeps in the action's history record.

  Touched                                     Unit read
  the song, a scene or a locator              the song: SONG_PROPS (less playback state), scenes, locators
  a track, its mixer, a clip or a clip slot   the track: settings, raw mixer values, routing, every clip in full
                                              (CLIP_PROPS, every note field notes.get returns, warp markers,
                                              has_envelopes) and its device tree
  a device, a parameter or a chain            the owning track's device tree
A device tree is read once per track, with raw parameter values to MAX_DEPTH, by whichever of the two units comes
first: what happens to a track's devices after either was read is compared against that one read.

A clip is read with its track: Live's arrangement edits (an import, a paste, a move) overwrite or trim clips nobody
named. A write that can reach anything (lom.touch_all: a song-level call, a nested property path) reads the whole set.
Tracks made while an action is open are its own, as in the set mirror: each comes back whole, as created. undo.begin
notes which tracks and scenes there are: one of those that is gone at the end without having been read comes back as
deleted with {"unknown": true, "name"} as its before (so an undo can say plainly it can't bring it back). Values that
automation is playing, or that something else drives (a macro, a modulator), aren't compared. A write from the tool
server that resolves nothing in Live (it acts on the selection, or on the transport) may change what nobody read,
and some change what no unit reads (ops_keep.unrecorded): undo.end counts those as "untracked".

Change entry: {"unit": "song"|"track"|"clip"|"devices", "at": Address (None for the song), "kind":
"set"|"created"|"deleted"|"moved"|"kept", "path", "before", "after"}. `path` is the Live property path from the
object `at` names ("mute", "mixer_device.volume.value", "notes", "parameters[3].value", "scenes[2].name"; "" for the
whole object). A device or chain that moved (another place in its list, another rack or track) is "moved", with
{"track", "device"} before and after: its undo moves it back. "kept": ops_keep.
Device entries add "names" (the device and chain names along at.device) and, for a knob, "param". A few paths are
values Live only reports (a clip's start_time and end_time, has_envelopes; a locator's time): they say what changed,
and go back through the edits that change them. Routing values are the routings' display names.
Address: {"track": {"index", "name", "kind"}, "slot"?: int, "arr"?: {"start", "name"}, "device"?: [device, chain,
device, ...]}: where the thing is after the action (before it, for what the action deleted).
"""
from . import lom, ops_keep, ops_mirror, ops_notes, ops_set
from .dispatch import OpError
from .ops_turns import _EXEMPT, APP_SERVER_CLIENT

# What is kept instead of deleted, and what is refused, while an action records: ops_keep.
RECORDABLE = ops_keep.RECORDABLE
IRREVERSIBLE = ops_keep.IRREVERSIBLE
keep_track = ops_keep.keep_track
keep_device = ops_keep.keep_device
is_kept = ops_keep.is_kept

MAX_DEPTH = 4  # rack levels read, as in track.info and the turn fingerprint
# Playback state, and what playing or launching sets: nobody edits these, so they are neither read nor set back.
SONG_SKIP = ("is_playing", "current_song_time", "song_length", "last_event_time", "can_undo", "can_redo",
             "is_counting_in", "nudge_down", "nudge_up", "back_to_arranger", "re_enable_automation_enabled")
CLIP_SKIP = ("is_playing", "is_recording", "is_triggered", "playing_position")
CLIP_FIELDS = tuple(n for n in ops_set.CLIP_PROPS if n not in CLIP_SKIP)
# Read, but follow from other fields (the loop, the markers, the gain): their changes come as those fields'.
CLIP_DERIVED = ("length", "position", "gain_display_string")
SESSION_DERIVED = CLIP_DERIVED + ("start_time", "end_time")  # an arrangement clip's own extent; a slot's follows
SCENE_PROPS = ("name", "color", "tempo", "tempo_enabled", "time_signature_numerator", "time_signature_denominator",
               "time_signature_enabled")
CUE_PROPS = ("name", "time")
ROUTING = ("input_routing_type", "input_routing_channel", "output_routing_type", "output_routing_channel")
APPLYING = "undo.applying"  # in ctx.cache while an undo.apply waits for Live across ticks (ops_undo_apply)
_DEVICE_SIDE = ("Chain", "DrumChain", "DrumPad")
SLOW_S = 0.25  # an action whose reads or comparing take longer than this is logged (they aren't capped)
_try = ops_mirror._try
_key = lom.Registry._key  # the same Live object gives the same key, without handing out a ref


# ---- reading ------------------------------------------------------------------------------------------------------

def _same(a, b):
    if a is None or b is None:
        return False
    try:
        return bool(a == b)
    except Exception:  # a deleted object can refuse to compare
        return False


def _among(x, items):
    return any(_same(x, y) for y in items)


def _all_tracks(song):
    master = _try(lambda: song.master_track)
    return list(_try(lambda: song.tracks, [])) + list(_try(lambda: song.return_tracks, [])) + (
        [master] if master is not None else [])


def _plain(obj, attr):
    return _try(lambda: lom.encode(getattr(obj, attr), None))


def _props(obj, names):
    out = {}
    for n in names:
        v = _plain(obj, n)
        if v is not None:
            out[n] = v
    return out


def _pval(p):
    """A parameter's raw value; None while automation plays it or something else drives it (nobody edits those)."""
    if p is None or ops_mirror._auto(p) == 1 or not _try(lambda: bool(p.is_enabled), True):
        return None
    return _try(lambda: lom.encode(float(p.value), None))


def _track_kind(song, t):
    if _same(t, _try(lambda: song.master_track)):
        return "master"
    if _among(t, _try(lambda: song.return_tracks, [])):
        return "return"
    return ops_set._kind(t)


def _addr(ctx, t):
    """{"track": {"index", "name", "kind"}} for a track that is in the set now, else None."""
    song = ctx.song
    for kind, items in (("track", _try(lambda: song.tracks, [])), ("return", _try(lambda: song.return_tracks, []))):
        for i, x in enumerate(items):
            if _same(x, t):
                return {"track": {"index": i, "name": lom._safe_name(t),
                                  "kind": ops_set._kind(t) if kind == "track" else "return"}}
    if _same(t, _try(lambda: song.master_track)):
        return {"track": {"index": 0, "name": lom._safe_name(t), "kind": "master"}}
    return None


def _mixer(md, kind):
    """(path, parameter) for a mixer's knobs. The master's tempo knob is the song's tempo, read with the song."""
    out = [("mixer_device.volume.value", _try(lambda: md.volume)),
           ("mixer_device.panning.value", _try(lambda: md.panning))]
    out += [("mixer_device.sends[%d].value" % i, s) for i, s in enumerate(_try(lambda: list(md.sends), []))]
    extra = ("crossfader", "cue_volume") if kind == "master" else ("track_activator", "left_split_stereo",
                                                                   "right_split_stereo")
    out += [("mixer_device.%s.value" % n, _try(lambda: getattr(md, n))) for n in extra]
    return [(k, p) for k, p in out if p is not None]


def clip_state(ctx, c):
    """The full clip: CLIP_PROPS (less playback state), its notes as notes.get gives them, or its warp markers."""
    d = lom.props(c, CLIP_FIELDS, ctx.reg)
    if d.get("is_midi_clip"):
        notes = _try(lambda: list(c.get_notes_extended(0, 128, -ops_notes.BIG, 2 * ops_notes.BIG)))
        if notes is not None:
            rows = [ops_notes._note_out(n, False) for n in notes]
            rows.sort(key=lambda n: (n["start"], n["pitch"], n["id"]))
            d["notes"] = rows
    elif d.get("is_audio_clip"):
        rows = _try(lambda: ops_set._warp_rows(c))
        if rows is not None:
            d["warp_markers"] = rows
    return d


def _devices(ctx, devs, path, names, depth, parent, flat):
    """Nodes for `devs` and, to MAX_DEPTH rack levels, their chains; flat[key] = where each one is."""
    out = []
    for i, d in enumerate(devs):
        p, nm = path + (i,), names + [lom._safe_name(d)]
        node = {"name": nm[-1], "class_name": _plain(d, "class_name")}
        node["parameters"] = [{"name": lom._safe_name(x), "value": _pval(x)} for x in _try(lambda: list(d.parameters), [])]
        k = _key(d)
        flat[k] = {"path": p, "names": nm, "node": node, "obj": d, "parent": parent}
        chains = []
        if depth < MAX_DEPTH and _try(lambda: d.can_have_chains, False):
            for j, ch in enumerate(_try(lambda: list(d.chains), [])):
                chains.append(_chain(ctx, ch, p + (j,), nm, depth, k, flat))
        node["chains"] = chains
        out.append(node)
    return out


def _chain(ctx, ch, path, names, depth, parent, flat):
    nm = names + [lom._safe_name(ch)]
    node = {"name": nm[-1]}
    for n in ("mute", "solo"):
        v = _plain(ch, n)
        if v is not None:
            node[n] = bool(v)
    md = _try(lambda: ch.mixer_device)
    for n in ("volume", "panning"):
        p = _try(lambda: getattr(md, n))
        if p is not None:
            node["mixer_device.%s.value" % n] = _pval(p)
    k = _key(ch)
    flat[k] = {"path": path, "names": nm, "node": node, "obj": ch, "parent": parent}
    node["devices"] = _devices(ctx, _try(lambda: list(ch.devices), []), path, nm, depth + 1, k, flat)
    return node


def device_tree(ctx, t):
    """(nodes, flat) for a track's devices, with raw parameter values."""
    flat = {}
    return _devices(ctx, _try(lambda: list(t.devices), []), (), [], 0, None, flat), flat


def track_state(ctx, t, kind=None):
    """A track's settings, raw mixer values and routing ("fields"), every clip in full ("clips": [(key, slot or
    None, clip)]) and its device tree with raw parameter values ("tree": nodes, "devs": flat)."""
    kind = kind or _track_kind(ctx.song, t)
    f = _props(t, ("name", "color", "mute", "solo"))
    if _try(lambda: t.can_be_armed, False):
        f.update(_props(t, ("arm", "current_monitoring_state")))
    if _try(lambda: t.is_foldable, False):
        f.update(_props(t, ("fold_state",)))
    md = _try(lambda: t.mixer_device)
    if md is not None:
        for path, p in _mixer(md, kind):
            f[path] = _pval(p)
        if kind != "master":
            for n in ("crossfade_assign", "panning_mode"):
                v = _plain(md, n)
                if v is not None:
                    f["mixer_device." + n] = v
    for n in ROUTING:
        v = _try(lambda: lom.encode(getattr(t, n).display_name, None))
        if v is not None:
            f[n] = v
    clips = []
    for i, s in enumerate(_try(lambda: list(t.clip_slots), [])):
        if _try(lambda: s.has_clip, False):
            clips.append((_key(s.clip), i, clip_state(ctx, s.clip)))
    for c in _try(lambda: list(t.arrangement_clips), []):
        clips.append((_key(c), None, clip_state(ctx, c)))
    tree, devs = device_tree(ctx, t)
    return {"fields": f, "clips": clips, "devs": devs, "tree": tree}


def song_state(ctx):
    song = ctx.song
    props = _props(song, [n for n in ops_set.SONG_PROPS if n not in SONG_SKIP])
    tempo = _try(lambda: song.master_track.mixer_device.song_tempo)
    if "tempo" in props and tempo is not None and ops_mirror._auto(tempo) == 1:
        props["tempo"] = None  # automation plays it
    return {"props": props,
            "scenes": [(_key(s), _props(s, SCENE_PROPS)) for s in _try(lambda: list(song.scenes), [])],
            "cues": [(_key(c), _props(c, CUE_PROPS)) for c in _try(lambda: list(song.cue_points), [])]}


# ---- what a touched object belongs to -------------------------------------------------------------------------------

def _on_track(ctx, t, below):
    """A track, or what sits on it (`below`, nearest the object first)."""
    names = [type(x).__name__ for x in below]
    devices = any(n in _DEVICE_SIDE or (n.endswith("Device") and n != "MixerDevice") for n in names)
    specs = [("devices", t) if devices else ("track", t)]
    if _same(t, _try(lambda: ctx.song.master_track)):
        specs.append(("song",))  # its tempo knob is the song's tempo
    return specs


def _mixer_all(md):
    out = list(_try(lambda: list(md.sends), []))
    for n in ("volume", "panning", "track_activator", "crossfader", "cue_volume", "song_tempo", "left_split_stereo",
              "right_split_stereo"):
        p = _try(lambda: getattr(md, n))
        if p is not None:
            out.append(p)
    return out


def _in_tree(x, devs):
    for d in devs:
        if _same(x, d) or _among(x, _try(lambda: list(d.parameters), [])) or _among(x, _try(lambda: list(d.drum_pads), [])):
            return True
        for ch in _try(lambda: list(d.chains), []):
            md = _try(lambda: ch.mixer_device)
            if _same(x, ch) or _same(x, md) or (md is not None and _among(x, _mixer_all(md))):
                return True
            if _in_tree(x, _try(lambda: list(ch.devices), [])):
                return True
    return False


def _search(ctx, x):
    """Where `x` is, for an object whose canonical_parent doesn't lead to its track; None when it isn't found."""
    song = ctx.song
    if _same(x, _try(lambda: song.view)) or _among(x, _try(lambda: song.scenes, [])) or _among(
            x, _try(lambda: song.cue_points, [])):
        return [("song",)]
    for t in _all_tracks(song):
        md = _try(lambda: t.mixer_device)
        if _same(x, _try(lambda: t.view)) or _same(x, md) or (md is not None and _among(x, _mixer_all(md))):
            return _on_track(ctx, t, [])
        if _in_tree(x, _try(lambda: list(t.devices), [])):
            return [("devices", t)]
    return None


def _place(ctx, obj):
    """The units `obj` belongs to: [("song",)], [("track", t)], [("devices", t)]; [] for what isn't the set (the
    application, its views, the browser); None when it can't be placed (it could be anything)."""
    song = ctx.song
    below, x = [], obj
    for _ in range(12):
        if x is None:
            break
        if _same(x, song):
            return [("song",)]
        if type(x).__name__ == "Track":
            return _on_track(ctx, x, below)
        below.append(x)
        x = _try(lambda: x.canonical_parent)
    app = _try(lambda: ctx.app)
    outside = [app, _try(lambda: app.view), _try(lambda: app.browser)] if app is not None else []
    if any(type(y).__name__ == "BrowserItem" or _among(y, outside) for y in below):
        return []
    return _search(ctx, obj)


# ---- the open action ------------------------------------------------------------------------------------------------

def _st(ctx):
    st = ctx.cache.get("undo")
    if st is None:
        st = ctx.cache["undo"] = {"open": None}
    return st


def _recording(ctx):
    """The open action, when the op running now is a write from the app's tool server; else None."""
    return ops_keep.recording(ctx)


def _everything(ctx):
    return [("song",)] + [("track", t) for t in _all_tracks(ctx.song)]  # a track unit reads its devices too


def _unit(ctx, act, spec):
    """Read the unit `spec` names the first time anything in it is touched."""
    key = spec if spec[0] == "song" else (spec[0], _key(spec[1]))
    if key in act["units"]:
        return
    if spec[0] == "song":
        act["units"][key] = {"type": "song", "before": song_state(ctx)}
        return
    t, k = spec[1], key[1]
    u = {"type": spec[0], "track": t}
    if k not in act["tracks0"]:
        u["created"] = True  # made in this action: it comes back whole at the end
    elif spec[0] == "track":
        u["kind"] = _track_kind(ctx.song, t)
        u["at"] = _addr(ctx, t)
        u["before"] = s = track_state(ctx, t, u["kind"])
        act["trees"].setdefault(k, (s["tree"], s["devs"]))  # unless its devices were read before it
    elif k not in act["trees"]:
        act["trees"][k] = device_tree(ctx, t)
    act["units"][key] = u


def _capture(ctx, act, specs):
    t0 = ctx.clock()
    try:
        for spec in specs:
            _unit(ctx, act, spec)
    except OpError:
        raise
    except Exception as e:  # fail closed: a change that can't be recorded isn't made
        raise OpError("NOT_RECORDED", "Assist couldn't read what this would change in Live, so it didn't change it "
                                      "(%r)." % (e,))
    finally:
        act["read_s"] += ctx.clock() - t0


def on_touch(ctx, obj):
    """lom.touch: a write from the app's tool server resolved `obj`. Nothing to do when no action is open."""
    act = _recording(ctx)
    if act is None:
        return
    act["op_touched"] = True
    if not lom.is_live_object(obj):
        return
    k = _key(obj)
    if k in act["seen"] or act["all"]:
        return
    specs = _place(ctx, obj)
    if specs is None:
        on_touch_all(ctx)
        return
    _capture(ctx, act, specs)
    act["seen"].add(k)


def on_touch_all(ctx):
    """lom.touch_all: the write can reach any track, so the whole set is read."""
    act = _recording(ctx)
    if act is None:
        return
    act["op_touched"] = True
    if act["all"]:
        return
    _capture(ctx, act, _everything(ctx))
    act["all"] = True


def _counted(ctx, client, op):
    """The open action, when `op` is a write from the app's tool server that can change the set; else None. Its
    bookkeeping (undo., turn., set.ident, ...: what never opens a Live undo turn either) doesn't count."""
    st = ctx.cache.get("undo")
    if st is None or st["open"] is None or client != APP_SERVER_CLIENT or op in ops_mirror.NO_CHANGE_OPS or (
            op or "").startswith(_EXEMPT):
        return None
    return st["open"]


def begin_write(ctx, client, op):
    """Before each write op (core): note whether it resolves anything in Live."""
    act = _counted(ctx, client, op)
    if act is not None:
        act["op_touched"] = False
        act["op_partial"] = False


def end_write(ctx, client, op, ok):
    """After each write op (core): one that went through without resolving anything in Live acted on what nobody
    named (the selection, the transport, a take it recorded), so its changes may be missing from the record."""
    act = _counted(ctx, client, op)
    # ... or it changed something no unit reads (ops_keep.unrecorded: a drum pad's setting, a rack's variations)
    if act is not None and ok and (not act["op_touched"] or act.get("op_partial")):
        act["untracked"] += 1
        act["untracked_ops"].append(op)
    if act is not None:
        act["op_touched"] = True
        act["op_partial"] = False


# ---- comparing ------------------------------------------------------------------------------------------------------

def _entry(unit, at, kind, path, before, after, **extra):
    d = {"unit": unit, "at": at, "kind": kind, "path": path, "before": before, "after": after}
    d.update(extra)
    return d


def _fields(before, after, skip=()):
    """(key, before, after) for each value that differs; None on either side isn't compared."""
    return [(k, before[k], v) for k, v in after.items()
            if k not in skip and v is not None and before.get(k) is not None and before[k] != v]


def _where(slot, clip):
    if slot is not None:
        return {"slot": slot}
    return {"arr": {"start": clip.get("start_time"), "name": clip.get("name")}}


def _clip_changes(at, before, after):
    was = dict((k, s) for k, _i, s in before)
    now = set(k for k, _i, _s in after)
    out = []
    for k, i, s in after:
        where = dict(at, **_where(i, s))
        if k not in was:
            out.append(_entry("clip", where, "created", "", None, s))
            continue
        skip = SESSION_DERIVED if i is not None else CLIP_DERIVED
        out += [_entry("clip", where, "set", p, b, a) for p, b, a in _fields(was[k], s, skip)]
    out += [_entry("clip", dict(at, **_where(i, s)), "deleted", "", s, None) for k, i, s in before if k not in now]
    return out


def _node_changes(where, b, a):
    out = [_entry("devices", where, "set", p, bv, av, names=a["names"])
           for p, bv, av in _fields(b["node"], a["node"], ("class_name", "parameters", "chains", "devices"))]
    for i, (x, y) in enumerate(zip(b["node"].get("parameters") or [], a["node"].get("parameters") or [])):
        if x["name"] == y["name"] and None not in (x["value"], y["value"]) and x["value"] != y["value"]:
            out.append(_entry("devices", where, "set", "parameters[%d].value" % i, x["value"], y["value"],
                              names=a["names"], param=y["name"]))
    return out


def _ordered(seq):
    """Indexes of a longest increasing run (not necessarily contiguous) in `seq`: what kept its order."""
    best, prev = [1] * len(seq), [-1] * len(seq)
    for i in range(len(seq)):
        for j in range(i):
            if seq[j] < seq[i] and best[j] + 1 > best[i]:
                best[i], prev[i] = best[j] + 1, j
    i = max(range(len(seq)), key=lambda n: best[n]) if seq else -1
    out = set()
    while i >= 0:
        out.add(i)
        i = prev[i]
    return out


def _moved(before, after):
    """Keys of the devices and chains in both that moved: to another rack or chain, or out of order among those that
    stayed in theirs (the fewest that explain the new order; what was added or removed beside them doesn't count)."""
    both = [k for k in after if k in before]
    out = set(k for k in both if before[k]["parent"] != after[k]["parent"])
    by_parent = {}
    for k in both:
        if k not in out:
            by_parent.setdefault(after[k]["parent"], []).append(k)
    for ks in by_parent.values():
        ks.sort(key=lambda k: after[k]["path"])
        kept = _ordered([before[k]["path"] for k in ks])
        out.update(k for i, k in enumerate(ks) if i not in kept)
    return out


def _move(was_at, now_at, names):
    return _entry("devices", now_at, "moved", "", {"track": was_at["track"], "device": was_at["device"]},
                  {"track": now_at["track"], "device": now_at["device"]}, names=names)


def _tree_changes(at, before, after, made=None, gone=None):
    """Devices and chains made, removed, moved or changed. What is inside a made or removed rack comes with it.
    `made` and `gone` collect the made and removed entries by key, so a device moved to another track is paired up
    (changes)."""
    out = []
    moved = _moved(before, after)
    for k, x in after.items():
        where = dict(at, device=list(x["path"]))
        if k in before:
            if k in moved:
                out.append(_move(dict(at, device=list(before[k]["path"])), where, x["names"]))
            out += _node_changes(where, before[k], x)
        elif not (x["parent"] in after and x["parent"] not in before):
            out.append(_entry("devices", where, "created", "", None, x["node"], names=x["names"]))
            if made is not None:
                made[k] = out[-1]
    for k, x in before.items():
        if k not in after and not (x["parent"] in before and x["parent"] not in after):
            out.append(_entry("devices", dict(at, device=list(x["path"])), "deleted", "", x["node"], None,
                              names=x["names"]))
            if gone is not None:
                gone[k] = out[-1]
    return out


def _track_payload(state, tree):
    d = dict(state["fields"])
    d["clips"] = [dict(_where(i, s), clip=s) for _k, i, s in state["clips"]]
    d["devices"] = tree
    return d


def _created_track(ctx, t):
    s = track_state(ctx, t)
    return _entry("track", _addr(ctx, t), "created", "", None, _track_payload(s, s["tree"]))


def _list_changes(name, before, after):
    """Scenes or locators, by identity: made, removed, or their settings changed."""
    was = dict((k, (i, p)) for i, (k, p) in enumerate(before))
    now = set(k for k, _p in after)
    out = []
    for i, (k, p) in enumerate(after):
        if k not in was:
            out.append(_entry("song", None, "created", "%s[%d]" % (name, i), None, p))
            continue
        for f, b, a in _fields(was[k][1], p):
            e = _entry("song", None, "set", "%s[%d].%s" % (name, i, f), b, a)
            e["item"] = dict(p)  # which one: a scene by its name, a locator by its time (ops_undo_apply)
            out.append(e)
    out += [_entry("song", None, "deleted", "%s[%d]" % (name, i), p, None)
            for i, (k, p) in enumerate(before) if k not in now]
    return out


def _song_changes(before, after):
    return ([_entry("song", None, "set", k, b, a) for k, b, a in _fields(before["props"], after["props"])]
            + _list_changes("scenes", before["scenes"], after["scenes"])
            + _list_changes("cue_points", before["cues"], after["cues"]))


def _unknown(name):
    return {"unknown": True, "name": name}


def changes(ctx, act):
    """Every unit `act` read, read again and compared, in the order they were first touched; then the tracks made
    while it was open that nothing touched, and the tracks and scenes it began with that are gone unread."""
    song = ctx.song
    tracks = _all_tracks(song)
    alive = set(_key(t) for t in tracks)
    units, trees = act["units"], act["trees"]
    out, made, compared = [], set(), set()
    devs_made, devs_gone = {}, {}  # by key: a device on one track's list and off another's moved
    skip = ops_keep.parked(ctx)  # Assist's scratch tracks, left for a load that timed out
    for key, u in units.items():
        if u["type"] == "song":
            out += _song_changes(u["before"], song_state(ctx))
            continue
        t, k = u["track"], key[1]
        if k in skip:
            continue
        if k not in alive or u.get("created"):
            if k in alive and u["type"] == "track":
                out.append(_created_track(ctx, t))
                made.add(k)
            elif k not in alive and u["type"] == "track" and not u.get("created"):
                out.append(_entry("track", u["at"], "deleted", "", _track_payload(u["before"], trees[k][0]), None))
            continue
        at = _addr(ctx, t)
        now = None
        if u["type"] == "track":
            now = track_state(ctx, t, u["kind"])
            out += [_entry("track", at, "set", p, b, a) for p, b, a in _fields(u["before"]["fields"], now["fields"])]
            out += _clip_changes(at, u["before"]["clips"], now["clips"])
        if k not in compared:
            compared.add(k)
            out += _tree_changes(at, trees[k][1], now["devs"] if now is not None else device_tree(ctx, t)[1],
                                 devs_made, devs_gone)
    for t in tracks:
        k = _key(t)
        if k not in act["tracks0"] and k not in made and k not in skip:
            out.append(_created_track(ctx, t))
    read = set(key[1] for key in units if key[0] == "track")
    for k, was in act["tracks0"].items():
        if k not in alive and k not in read:  # e.g. a group's member, deleted with it
            out.append(_entry("track", {"track": was}, "deleted", "", _unknown(was["name"]), None))
    song_unit = units.get(("song",))
    seen = set(k for k, _p in song_unit["before"]["scenes"]) if song_unit else set()
    scenes = set(_key(s) for s in _try(lambda: list(song.scenes), []))
    for i, (k, name) in enumerate(act["scenes0"]):
        if k not in scenes and k not in seen:
            out.append(_entry("song", None, "deleted", "scenes[%d]" % i, _unknown(name), None))
    for k in set(devs_made) & set(devs_gone):  # moved to another track (Song.move_device): it moves back
        e, g = devs_made[k], devs_gone[k]
        out[:] = [_move(g["at"], e["at"], e["names"]) if x is e else x for x in out if x is not g]
    return _extra_changes(ctx, act, out)


def _at(ctx, unit, base):
    """(address, names) of what an "extra" record names, where it is now; (None, None) when it is gone."""
    if unit == "song":
        return None, None
    t = ops_keep.track_of(ctx, base)
    at = _addr(ctx, t) if t is not None else None
    if at is None or unit == "track":
        return at, None
    if unit == "clip":
        if _try(lambda: base.is_arrangement_clip, False):
            return dict(at, arr={"start": _plain(base, "start_time"), "name": _plain(base, "name")}), None
        for i, s in enumerate(_try(lambda: list(t.clip_slots), [])):
            if _try(lambda: s.has_clip, False) and _same(s.clip, base):
                return dict(at, slot=i), None
        return None, None
    hit = ops_keep._walk_devices(_try(lambda: list(t.devices), []), (), [], base)
    return (dict(at, device=list(hit[0])), hit[1]) if hit is not None else (None, None)


def _absorb(out, e):
    """A kept entry stands for the unit's own entries for the values keeping changed: their before (the value as the
    action began) becomes its, and they go."""
    for p in list(e["before"]):
        same = [x for x in out if x["unit"] == e["unit"] and x["kind"] == "set" and x["path"] == p and x["at"] == e["at"]]
        if same:
            e["before"][p] = same[0]["before"]
            out[:] = [x for x in out if not any(x is y for y in same)]


def _covered(out, unit, at, path):
    """True when the units' entries already say what became of value `path` at `at`: the same value, or what holds it
    made whole in the action (a track, a clip, a rack, a scene or locator)."""
    for y in out:
        if y["kind"] == "created" and y["unit"] == "track" and at is not None and y["at"] == {"track": at["track"]}:
            return True
        if y["unit"] != unit:
            continue
        here = y["at"] == at
        inside = unit == "devices" and y["kind"] == "created" and at is not None and y["at"]["track"] == at["track"] \
            and at["device"][:len(y["at"]["device"])] == y["at"]["device"]
        if here and y["path"] == path:
            return True
        if (here or inside) and y["kind"] == "created" and (y["path"] == "" or path.startswith(y["path"] + ".")):
            return True
    return False


def _extra_changes(ctx, act, out):
    """After the units' entries: what ops_keep recorded as the action went (in that order): tracks and devices kept,
    envelopes made, and values set exactly that the units' compare doesn't cover."""
    for x in act["extra"]:
        w = x["what"]
        if w == "value":
            where = ops_keep.placed(ctx, x["target"], x["attr"])
            if where is None:
                continue  # gone since
            unit, base, path = where
            if path in {"song": SONG_SKIP, "clip": CLIP_SKIP}.get(unit, ()):
                continue  # playback state: nobody edits it, so it isn't set back
            at, names = _at(ctx, unit, base)
            if at is None and unit != "song":
                continue
            after = ops_keep.read(base, path)
            if after == x["before"] or _covered(out, unit, at, path):
                continue
            extra = {"names": names} if names is not None else {}
            out.append(_entry(unit, at, "set", path, x["before"], after, **extra))
        elif w == "envelope":
            at, _n = _at(ctx, "clip", x["obj"])
            if at is not None and _try(lambda: x["obj"].automation_envelope(x["param"])) is not None:
                out.append(_entry("clip", at, "created", "automation_envelope(%s)" % x["path"], None,
                                  {"param": x["name"]}))
        else:
            unit = "track" if w == "track" else "devices"
            at, names = _at(ctx, unit, x["obj"])
            if at is None:
                continue  # deleted after all (by the user): its unit says so
            after = dict((p, ops_keep.read(x["obj"], p)) for p in x["after"] if p != "kept")  # as they are now
            if "kept" in x["after"]:  # an undo that brings a kept one back leaves no mark (ops_undo_apply)
                after["kept"] = x["after"]["kept"]
            e = _entry(unit, at, "kept", "", dict(x["before"]), after)
            if names is not None:
                e["names"] = names
            _absorb(out, e)
            out.append(e)
    return out


# ---- ops ------------------------------------------------------------------------------------------------------------

def _tool_server_only(ctx):
    who = getattr(ctx, "current_client", None)
    if who is not None and who() != APP_SERVER_CLIENT:
        raise OpError("FORBIDDEN", "Only Assist's own Live tools record changes for undo.")


def op_begin(ctx, a):
    """Start recording action `action` (the history record's id). One at a time: while another is open, a begin is
    refused (BUSY), unless the connection that began that one has closed."""
    _tool_server_only(ctx)
    action = a.get("action")
    if not isinstance(action, str) or not action:
        raise OpError("BAD_ARGS", "undo.begin needs the action's id")
    st = _st(ctx)
    if ctx.cache.get(APPLYING):  # what this action did would land in the undo's own Live undo step
        raise OpError("BUSY", "Assist is still undoing a change in Live. Try again when it's done.")
    cid = _try(getattr(ctx, "current_cid", lambda: None))
    out = {"action": action}
    old = st["open"]
    if old is not None:
        if old["id"] == action:
            return dict(out, already=True)
        client_of = getattr(ctx, "client_of", None)
        if client_of is None or _try(lambda: client_of(old["cid"])) is not None:
            # another tool call while that one records: it must neither run unrecorded nor be recorded as that one
            raise OpError("BUSY", "Assist is still recording another change in Live (%s). Try again when it's done."
                          % old["id"])
        # the connection that began it has closed (its tool server quit, or reconnected): it never ends now
        ctx.log("Audial: undo: action %s was never ended; recording %s instead" % (old["id"], action))
        out["dropped"] = old["id"]
    st["open"] = new_action(ctx, action, cid)
    return out


def new_action(ctx, action, cid=None):
    """A record of what action `action` changes, from the set as it is now (op_begin; an undo records its own changes
    the same way: ops_undo_apply)."""
    t0 = ctx.clock()
    tracks0, scenes0 = _identities(ctx)
    # "extra": what ops_keep records as it goes (kept tracks and devices, envelopes made, values set exactly);
    # "envs": the (clip, parameter) envelopes this action made; "valued": the values already in "extra"
    return {"id": action, "cid": cid, "tracks0": tracks0, "scenes0": scenes0, "units": {}, "trees": {},
            "seen": set(), "all": False, "op_touched": True, "untracked": 0, "untracked_ops": [],
            "read_s": ctx.clock() - t0, "extra": [], "envs": set(), "valued": set()}


def _identities(ctx):
    """The set's tracks ({key: their address's "track"}) and scenes ([(key, name)]), as an action begins."""
    song = ctx.song
    tracks, skip = {}, ops_keep.parked(ctx)
    for kind, items in (("track", _try(lambda: list(song.tracks), [])),
                        ("return", _try(lambda: list(song.return_tracks), []))):
        for i, t in enumerate(items):
            if _key(t) in skip:
                continue  # Assist's scratch track, left for a load that timed out (ops_keep.parked)
            tracks[_key(t)] = {"index": i, "name": lom._safe_name(t),
                               "kind": ops_set._kind(t) if kind == "track" else "return"}
    master = _try(lambda: song.master_track)
    if master is not None:
        tracks[_key(master)] = {"index": 0, "name": lom._safe_name(master), "kind": "master"}
    scenes = [(_key(s), _plain(s, "name") or "") for s in _try(lambda: list(song.scenes), [])]
    return tracks, scenes


def op_end(ctx, a):
    """Stop recording and return what the action changed: {"changes": [...], "units": how many units were read,
    "untracked": how many of its writes resolved nothing in Live or changed what no unit reads (their changes may be
    missing from "changes")}."""
    _tool_server_only(ctx)
    st = _st(ctx)
    act = st["open"]
    if act is None or act["id"] != a.get("action"):
        raise OpError("NO_ACTION", "No change is being recorded as %r." % (a.get("action"),))
    st["open"] = None
    t0 = ctx.clock()
    try:
        out = changes(ctx, act)
    except Exception as e:
        raise OpError("NOT_RECORDED", "Assist couldn't read what this changed in Live (%r)." % (e,))
    took = ctx.clock() - t0
    if took > SLOW_S or act["read_s"] > SLOW_S:
        ctx.log("Audial: undo: action %s: reading %d units took %d ms, comparing them %d ms"
                % (act["id"], len(act["units"]), act["read_s"] * 1000, took * 1000))
    if act["untracked"]:
        ctx.log("Audial: undo: action %s: %d writes resolved nothing in Live (%s)"
                % (act["id"], act["untracked"], ", ".join(sorted(set(act["untracked_ops"])))))
    return {"changes": out, "units": len(act["units"]), "untracked": act["untracked"]}


def op_status(ctx, a):
    _tool_server_only(ctx)
    act = _st(ctx)["open"]
    return {"open": act["id"] if act else None, "units": len(act["units"]) if act else 0}


OPS = {
    "undo.begin": op_begin,
    "undo.end": op_end,
    "undo.status": op_status,
}
