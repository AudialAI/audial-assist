"""Generic access to Live's object model (LOM) for the Audial Remote Script.

Targets are either a path string rooted at song / app / browser / song_view / app_view (e.g.
"song.tracks[3].clip_slots[0].clip") or a dict:
  {"$obj": n}                      an object ref returned earlier
  {"track": 3 | "Bass" | "master" | "return:A"}
  {"scene": 0 | "Verse"}
  {"slot": {"track": t, "index": i}}
  {"clip": {"track": t, "slot": i} | {"track": t, "arrangement": i} | {"track": t, "at": beat} | {"track": t, "name": n}}
  {"device": {"track": t, "index": i} | {"track": t, "name": n} | {"device": d, "chain": c, "index": i} | {"device": d, "pad": note, ...}}
  {"param": {"device": d, "name": n} | {"device": d, "index": i} | {"track": t, "mixer": "volume"|"pan"|"send:A"|...}}
Any dict target may add "path": "sub.path[0]" to walk further. Names starting with "_" are refused.
"""
import difflib
import math
import random
import re
import time
from collections import OrderedDict

from .dispatch import OpError
from .ops_turns import turn_open

_SEG = re.compile(r"^([A-Za-z][A-Za-z0-9_]*)((?:\[-?\d+\])*)$")
_IDX = re.compile(r"\[(-?\d+)\]")
_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")
_PLAIN = (str, bool, int, float, type(None))
ROOTS = ("song", "app", "browser", "song_view", "app_view")


class Ctx(object):
    """What every op gets: the current song and application, the Live module, the object registry, caches."""

    def __init__(self, song_fn, app_fn, live=None, registry=None, log=None, clock=None, config=None):
        self._song_fn = song_fn
        self._app_fn = app_fn
        self.live = live
        self.reg = registry if registry is not None else Registry()
        self.log = log or (lambda msg: None)
        self.clock = clock or time.monotonic
        self.config = config if config is not None else {}
        self.cache = {}

    @property
    def song(self):
        return self._song_fn()

    @property
    def app(self):
        return self._app_fn()

    def roots(self):
        song, app = self.song, self.app
        return {"song": song, "app": app, "browser": app.browser, "song_view": song.view, "app_view": app.view}


# -- encoding ----------------------------------------------------------------------------------------------------------
def is_live_object(x):
    if isinstance(x, _PLAIN) or isinstance(x, (list, tuple, dict, bytes)):
        return False
    if hasattr(x, "_live_ptr"):
        return True
    mod = getattr(type(x), "__module__", "") or ""
    return mod == "Live" or mod.startswith("Live.")


def is_sequence(x):
    return (
        not isinstance(x, (str, bytes, dict))
        and hasattr(x, "__len__")
        and hasattr(x, "__getitem__")
        and not hasattr(x, "_live_ptr")
    )


class Registry(object):
    """Object refs handed to clients: {"$obj": n}. Stable for the same Live object; capped, oldest evicted first."""

    def __init__(self, cap=50000):
        self.cap = cap
        self._objs = OrderedDict()
        self._keys = {}
        self._nkey = {}
        # Track ids ("#n") are these numbers. Each registry (each time Live or this script starts) begins at a random
        # thousand, so an id kept from before a restart fails as unknown instead of naming some other track.
        self._next = random.randrange(10, 1000) * 1000 + 1

    @staticmethod
    def _key(obj):
        try:
            p = obj._live_ptr
        except Exception:
            p = None
        return ("p", type(obj).__name__, p) if p is not None else ("i", id(obj))

    def ref(self, obj):
        k = self._key(obj)
        n = self._keys.get(k)
        if n is None or n not in self._objs:
            n = self._next
            self._next += 1
            self._keys[k] = n
            self._nkey[n] = k
        self._objs[n] = obj
        self._objs.move_to_end(n)
        while len(self._objs) > self.cap:
            old, _o = self._objs.popitem(last=False)
            self._keys.pop(self._nkey.pop(old, None), None)
        return n

    def ref_dict(self, obj):
        d = {"$obj": self.ref(obj), "type": type(obj).__name__}
        for attr in ("name", "display_name"):
            try:
                nm = getattr(obj, attr)
            except Exception:
                continue
            if isinstance(nm, str):
                d["name"] = nm
                break
        return d

    def peek(self, n):
        """The object for ref n, or None (never raises)."""
        return self._objs.get(n)

    def forget(self, n):
        """Drop ref n (a deleted track): a Live object later made at the same address gets a new number."""
        self._objs.pop(n, None)
        self._keys.pop(self._nkey.pop(n, None), None)

    def get(self, n):
        try:
            n = int(n)
        except (TypeError, ValueError):
            raise OpError("BAD_REF", "object refs are numbers, got %r" % (n,))
        obj = self._objs.get(n)
        if obj is None:
            raise OpError("BAD_REF", "unknown or expired object ref %d" % n)
        return obj

    def clear(self):
        self._objs.clear()
        self._keys.clear()
        self._nkey.clear()

    def __len__(self):
        return len(self._objs)


def encode(v, reg, depth=0):
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return int(v)
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, dict):
        return {str(k): encode(x, reg, depth + 1) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [encode(x, reg, depth + 1) for x in v]
    if depth < 8 and is_sequence(v):
        try:
            return [encode(x, reg, depth + 1) for x in v]
        except Exception:
            pass
    if is_live_object(v):
        return reg.ref_dict(v)
    return str(v)


def decode(ctx, v):
    """Client values → Python/Live values: {"$obj": n} and target dicts become objects."""
    if isinstance(v, dict):
        if "$obj" in v or "$path" in v or (len(v) <= 2 and any(k in v for k in _TARGET_KEYS)):
            return resolve(ctx, v)
        return {k: decode(ctx, x) for k, x in v.items()}
    if isinstance(v, list):
        return [decode(ctx, x) for x in v]
    return v


# -- paths -------------------------------------------------------------------------------------------------------------
def _index(seq, i, what):
    try:
        n = len(seq)
    except Exception:
        raise OpError("BAD_ARGS", "%s is not a list" % what)
    j = i + n if i < 0 else i
    if not 0 <= j < n:
        raise OpError("NOT_FOUND", "%s index %d is out of range (%d items)" % (what, i, n))
    return seq[j]


def walk(obj, path):
    if path is None or path == "":
        return obj
    for seg in str(path).split("."):
        m = _SEG.match(seg)
        if not m:
            raise OpError("BAD_ARGS", "bad path segment %r (names start with a letter; no underscores first)" % seg)
        name = m.group(1)
        try:
            obj = getattr(obj, name)
        except AttributeError:
            raise OpError("NOT_FOUND", "%s has no %r" % (type(obj).__name__, name))
        except RuntimeError as e:
            raise OpError("NOT_FOUND", "object no longer exists (%s)" % e)
        for idx in _IDX.findall(m.group(2)):
            obj = _index(obj, int(idx), name)
    return obj


def _resolve_path(ctx, path):
    head, _, rest = path.partition(".")
    m = _SEG.match(head)
    if not m or m.group(1) not in ROOTS:
        raise OpError("BAD_ARGS", "paths start with one of %s, got %r" % (", ".join(ROOTS), head))
    obj = ctx.roots()[m.group(1)]
    for idx in _IDX.findall(m.group(2)):
        obj = _index(obj, int(idx), m.group(1))
    return walk(obj, rest)


_TARGET_KEYS = ("track", "scene", "slot", "clip", "device", "param", "cue")



AGENT_CLIENT = "audial-live/app"  # the assistant's MCP server


def touch(ctx, obj):
    """While the assistant writes, note which track (or the song) a target belongs to: the set mirror tells the
    producer's edits made meanwhile apart from the assistant's own (ops_mirror.op_turn_end). While the app's tool
    server records an action for undo, what the target belongs to is read first (ops_undo)."""
    from . import ops_undo  # here: ops_undo reads Live through modules that import this one
    ops_undo.on_touch(ctx, obj)
    t = ctx.cache.get("mirror_touch")
    who = getattr(ctx, "current_client", None)
    if t is None or who is None or not getattr(ctx, "writing", False):  # reads touch nothing
        return obj
    try:
        if who() != AGENT_CLIENT:
            return obj
    except Exception:
        return obj
    t["op_touched"] = True
    song = ctx.song
    x = obj
    for _ in range(12):
        if x is None:
            break
        try:
            if x == song:
                t["song"] = True
                return obj
        except Exception:
            break
        if type(x).__name__ == "Track":
            t["tracks"].add(ctx.reg.ref(x))
            return obj
        x = getattr(x, "canonical_parent", None)
    t["all"] = True  # couldn't place it: assume it could be anything
    return obj


def touch_all(ctx):
    """A write whose effect can reach any track (a song-level call such as duplicate_scene, a nested property path):
    the set mirror then reports none of this turn's changes as the producer's, and an action being recorded for undo
    reads the whole set."""
    from . import ops_undo
    ops_undo.on_touch_all(ctx)
    t = ctx.cache.get("mirror_touch")
    who = getattr(ctx, "current_client", None)
    if t is None or who is None or not getattr(ctx, "writing", False):
        return
    try:
        if who() != AGENT_CLIENT:
            return
    except Exception:
        return
    t["op_touched"] = True
    t["all"] = True


# Song methods that change only song-level things (transport, tempo, locators, an empty scene). Any other method
# called on the song (duplicate_scene, capture_and_insert_scene, capture_midi, re_enable_automation, undo, …) can
# change tracks, so it counts as touching everything.
SONG_ONLY = frozenset((
    "start_playing", "stop_playing", "continue_playing", "stop_all_clips", "tap_tempo", "jump_by", "jump_to_next_cue",
    "jump_to_prev_cue", "set_or_delete_cue", "play_selection", "begin_undo_step", "end_undo_step", "create_scene",
    "scrub_by", "get_data", "set_data", "get_beats_loop_length", "get_beats_loop_start", "get_current_beats_song_time",
    "get_current_smpte_song_time",
))


def _touching(fn):
    def wrapped(ctx, *a, **kw):
        return touch(ctx, fn(ctx, *a, **kw))
    wrapped.__name__ = fn.__name__
    wrapped.__doc__ = fn.__doc__
    return wrapped


@_touching
def resolve(ctx, target):
    if isinstance(target, str):
        return _resolve_path(ctx, target)
    if isinstance(target, dict):
        if "$obj" in target:
            base = ctx.reg.get(target["$obj"])
            _check_alive(base)
        elif "$path" in target:
            base = _resolve_path(ctx, target["$path"])
        elif "param" in target:
            base = find_param(ctx, target["param"])
        elif "device" in target:
            base = find_device(ctx, target["device"])
        elif "clip" in target:
            base = find_clip(ctx, target["clip"])
        elif "slot" in target:
            base = find_slot(ctx, target["slot"])
        elif "track" in target:
            base = find_track(ctx, target["track"])
        elif "scene" in target:
            base = find_scene(ctx, target["scene"])
        elif "cue" in target:
            base = _find_named(list(ctx.song.cue_points), target["cue"], "cue point")
        else:
            raise OpError("BAD_ARGS", "unknown target %s" % sorted(target))
        return walk(base, target.get("path"))
    raise OpError("BAD_ARGS", "target must be a path like 'song.tracks[0]' or a dict such as {\"track\": 0}")


def _check_alive(obj):
    try:
        getattr(obj, "_live_ptr", None)
        if hasattr(type(obj), "name"):
            _ = obj.name  # raises if Live deleted the object
    except RuntimeError as e:
        raise OpError("NOT_FOUND", "object no longer exists (%s)" % e)


def _is_target(v):
    return isinstance(v, dict) and ("$obj" in v or "$path" in v or any(k in v for k in _TARGET_KEYS))


def _find_named(items, spec, what, names=None):
    """The item named `spec` (exactly, else ignoring case and spaces at the ends), or at index `spec`. A name of None
    matches nothing: that item is reached by its index only."""
    if isinstance(spec, bool):
        raise OpError("BAD_ARGS", "%s must be an index or a name" % what)
    if isinstance(spec, int):
        return _index(items, spec, what)
    if not isinstance(spec, str):
        raise OpError("BAD_ARGS", "%s must be an index or a name, got %r" % (what, spec))
    names = names or [_safe_name(x) for x in items]
    exact = [x for x, n in zip(items, names) if n is not None and n == spec]
    if not exact:
        low = spec.strip().lower()
        exact = [x for x, n in zip(items, names) if n is not None and n.strip().lower() == low]
    if len(exact) == 1:
        return exact[0]
    if len(exact) > 1:
        raise OpError("BAD_ARGS", "%d %ss are named %r; use an index" % (len(exact), what, spec))
    if spec.strip().lstrip("-").isdigit():
        return _index(items, int(spec), what)
    close = difflib.get_close_matches(spec, [n for n in names if n is not None], n=3, cutoff=0.5)
    hint = (" Did you mean %s?" % ", ".join(repr(c) for c in close)) if close else ""
    raise OpError("NOT_FOUND", "no %s named %r.%s" % (what, spec, hint))


def _track_names(items):
    """Track names for lookups by name: one Assist deleted and kept so it can be undone (ops_keep) has none, so only
    its id or index reaches it."""
    from . import ops_keep  # here: ops_keep imports this module
    return [None if ops_keep.is_kept(t) is not None else _safe_name(t) for t in items]


def _named_track(items, spec, what, names):
    try:
        return _find_named(items, spec, what, names)
    except OpError as e:
        low = spec.strip().lower() if isinstance(spec, str) else None
        if e.code == "NOT_FOUND" and any(n is None and _safe_name(t).strip().lower() == low
                                         for t, n in zip(items, names)):
            raise OpError("NOT_FOUND", "There's no %s named %r now: Assist deleted it (it's kept, muted, so that "
                                       "can be undone)." % (what, spec))
        raise


def _safe_name(x):
    try:
        n = x.name
        return n if isinstance(n, str) else ""
    except Exception:
        return ""


_TRACK_ID = re.compile(r"^#(\d+)$")


def _track_by_id(ctx, s):
    """'#12': the track (or return, or master) whose object number is 12, while it is in the set. None when s isn't
    an id; False when it is one but names no track now (deleted, or Live restarted since it was read)."""
    m = _TRACK_ID.match(s)
    if not m:
        return None
    obj = ctx.reg.peek(int(m.group(1)))
    if obj is not None:
        song = ctx.song
        for t in list(song.tracks) + list(song.return_tracks) + [song.master_track]:
            try:
                if t == obj:
                    return t
            except Exception:  # a deleted object can refuse to compare
                return False
    return False



_QUOTES = (('"', '"'), ("'", "'"), (u"\u201c", u"\u201d"), (u"\u2018", u"\u2019"))


def _unquoted(s):
    """'"#12"' -> '#12' (the text inside one pair of wrapping quotes), else None."""
    for a, b in _QUOTES:
        if len(s) > len(a) + len(b) and s.startswith(a) and s.endswith(b):
            return s[len(a):-len(b)].strip()
    return None


@_touching
def find_track(ctx, spec):
    if _is_target(spec):
        return resolve(ctx, spec) if "track" not in spec else find_track(ctx, spec["track"])
    if isinstance(spec, str):
        try:
            return _find_track(ctx, spec)
        except OpError as e:
            # P02a: an id or name the caller wrapped in an extra pair of quotes. A track really named with quotes
            # was matched above; only what matched nothing is looked up again without them.
            inner = _unquoted(spec.strip())
            if e.code != "NOT_FOUND" or not inner:
                raise
            return find_track(ctx, inner)
    return _find_track(ctx, spec)


def _find_track(ctx, spec):
    song = ctx.song
    if isinstance(spec, str):
        s = spec.strip()
        by_id = _track_by_id(ctx, s)
        if by_id:
            return by_id
        if by_id is False:
            try:
                items = list(song.tracks)
                return _find_named(items, s, "track", _track_names(items))  # a track really named like an id
            except OpError:
                raise OpError("NOT_FOUND", "There's no track %s now: it was deleted, or Live restarted since you "
                                           "read it. Call get_set for the current ids." % s)
        low = s.lower()
        if low == "master":
            return song.master_track
        if low.startswith("return:") or low.startswith("return "):
            key = s[7:].strip()
            rts = list(song.return_tracks)
            if len(key) == 1 and key.isalpha():
                return _index(rts, ord(key.upper()) - 65, "return track")
            names = _track_names(rts)
            stripped = [re.sub(r"^[A-Z]-", "", n) if n is not None else None for n in names]
            try:
                return _find_named(rts, key, "return track", names)
            except OpError:
                return _named_track(rts, key, "return track", stripped)
    items = list(song.tracks)
    return _named_track(items, spec, "track", _track_names(items))


@_touching
def find_scene(ctx, spec):
    if _is_target(spec) and "scene" not in spec:
        return resolve(ctx, spec)
    if isinstance(spec, dict):
        spec = spec.get("scene")
    return _find_named(list(ctx.song.scenes), spec, "scene")


def _track_of(ctx, spec):
    if not isinstance(spec, dict) or "track" not in spec:
        raise OpError("BAD_ARGS", "needs a track, e.g. {\"track\": 0, ...}")
    return find_track(ctx, spec["track"])


@_touching
def find_slot(ctx, spec):
    if isinstance(spec, dict) and ("$obj" in spec or "$path" in spec):
        return resolve(ctx, spec)
    if isinstance(spec, (list, tuple)) and len(spec) == 2:
        spec = {"track": spec[0], "index": spec[1]}
    track = _track_of(ctx, spec)
    i = spec.get("index", spec.get("slot"))
    if isinstance(i, str):
        i = list(ctx.song.scenes).index(find_scene(ctx, i))
    if not isinstance(i, int) or isinstance(i, bool):
        raise OpError("BAD_ARGS", "a slot needs an index (scene number)")
    return _index(track.clip_slots, i, "clip slot")


@_touching
def find_clip(ctx, spec):
    if isinstance(spec, dict) and ("$obj" in spec or "$path" in spec):
        return resolve(ctx, spec)
    track = _track_of(ctx, spec)
    if "slot" in spec:
        slot = find_slot(ctx, {"track": spec["track"], "index": spec["slot"]})
        if not slot.has_clip:
            raise OpError("NOT_FOUND", "slot %s on %r is empty" % (spec["slot"], _safe_name(track)))
        return slot.clip
    clips = list(track.arrangement_clips) if hasattr(track, "arrangement_clips") else []
    if "arrangement" in spec:
        return _index(clips, int(spec["arrangement"]), "arrangement clip")
    if "at" in spec:
        beat = float(spec["at"])
        hits = [c for c in clips if c.start_time <= beat < c.end_time]
        if not hits:
            raise OpError("NOT_FOUND", "no arrangement clip on %r at beat %g" % (_safe_name(track), beat))
        return hits[-1]
    if "name" in spec:
        session = [s.clip for s in track.clip_slots if s.has_clip]
        return _find_named(session + clips, spec["name"], "clip")
    raise OpError("BAD_ARGS", "a clip needs slot, arrangement, at or name")


def _device_list(owner):
    try:
        return list(owner.devices)
    except Exception:
        raise OpError("BAD_ARGS", "%s has no devices" % type(owner).__name__)


def _pick_device(devices, spec, where):
    if "index" in spec:
        return _index(devices, int(spec["index"]), "device")
    if "name" in spec:
        want = str(spec["name"])
        for key in ("name", "class_display_name", "class_name"):
            hits = [d for d in devices if str(getattr(d, key, "")).lower() == want.lower()]
            if hits:
                return hits[int(spec.get("nth", 0))] if len(hits) > int(spec.get("nth", 0)) else hits[0]
        names = [_safe_name(d) for d in devices]
        close = difflib.get_close_matches(want, names, n=3, cutoff=0.4)
        hint = (" Devices here: %s." % ", ".join(names)) if names else " There are no devices here."
        raise OpError("NOT_FOUND", "no device %r on %s.%s%s" % (want, where, " Did you mean %r?" % close[0] if close else "", hint))
    return _index(devices, 0, "device")


@_touching
def find_device(ctx, spec):
    if isinstance(spec, dict) and ("$obj" in spec or "$path" in spec):
        return resolve(ctx, spec)
    if not isinstance(spec, dict):
        raise OpError("BAD_ARGS", "a device needs {\"track\": t, \"index\" or \"name\": ...}")
    if "device" in spec:  # inside a rack: chain or drum pad
        rack = find_device(ctx, spec["device"])
        if "pad" in spec:
            pads = [p for p in rack.drum_pads if int(p.note) == int(spec["pad"])]
            if not pads:
                raise OpError("NOT_FOUND", "no drum pad for note %s" % spec["pad"])
            chains = list(pads[0].chains)
            owner = _index(chains, int(spec.get("chain", 0)), "chain")
        else:
            chains = list(rack.chains)
            c = spec.get("chain", 0)
            owner = _find_named(chains, c, "chain") if isinstance(c, str) else _index(chains, int(c), "chain")
        return _pick_device(_device_list(owner), spec, "chain %r" % _safe_name(owner))
    track = _track_of(ctx, spec)
    return _pick_device(_device_list(track), spec, "track %r" % _safe_name(track))


def _plain_target(v, key):
    return isinstance(v, dict) and ("$obj" in v or "$path" in v or (key in v and set(v) <= {key, "path"}))


def clip_of(ctx, v):
    """A clip from a clip spec ({"track": t, "slot": i} ...) or any target ({"$obj": n}, {"clip": spec})."""
    return resolve(ctx, v) if _plain_target(v, "clip") else find_clip(ctx, v)


def device_of(ctx, v):
    return resolve(ctx, v) if _plain_target(v, "device") else find_device(ctx, v)


def track_of(ctx, v):
    return resolve(ctx, v) if _plain_target(v, "track") else find_track(ctx, v)


_MIXER = {"volume": "volume", "vol": "volume", "pan": "panning", "panning": "panning", "crossfader": "crossfader",
          "cue": "cue_volume", "cue_volume": "cue_volume", "tempo": "song_tempo", "track_activator": "track_activator"}


@_touching
def find_param(ctx, spec):
    if isinstance(spec, dict) and ("$obj" in spec or "$path" in spec):
        return resolve(ctx, spec)
    if not isinstance(spec, dict):
        raise OpError("BAD_ARGS", "a parameter needs {\"device\": d, \"name\" or \"index\": ...} or {\"track\": t, \"mixer\": ...}")
    if "mixer" in spec:
        track = _track_of(ctx, spec)
        md = track.mixer_device
        key = str(spec["mixer"]).lower()
        if key.startswith("send"):
            ref = key.split(":", 1)[1].strip() if ":" in key else "0"
            sends = list(md.sends)
            if len(ref) == 1 and ref.isalpha():
                return _index(sends, ord(ref.upper()) - 65, "send")
            if ref.isdigit():
                return _index(sends, int(ref), "send")
            rts = list(ctx.song.return_tracks)
            return _index(sends, rts.index(find_track(ctx, "return:" + ref)), "send")
        attr = _MIXER.get(key)
        if attr is None:
            raise OpError("BAD_ARGS", "mixer parameter must be volume, pan, send:A, crossfader, cue or tempo")
        return getattr(md, attr)
    dev = find_device(ctx, spec["device"]) if "device" in spec else None
    if dev is None:
        raise OpError("BAD_ARGS", "a parameter needs a device")
    params = list(dev.parameters)
    if "index" in spec:
        return _index(params, int(spec["index"]), "parameter")
    want = str(spec.get("name", ""))
    for key in ("name", "original_name"):
        hits = [p for p in params if str(getattr(p, key, "")) == want]
        if not hits:
            hits = [p for p in params if str(getattr(p, key, "")).lower() == want.lower()]
        if hits:
            return hits[0]
    names = [_safe_name(p) for p in params]
    close = difflib.get_close_matches(want, names, n=3, cutoff=0.4)
    hint = (" Did you mean %s?" % ", ".join(repr(c) for c in close)) if close else ""
    raise OpError("NOT_FOUND", "no parameter %r on %r.%s" % (want, _safe_name(dev), hint))


# -- parameter values ----------------------------------------------------------------------------------------------------
_NUM = re.compile(r"[-+]?\d+(?:\.\d+)?")


def display_number(text):
    """A parameter's display string as a comparable number: dB, Hz/kHz, ms/s, %, pan 50L/C/50R."""
    if text is None:
        return None
    t = str(text).strip().replace("−", "-")
    low = t.lower()
    if not t:
        return None
    if "-inf" in low:
        return float("-inf")
    if "inf" in low:
        return float("inf")
    if low in ("c", "center", "centre"):
        return 0.0
    m = re.match(r"^(\d+(?:\.\d+)?)\s*([lr])$", low)
    if m:
        v = float(m.group(1))
        return -v if m.group(2) == "l" else v
    m = _NUM.search(t.replace(",", "."))
    if not m:
        return None
    v = float(m.group(0))
    rest = t[m.end():].strip()
    if rest.startswith("kHz") or rest.startswith("k"):
        v *= 1000.0
    elif rest.startswith("ms"):
        pass
    elif rest.startswith("s") and not rest.startswith("st"):
        v *= 1000.0
    return v


def param_info(p, reg=None):
    d = {"name": _safe_name(p)}
    for key in ("value", "min", "max", "is_quantized", "is_enabled", "default_value", "automation_state", "original_name"):
        try:
            d[key] = encode(getattr(p, key), reg)
        except Exception:
            pass
    try:
        d["display"] = str(p)
    except Exception:
        pass
    try:
        if p.is_quantized:
            d["items"] = [str(x) for x in p.value_items]
    except Exception:
        pass
    return d


def _display_of(p, v):
    try:
        return p.str_for_value(v)
    except Exception:
        return None


def set_param(p, value=None, normalized=None, display=None):
    """Set a parameter by raw value, by 0..1 position, or by its display text ("-6 dB", "1.2 kHz", "Saw")."""
    lo, hi = float(p.min), float(p.max)
    if normalized is not None:
        n = min(1.0, max(0.0, float(normalized)))
        value = lo + n * (hi - lo)
    elif display is not None:
        value = _value_for_display(p, display)
    if value is None:
        raise OpError("BAD_ARGS", "give value, normalized or display")
    if isinstance(value, str):
        value = _value_for_display(p, value)
    v = float(value)
    if not lo <= v <= hi:
        raise OpError("BAD_ARGS", "%r takes %g..%g, got %g" % (_safe_name(p), lo, hi, v))
    if getattr(p, "is_quantized", False):
        v = float(round(v))
    try:
        if not p.is_enabled:
            raise OpError("BAD_ARGS", "%r is not enabled (automation or a macro may control it)" % _safe_name(p))
    except AttributeError:
        pass
    p.value = v
    return param_info(p)


def _value_for_display(p, text):
    text = str(text).strip()
    if getattr(p, "is_quantized", False):
        items = [str(x) for x in p.value_items]
        for i, it in enumerate(items):
            if it.lower() == text.lower():
                return float(p.min) + i
        raise OpError("BAD_ARGS", "%r takes one of %s" % (_safe_name(p), ", ".join(items)))
    want = display_number(text)
    if want is None:
        raise OpError("BAD_ARGS", "can't read a number from %r" % text)
    lo, hi = float(p.min), float(p.max)
    flo, fhi = display_number(_display_of(p, lo)), display_number(_display_of(p, hi))
    if flo is None or fhi is None:
        raise OpError("BAD_ARGS", "%r has no numeric display to match" % _safe_name(p))
    rising = fhi >= flo
    if (want <= flo) if rising else (want >= flo):
        return lo
    if (want >= fhi) if rising else (want <= fhi):
        return hi
    sign = 1.0 if rising else -1.0

    def f(x):
        v = display_number(_display_of(p, x))
        return None if v is None else sign * v

    target = sign * want

    def edge(strict):
        # smallest x with f(x) >= target (strict=False) or f(x) > target (strict=True)
        a, b = lo, hi
        for _ in range(48):
            mid = (a + b) / 2.0
            fm = f(mid)
            if fm is None:
                break
            if fm > target or (not strict and fm == target):
                b = mid
            else:
                a = mid
        return b

    first, past = edge(False), edge(True)
    if f(first) == target and past > first:  # values that display exactly the target: take the middle
        return (first + past) / 2.0
    below = max(lo, first - (hi - lo) * 1e-9)
    return min((first, below), key=lambda x: abs((f(x) or 0.0) - target))


# -- property helpers ------------------------------------------------------------------------------------------------
def props(obj, names, reg):
    """Read several attributes; a missing or failing one is left out."""
    out = {}
    for n in names:
        try:
            out[n] = encode(getattr(obj, n), reg)
        except Exception:
            pass
    return out


def _set_path(ctx, obj, path, value):
    parent_path, _, last = str(path).rpartition(".")
    parent = walk(obj, parent_path) if parent_path else obj
    if not _NAME.match(last):
        raise OpError("BAD_ARGS", "bad property name %r" % last)
    if not hasattr(parent, last):
        raise OpError("NOT_FOUND", "%s has no %r" % (type(parent).__name__, last))
    try:
        setattr(parent, last, decode(ctx, value))
    except OpError:
        raise
    except (AttributeError, TypeError) as e:
        raise OpError("BAD_ARGS", "can't set %s.%s: %s" % (type(parent).__name__, last, e))


# -- ops ---------------------------------------------------------------------------------------------------------------
def op_get(ctx, a):
    obj = resolve(ctx, a.get("target"))
    names = a.get("props")
    if names is None:
        return encode(obj, ctx.reg)
    if isinstance(names, str):
        names = [names]
    out = {}
    lenient = a.get("lenient", False)
    for n in names:
        try:
            out[n] = encode(walk(obj, n), ctx.reg)
        except OpError:
            if not lenient:
                raise
            out[n] = None
    return out


def op_set(ctx, a):
    from . import ops_keep  # here, as ops_undo in touch
    obj = resolve(ctx, a.get("target"))
    values = a.get("props")
    if not isinstance(values, dict) or not values:
        raise OpError("BAD_ARGS", "props must be a non-empty {name: value} object")
    for path, value in values.items():
        if "." in str(path) or "[" in str(path):
            touch_all(ctx)  # it reaches past the target (e.g. song + "tracks[1].mute")
        ops_keep.before_set(ctx, obj, path)  # while Assist records: read first, and the value recorded exactly
        _set_path(ctx, obj, path, value)
    return None


def op_call(ctx, a):
    obj = resolve(ctx, a.get("target"))
    method = a.get("method")
    if not isinstance(method, str) or not _NAME.match(method):
        raise OpError("BAD_ARGS", "method must be a public method name")
    fn = getattr(obj, method, None)
    if fn is None or not callable(fn):
        raise OpError("NOT_FOUND", "%s has no method %r" % (type(obj).__name__, method))
    from . import ops_keep  # here, as ops_undo in touch
    act = ops_keep.recording(ctx)
    if act is not None:
        ops_keep.check_call(ctx, obj, method)  # only what Assist can undo, while it records
        ops_keep.read_first(ctx, obj)
    song_call = type(obj).__name__ == "Song"
    if song_call and method in ("undo", "redo") and (act is not None or turn_open(ctx)):
        # Inside a turn Live's undo would step into the turn's own open group (or past it, into the user's edits),
        # and inside an action it would change what nobody read. With the app, every agent write is inside both;
        # the user undoes Assist's changes from the app.
        raise OpError("TURN_OPEN", "Live's %s isn't available to you here: Audial Assist groups each of your "
                                   "turns as one undo step, and the user undoes it from the app. Change things "
                                   "back directly instead." % method)
    if song_call and method not in SONG_ONLY:
        touch_all(ctx)
    if song_call and turn_open(ctx) and method in ("begin_undo_step", "end_undo_step"):
        return {"skipped": "turn open"}
    if method == "set_data":
        key = (a.get("args") or [None])[0]
        who = getattr(ctx, "current_client", None)
        if isinstance(key, str) and key.startswith("audial.") and (who() if who else None) != "audial-app":
            raise OpError("FORBIDDEN", "set data under audial.* belongs to the Audial Assist app")
    args = decode(ctx, a.get("args") or [])
    kwargs = decode(ctx, a.get("kwargs") or {})
    if act is not None:  # a device it deletes is kept; what it would replace is checked first
        return encode(ops_keep.call(ctx, act, obj, method, fn, args, kwargs), ctx.reg)
    return encode(fn(*args, **kwargs), ctx.reg)


def op_list(ctx, a):
    obj = resolve(ctx, a.get("target"))
    seq = walk(obj, a.get("attr")) if a.get("attr") else obj
    names = a.get("props") or ["name"]
    start, stop = a.get("start"), a.get("stop")
    items = list(seq)[start:stop]
    out = []
    base = start or 0
    for i, item in enumerate(items):
        d = {"i": base + i, "$obj": ctx.reg.ref(item)}
        for n in names:
            try:
                d[n] = encode(walk(item, n), ctx.reg)
            except (OpError, Exception):
                d[n] = None
        out.append(d)
    return out


def op_dir(ctx, a):
    obj = resolve(ctx, a.get("target"))
    cls = type(obj)
    props_, methods, other = [], [], []
    for n in dir(obj):
        if n.startswith("_"):
            continue
        ca = getattr(cls, n, None)
        if isinstance(ca, property) or type(ca).__name__ in ("property", "getset_descriptor", "member_descriptor"):
            props_.append(n)
        elif callable(ca):
            methods.append(n)
        else:
            other.append(n)
    return {"type": cls.__name__, "module": getattr(cls, "__module__", None), "props": props_, "methods": methods, "other": other}


def op_param_get(ctx, a):
    targets = a.get("targets")
    if targets is not None:
        return [param_info(resolve(ctx, t), ctx.reg) for t in targets]
    return param_info(resolve(ctx, a.get("target")), ctx.reg)


def op_param_set(ctx, a):
    p = resolve(ctx, a.get("target"))
    return set_param(p, a.get("value"), a.get("normalized"), a.get("display"))


def op_params_set(ctx, a):
    """Set many parameters of one device: values {name|index: number | display text}; normalized=true for 0..1."""
    dev = device_of(ctx, a.get("device"))
    values = a.get("values")
    if not isinstance(values, dict) or not values:
        raise OpError("BAD_ARGS", "values must be {parameter name: value}")
    params = list(dev.parameters)
    out = {}
    norm = bool(a.get("normalized"))
    for key, v in values.items():
        if isinstance(key, str) and key.isdigit():
            p = _index(params, int(key), "parameter")
        else:
            p = find_param(ctx, {"device": {"$obj": ctx.reg.ref(dev)}, "name": key})
        if isinstance(v, str):
            out[key] = set_param(p, display=v)
        elif norm:
            out[key] = set_param(p, normalized=v)
        else:
            out[key] = set_param(p, value=v)
    return out


def op_find(ctx, a):
    """Resolve any target and return its ref (plus a few props)."""
    obj = resolve(ctx, a.get("target"))
    d = ctx.reg.ref_dict(obj)
    want = a.get("props")
    if want:
        d.update(props(obj, want, ctx.reg))
    return d


OPS = {
    "lom.get": op_get,
    "lom.set": op_set,
    "lom.call": op_call,
    "lom.list": op_list,
    "lom.dir": op_dir,
    "find": op_find,
    "param.get": op_param_get,
    "param.set": op_param_set,
    "params.set": op_params_set,
}


def arm_states(ctx):
    """{track ref: armed} for every track that can be armed: Live's record arm, by track identity (not index)."""
    out = {}
    for t in ctx.song.tracks:
        try:
            if t.can_be_armed:
                out[ctx.reg.ref(t)] = bool(t.arm)
        except Exception:
            pass
    return out


def restore_arms(ctx, saved, lost_only=False):
    """Put back the record arm of every track in `saved` (from arm_states) that has changed since, and disarm any
    armed track made since. Live arms an empty MIDI track an instrument is loaded onto, and a converted track, and
    with Exclusive Arm on that disarms the user's track (P01a, P02b, P10, P25).

    lost_only: for a long wait, during which the user may arm or disarm tracks themselves: only re-arm tracks that
    were armed and aren't, and only when a track made since was armed (Live moving the arm to it). Returns the refs
    it changed."""
    tracks = []
    for t in list(ctx.song.tracks):
        try:
            if t.can_be_armed:
                tracks.append((t, ctx.reg.ref(t)))
        except Exception:
            pass
    moved = any(ref not in saved and _armed(t) for t, ref in tracks)
    changed = []
    for t, ref in tracks:
        try:
            now = bool(t.arm)
            if ref not in saved:
                want = False
            elif lost_only:
                want = True if (moved and saved[ref] and not now) else now
            else:
                want = saved[ref]
            if now != want:
                t.arm = want
                changed.append(ref)
        except Exception:
            pass
    return changed


def _armed(t):
    try:
        return bool(t.arm)
    except Exception:
        return False
