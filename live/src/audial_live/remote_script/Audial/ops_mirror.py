"""The set mirror: what the producer changed in Live by hand, for the assistant's next message.

mirror.mark reads the set and keeps that read (the baseline). mirror.changes reads it again, compares, and returns the
differences as short lines that name tracks by id (#ref). With mark=False (what the app and live_context send) the
new read is only held: it becomes the baseline when the caller says it used the lines (mirror.accept), so a read
given up on, or a message the producer stopped, leaves the baseline and those changes come with the next message.

At the end of the assistant's turn the app sends mirror.turn_end. While a turn runs, the tracks the assistant's
writes resolved are recorded (lom.touch); changes on anything else since the baseline are the producer's edits made
while the assistant worked, kept as "during" lines for the next message. Then the read becomes the baseline, so the
assistant's own changes are never reported back to it.

An undo from History changes the set too, and isn't the producer's edit: the app sends mirror.mark with hold before it
(what changed since the baseline is kept for the next message) and with keep after it (the set as the undo left it
becomes the baseline, and what was kept stays).

Compared: song settings; tracks (added, deleted, renamed, moved, mute/solo/arm, volume, pan, devices, every device
knob inside racks two levels deep, automation added/removed/overridden/re-enabled, arrangement and session clips and
the notes inside MIDI clips); returns, master, scenes (by their own ids) and locators. Values automation is playing
aren't compared: playback moves them without anyone editing. A reshaped automation envelope isn't seen (Live's API
doesn't expose arrangement automation).
"""
import re
from collections import Counter

from . import lom, ops_events, ops_keep

MAX_LINES = 20
MAX_TRACK_NOTES = 6  # device lines, and clip lines, per track before "and N more"
MAX_NOTE_CLIPS = 600  # MIDI clips whose notes are read per read
MAX_PARAMS = 20000  # device parameters read per read
MAX_DEPTH = 2  # rack levels read
NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
KIND = {"midi": "MIDI", "audio": "audio", "group": "group"}
AUTO = {(0, 1): "automation added", (0, 2): "automation added (overridden by hand)", (1, 0): "automation removed",
        (2, 0): "automation removed", (1, 2): "automation overridden by hand", (2, 1): "automation re-enabled"}
DEFAULT_NAME = re.compile(r"^\d+-")
DEFAULT_RETURN = re.compile(r"^[A-Z]-")
EPS = 1e-6
# Write ops that change nothing in the set: they never make the turn's scope unknown.
NO_CHANGE_OPS = frozenset(("browser.preview", "browser.cache_clear", "observe.add", "observe.remove", "undo.begin",
                           "undo.end"))


def _try(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _num(x):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return str(x)
    return ("%.2f" % x).rstrip("0").rstrip(".")


def _r(x):
    return round(float(x), 4)


def _state(ctx):
    st = ctx.cache.setdefault("mirror", {"base": None, "version": 0})
    for k, v in (("pending", None), ("seq", 0), ("during", []), ("since", [])):
        st.setdefault(k, v)
    return st


def _reset_touch(ctx):
    ctx.cache["mirror_touch"] = {"tracks": set(), "song": False, "all": False, "op_touched": True, "wrote": False}


def _auto(p):
    """0 none, 1 automation playing, 2 overridden by hand."""
    return _try(lambda: int(p.automation_state), 0)


def _pv(p):
    """(display, automation state). The display is None while automation plays it, or while something else drives it
    (a Rack macro, a Max for Live LFO or another mapping disables the parameter): nobody edits those by hand."""
    st = _auto(p)
    driven = st == 1 or not _try(lambda: bool(p.is_enabled), True)
    return (None if driven else _try(lambda: str(p)), st)


# ---- reading ----------------------------------------------------------------------------------------------------

def _notes(clip, budget):
    if not _try(lambda: clip.is_midi_clip, False):
        return None
    if budget["clips"] <= 0:
        budget["skipped_clips"] += 1
        return None
    budget["clips"] -= 1
    notes = _try(lambda: clip.get_notes_extended(0, 128, -1e6, 2e6), ()) or ()
    return tuple(sorted((int(n.pitch), _r(n.start_time), _r(n.duration), int(round(n.velocity)), bool(n.mute))
                        for n in notes))


def _devices(devs, prefix, out, depth, budget):
    seen = {}
    for d in devs:
        name = lom._safe_name(d)
        seen[name] = seen.get(name, 0) + 1
        key = prefix + (name if seen[name] == 1 else "%s %d" % (name, seen[name]))
        params = {}
        if budget["params"] <= 0:
            budget["skipped_devices"] += 1  # checked before listing its parameters (a plug-in's can be many)
        else:
            for p in _try(lambda: list(d.parameters), []):
                budget["params"] -= 1
                params[lom._safe_name(p)] = _pv(p)
        out[key] = params
        if depth < MAX_DEPTH and _try(lambda: d.can_have_chains, False):
            for ch in _try(lambda: list(d.chains), []):
                _devices(_try(lambda: list(ch.devices), []), key + " > " + lom._safe_name(ch) + " > ", out,
                         depth + 1, budget)


def _kind(song, t):
    if _try(lambda: t.is_foldable, False):
        return "group"
    return "midi" if _try(lambda: t.has_midi_input, False) else "audio"


def _track(ctx, t, i, scene_refs, budget, kind=None):
    reg = ctx.reg
    md = _try(lambda: t.mixer_device)
    vol = _pv(md.volume) if md is not None else (None, 0)
    pan = _try(lambda: _pv(md.panning), (None, 0)) if md is not None else (None, 0)
    params = {}
    _devices(_try(lambda: list(t.devices), []), "", params, 0, budget)
    arr, arr_notes = [], {}
    for c in _try(lambda: list(t.arrangement_clips), []):
        key = (_r(c.start_time), _r(c.end_time), lom._safe_name(c))
        arr.append(key)
        arr_notes[key] = _notes(c, budget)
    sess, sess_notes = {}, {}
    for j, s in enumerate(_try(lambda: list(t.clip_slots), [])):
        if j < len(scene_refs) and _try(lambda: s.has_clip, False):
            sess[scene_refs[j]] = lom._safe_name(s.clip)
            sess_notes[scene_refs[j]] = _notes(s.clip, budget)
    grouped = _try(lambda: t.is_grouped, False)
    return {
        "ref": reg.ref(t), "i": i, "name": lom._safe_name(t), "kind": kind or _kind(ctx.song, t),
        "group": reg.ref(t.group_track) if grouped else None,
        "mute": _try(lambda: bool(t.mute)), "solo": _try(lambda: bool(t.solo)),
        "arm": _try(lambda: bool(t.arm)) if _try(lambda: t.can_be_armed, False) else None,
        "vol": vol, "pan": pan, "devices": [lom._safe_name(d) for d in _try(lambda: list(t.devices), [])],
        "params": params, "arr": arr, "arr_notes": arr_notes, "sess": sess, "sess_notes": sess_notes,
    }


def _read(ctx):
    """What the comparison looks at, read straight from Live (lighter than set.snapshot)."""
    song = ctx.song
    reg = ctx.reg
    budget = {"clips": MAX_NOTE_CLIPS, "params": MAX_PARAMS, "skipped_clips": 0, "skipped_devices": 0}
    scenes = [(reg.ref(s), lom._safe_name(s)) for s in _try(lambda: list(song.scenes), [])]
    scene_refs = [r for r, _n in scenes]
    skip = ops_keep.parked(ctx)  # Assist's scratch track, left for a plug-in still loading: not the producer's
    tracks = [_track(ctx, t, i, scene_refs, budget) for i, t in enumerate(_try(lambda: list(song.tracks), []))
              if reg._key(t) not in skip]
    returns = [_track(ctx, t, i, [], budget, kind="return") for i, t in enumerate(_try(lambda: list(song.return_tracks), []))]
    master = _try(lambda: song.master_track)
    tempo = _try(lambda: master.mixer_device.song_tempo)
    tempo_auto = _auto(tempo) if tempo is not None else 0
    return {
        "set_id": ops_events._set_id(song),
        "song": {
            "tempo": None if tempo_auto == 1 else _try(lambda: float(song.tempo)), "tempo_auto": tempo_auto,
            "signature_numerator": _try(lambda: int(song.signature_numerator)),
            "signature_denominator": _try(lambda: int(song.signature_denominator)),
            "root_note": _try(lambda: int(song.root_note), 0), "scale_name": _try(lambda: song.scale_name, ""),
            "loop": _try(lambda: bool(song.loop), False), "loop_start": _try(lambda: float(song.loop_start), 0.0),
            "loop_length": _try(lambda: float(song.loop_length), 0.0),
        },
        "tracks": tracks,
        "returns": returns,
        "master": _track(ctx, master, None, [], budget, kind="master") if master is not None else None,
        "master_ref": reg.ref(master) if master is not None else None,
        "scenes": scenes,
        "scene_index": dict((r, j) for j, r in enumerate(scene_refs)),
        "cues": [(lom._safe_name(c), _r(c.time)) for c in _try(lambda: list(song.cue_points), [])],
        "skipped": (budget["skipped_clips"], budget["skipped_devices"]),
    }


# ---- comparing --------------------------------------------------------------------------------------------------

class _Bars(object):
    def __init__(self, song):
        n = song.get("signature_numerator") or 4
        d = song.get("signature_denominator") or 4
        self.bpb = n * 4.0 / d

    def at(self, beats):
        return _num(beats / self.bpb + 1)

    def length(self, beats):
        n = beats / self.bpb
        return "%s bar%s" % (_num(n), "" if abs(n - 1) < EPS else "s")


def _song_lines(o, n, bars):
    out = []
    if o.get("tempo") is not None and n.get("tempo") is not None and abs(o["tempo"] - n["tempo"]) > 0.005:
        out.append("Tempo %s → %s BPM" % (_num(o["tempo"]), _num(n["tempo"])))
    if o.get("tempo_auto", 0) != n.get("tempo_auto", 0):
        out.append("Tempo " + AUTO[(o.get("tempo_auto", 0), n.get("tempo_auto", 0))])
    sig = lambda s: "%s/%s" % (s.get("signature_numerator"), s.get("signature_denominator"))
    if sig(o) != sig(n):
        out.append("Time signature %s → %s" % (sig(o), sig(n)))
    key = lambda s: "%s %s" % (NOTE_NAMES[int(s.get("root_note") or 0) % 12], s.get("scale_name") or "")
    if key(o) != key(n):
        out.append("Key %s → %s" % (key(o), key(n)))
    span = lambda s: (s.get("loop_start") or 0.0, (s.get("loop_start") or 0.0) + (s.get("loop_length") or 0.0))
    where = "bars %s–%s" % (bars.at(span(n)[0]), bars.at(span(n)[1]))
    if bool(o.get("loop")) != bool(n.get("loop")):
        out.append("Loop on, " + where if n.get("loop") else "Loop off")
    elif n.get("loop") and span(o) != span(n):
        out.append("Loop moved to " + where)
    return out


def _list_diff(old, new):
    added, removed = list(new), []
    for x in old:
        if x in added:
            added.remove(x)
        else:
            removed.append(x)
    return added, removed


def _note_diff(old, new):
    """'2 added, 1 removed, 1 changed' (changed: the same pitch at the same start), or None."""
    if old is None or new is None or old == new:
        return None
    o, n = Counter(old), Counter(new)
    same = o & n
    o, n = o - same, n - same
    at = lambda c: Counter((k[0], k[1]) for k in c.elements())  # notes by (pitch, start)
    changed = sum((at(o) & at(n)).values())
    removed, added = sum(o.values()) - changed, sum(n.values()) - changed
    parts = [("%d added" % added) if added else None, ("%d removed" % removed) if removed else None,
             ("%d changed" % changed) if changed else None]
    return ", ".join(p for p in parts if p)


def _arrangement_notes(was, now, bars):
    o, n = list(was["arr"]), list(now["arr"])
    out = []
    for c in list(o):
        if c in n:
            n.remove(c)
            o.remove(c)
            d = _note_diff(was["arr_notes"].get(c), now["arr_notes"].get(c))
            if d:
                out.append('notes in clip "%s" (bar %s): %s' % (c[2], bars.at(c[0]), d))
    pairs = []
    for oc in sorted(o):
        m = next((nc for nc in sorted(n) if nc[2] == oc[2]), None)
        if m is not None:
            o.remove(oc)
            n.remove(m)
            pairs.append((oc, m))
    moved = []
    for oc, nc in pairs:
        resized = abs((oc[1] - oc[0]) - (nc[1] - nc[0])) > EPS
        if abs(oc[0] - nc[0]) > EPS:
            s = 'clip "%s" moved from bar %s to bar %s' % (nc[2], bars.at(oc[0]), bars.at(nc[0]))
            moved.append(s + (" and resized to %s" % bars.length(nc[1] - nc[0]) if resized else ""))
        else:
            moved.append('clip "%s" at bar %s resized to %s' % (nc[2], bars.at(nc[0]), bars.length(nc[1] - nc[0])))
        d = _note_diff(was["arr_notes"].get(oc), now["arr_notes"].get(nc))
        if d:
            moved.append('notes in clip "%s" (bar %s): %s' % (nc[2], bars.at(nc[0]), d))
    head = ['new clip "%s" at bar %s (%s)' % (c[2], bars.at(c[0]), bars.length(c[1] - c[0])) for c in sorted(n)]
    head += ['removed clip "%s" (was at bar %s)' % (c[2], bars.at(c[0])) for c in sorted(o)]
    return head + moved + out


def _session_notes(was, now, slot_of):
    o, n = was["sess"], now["sess"]
    out = []
    for sc in sorted(set(o) | set(n), key=lambda r: slot_of.get(r, 1 << 30)):
        j = slot_of.get(sc)
        where = "slot index %d" % j if j is not None else "a deleted scene's slot"
        if sc in o and sc in n:
            if o[sc] != n[sc]:
                out.append('clip in %s renamed from "%s" to "%s"' % (where, o[sc], n[sc]))
            d = _note_diff(was["sess_notes"].get(sc), now["sess_notes"].get(sc))
            if d:
                out.append('notes in clip "%s" (%s): %s' % (n[sc], where, d))
        elif sc in n:
            out.append('new clip "%s" in %s' % (n[sc], where))
        elif j is not None:  # a clip removed from a scene that's still there (a deleted scene says so itself)
            out.append('removed clip "%s" from %s' % (o[sc], where))
    return out


def _param_notes(was, now):
    """Per device: 'turned off', knob changes and automation, each device in one note."""
    out = []
    for dev, params in now["params"].items():
        old = was["params"].get(dev)
        if old is None:
            continue
        bits = []
        for name, (disp, st) in params.items():
            if name not in old:
                continue
            odisp, ost = old[name]
            if name == "Device On":
                if odisp is not None and disp is not None and odisp != disp:
                    out.append("%s turned %s" % (dev, "on" if disp.lower() in ("on", "1", "1.0") else "off"))
                continue
            if odisp is not None and disp is not None and odisp != disp:
                bits.append("%s %s → %s" % (name, odisp, disp))
            if ost != st:
                bits.append("%s %s" % (name, AUTO[(ost, st)]))
        if bits:
            out.append("%s: %s" % (dev, ", ".join(bits)))
    return out


def _cap(notes, what):
    if len(notes) > MAX_TRACK_NOTES:
        return notes[:MAX_TRACK_NOTES - 1] + ["and %d more %s" % (len(notes) - MAX_TRACK_NOTES + 1, what)]
    return notes


def _renamed(a, b, kind):
    if a == b:
        return False
    rx = DEFAULT_RETURN if kind == "return" else DEFAULT_NAME
    return rx.sub("", a) != rx.sub("", b) or not rx.match(a) or not rx.match(b)


def _mixer_notes(was, now):
    out = []
    for key, label in (("vol", "volume"), ("pan", "pan")):
        (od, os_), (nd, ns) = was[key], now[key]
        if od is not None and nd is not None and od != nd:
            out.append("%s %s → %s" % (label, od, nd))
        if os_ != ns:
            out.append("%s %s" % (label, AUTO[(os_, ns)]))
    return out


def _moved(old_order, new_order):
    """Refs whose order among the tracks that stayed changed: those outside a longest run kept in order."""
    pos = dict((r, i) for i, r in enumerate(new_order))
    seq = [r for r in old_order if r in pos]
    prev, tails = {}, []
    for i, r in enumerate(seq):
        lo, hi = 0, len(tails)
        while lo < hi:
            mid = (lo + hi) // 2
            if pos[seq[tails[mid]]] < pos[r]:
                lo = mid + 1
            else:
                hi = mid
        prev[i] = tails[lo - 1] if lo > 0 else None
        if lo == len(tails):
            tails.append(i)
        else:
            tails[lo] = i
    keep, k = set(), tails[-1] if tails else None
    while k is not None:
        keep.add(seq[k])
        k = prev[k]
    return set(r for r in seq if r not in keep)


def _toggle(o, n, on, off):
    if o is None or n is None or bool(o) == bool(n):
        return []
    return [on if n else off]


def _track_entries(o_tracks, n_tracks, bars, slot_of):
    old = dict((t["ref"], t) for t in o_tracks)
    new = dict((t["ref"], t) for t in n_tracks)
    label = lambda ref, d: '#%d "%s"' % (ref, d[ref]["name"]) if ref in d else "#%d" % ref
    out = []
    for t in n_tracks:
        if t["ref"] not in old:
            s = 'New track #%d "%s" (%s) at index %d' % (t["ref"], t["name"], KIND.get(t["kind"], t["kind"]), t["i"])
            if t["group"] is not None:
                s += ", in group " + label(t["group"], new)
            out.append((("new", t["ref"]), s))
    for t in o_tracks:
        if t["ref"] not in new:
            out.append((("gone", t["ref"]), 'Deleted track #%d "%s"' % (t["ref"], t["name"])))
    moved = _moved([t["ref"] for t in o_tracks], [t["ref"] for t in n_tracks])
    for t in n_tracks:
        was = old.get(t["ref"])
        if was is None:
            continue
        notes = []
        if _renamed(was["name"], t["name"], t["kind"]):
            notes.append('renamed from "%s"' % was["name"])
        notes += _toggle(was["mute"], t["mute"], "muted", "unmuted")
        notes += _toggle(was["solo"], t["solo"], "soloed", "unsoloed")
        notes += _toggle(was["arm"], t["arm"], "armed", "disarmed")
        if was["group"] != t["group"]:
            if t["group"] is None:
                notes.append("moved out of group " + label(was["group"], old))
            elif was["group"] is None:
                notes.append("moved into group " + label(t["group"], new))
            else:
                notes.append("moved from group %s to group %s" % (label(was["group"], old), label(t["group"], new)))
        elif t["ref"] in moved:
            notes.append("moved (now index %d)" % t["i"])
        notes += _mixer_notes(was, t)
        added, removed = _list_diff(was["devices"], t["devices"])
        devs = (["added " + ", ".join(added)] if added else []) + (["removed " + ", ".join(removed)] if removed else [])
        notes += _cap(devs + _param_notes(was, t), "device changes")
        notes += _cap(_arrangement_notes(was, t, bars) + _session_notes(was, t, slot_of), "clip changes")
        if notes:
            out.append((("track", t["ref"]), 'Track #%d "%s": %s' % (t["ref"], t["name"], "; ".join(notes))))
    return out


def _return_entries(o_list, n_list, bars):
    old = dict((r["ref"], r) for r in o_list)
    new = dict((r["ref"], r) for r in n_list)
    out = [(("new", r["ref"]), 'New return track #%d "%s"' % (r["ref"], r["name"])) for r in n_list if r["ref"] not in old]
    out += [(("gone", r["ref"]), 'Deleted return track #%d "%s"' % (r["ref"], r["name"])) for r in o_list
            if r["ref"] not in new]
    for r in n_list:
        was = old.get(r["ref"])
        if was is None:
            continue
        notes = ['renamed from "%s"' % was["name"]] if _renamed(was["name"], r["name"], "return") else []
        notes += _mixer_notes(was, r)
        added, removed = _list_diff(was["devices"], r["devices"])
        devs = (["added " + ", ".join(added)] if added else []) + (["removed " + ", ".join(removed)] if removed else [])
        notes += _cap(devs + _param_notes(was, r), "device changes")
        if notes:
            out.append((("track", r["ref"]), 'Return track #%d "%s": %s' % (r["ref"], r["name"], "; ".join(notes))))
    return out


def _master_entries(o, n, ref):
    if o is None or n is None:
        return []
    notes = _mixer_notes(o, n)
    added, removed = _list_diff(o["devices"], n["devices"])
    devs = (["added " + ", ".join(added)] if added else []) + (["removed " + ", ".join(removed)] if removed else [])
    notes += _cap(devs + _param_notes(o, n), "device changes")
    return [(("track", ref), "Master: " + "; ".join(notes))] if notes else []


def _scene_lines(o, n):
    old = dict(o)
    new = dict(n)
    out = []
    for j, (ref, name) in enumerate(n):
        if ref not in old:
            out.append('New scene "%s" at index %d' % (name, j) if name else "New scene at index %d" % j)
        elif old[ref] != name:
            out.append('Scene index %d renamed from "%s" to "%s"' % (j, old[ref], name))
    for ref, name in o:
        if ref not in new:
            out.append('Deleted scene "%s"' % name if name else "Deleted a scene")
    return out


def _cue_lines(old, new, bars):
    o, n = list(old), list(new)
    for c in list(o):
        if c in n:
            n.remove(c)
            o.remove(c)
    out = []
    for oc in list(o):
        m = next((nc for nc in n if nc[0] == oc[0]), None)
        if m is not None:
            o.remove(oc)
            n.remove(m)
            out.append('Locator "%s" moved from bar %s to bar %s' % (oc[0], bars.at(oc[1]), bars.at(m[1])))
    out += ['New locator "%s" at bar %s' % (c[0], bars.at(c[1])) for c in n]
    out += ['Removed locator "%s" (was at bar %s)' % (c[0], bars.at(c[1])) for c in o]
    return out


def entries(old, new):
    """Every change from read `old` to read `new`: (scope, line), where scope is ("song",), ("track", ref) (tracks,
    returns and master), ("new", ref) or ("gone", ref)."""
    bars = _Bars(new["song"])
    later = _scene_lines(old["scenes"], new["scenes"]) + _cue_lines(old["cues"], new["cues"], bars)
    return ([(("song",), s) for s in _song_lines(old["song"], new["song"], bars)]
            + _track_entries(old["tracks"], new["tracks"], bars, new["scene_index"])
            + _return_entries(old["returns"], new["returns"], bars)
            + _master_entries(old["master"], new["master"], new["master_ref"])
            + [(("song",), s) for s in later])


def diff(old, new):
    return [line for _scope, line in entries(old, new)]


def _forget_gone(ctx, base, now):
    """Deleted tracks' ids leave the registry: a recycled Live object must not inherit one."""
    keep = set(t["ref"] for t in now["tracks"] + now["returns"])
    for t in base["tracks"] + base["returns"]:
        if t["ref"] not in keep:
            ctx.reg.forget(t["ref"])


def _capped(lines):
    if len(lines) > MAX_LINES:
        return lines[:MAX_LINES - 1] + ["…and %d more changes: call get_set for the whole set." % (len(lines) - MAX_LINES + 1)]
    return lines


def _skipped_line(now):
    """Said whenever a big set ran past the read's budget: what wasn't compared may have changed too."""
    clips, devices = now.get("skipped", (0, 0))
    parts = []
    if clips:
        parts.append("the notes of %d MIDI clip%s" % (clips, "" if clips == 1 else "s"))
    if devices:
        parts.append("the knobs of %d device%s" % (devices, "" if devices == 1 else "s"))
    return ["Not compared in this big set: %s. Read them before editing them." % " and ".join(parts)] if parts else []


def _untouched(ctx, base, now, touch):
    """The changes from base to now on what the assistant's writes didn't touch: the producer's, made meanwhile.
    Nothing when a write's scope is unknown; tracks made or deleted while it wrote are taken as its own."""
    if touch["all"] or not touch["op_touched"]:
        return []
    song_touched = touch["song"] or now["master_ref"] in touch["tracks"]
    out = []
    for scope, line in entries(base, now):
        if scope[0] in ("new", "gone"):
            continue
        if scope[0] == "song" and song_touched:
            continue
        if scope[0] == "track" and scope[1] in touch["tracks"]:
            continue
        out.append(line)
    return out


def _touch(ctx):
    t = ctx.cache.get("mirror_touch")
    return t if t is not None else {"tracks": set(), "song": False, "all": False, "op_touched": True, "wrote": False}


def _baseline(st, now):
    """The kept read, if it is of the same set (another set open is no baseline)."""
    base = st["base"]
    return base if base is not None and base.get("set_id") == now.get("set_id") else None


# ---- ops --------------------------------------------------------------------------------------------------------

def op_mark(ctx, a):
    """The set as it is now is the baseline, and nothing is left to be said (a new chat). Around an undo from History
    instead: hold, before it changes the set, keeps what changed since the baseline to be said (as mirror.changes
    would say it mid-turn: the producer's, made while the assistant worked, or since its last reply), and keep,
    after it, takes the set as the undo left it without dropping anything kept. The turn's touches stay with both."""
    st = _state(ctx)
    now = _read(ctx)
    base = _baseline(st, now) if a.get("hold") else None
    if base is not None:
        _forget_gone(ctx, base, now)
        touch = _touch(ctx)
        if touch["wrote"]:
            st["during"] = st["during"] + _untouched(ctx, base, now, touch)
        else:
            st["since"] = st["since"] + diff(base, now)
    st["base"] = now
    st["pending"] = None  # a read from before this mark must not replace it
    if not (a.get("hold") or a.get("keep")):
        st["during"] = []
        st["since"] = []
        _reset_touch(ctx)
    return {"version": st["version"], "tracks": len(st["base"]["tracks"])}


def op_changes(ctx, a):
    st = _state(ctx)
    now = _read(ctx)
    base = _baseline(st, now)
    touch = _touch(ctx)
    if base is None:
        lines = []
    elif touch["wrote"]:  # asked mid-turn (live_context): the assistant's own writes so far aren't the producer's
        lines = _untouched(ctx, base, now, touch)
    else:
        lines = diff(base, now)
    if base is not None:
        _forget_gone(ctx, base, now)
        lines = st["since"] + lines  # kept before an undo changed the set (op_mark hold)
    out = {"baseline": base is not None, "version": st["version"], "during": _capped(list(st["during"]))}
    if a.get("mark", True):
        st["base"] = now
        st["pending"] = None
        st["during"] = []
        st["since"] = []
        _reset_touch(ctx)
        if lines:
            st["version"] += 1
            out["version"] = st["version"]
    else:
        st["seq"] += 1
        st["pending"] = {"id": st["seq"], "read": now, "changed": bool(lines)}
        out["read_id"] = st["seq"]
    out.update(lines=_capped(lines) + (_skipped_line(now) if base is not None else []), count=len(lines))
    return out


def op_accept(ctx, a):
    """The caller used the lines of read `read_id`: that read becomes the baseline (unless a mark or a newer read came),
    the 'during' lines have been said, and the assistant's next turn starts with nothing touched."""
    st = _state(ctx)
    p = st["pending"]
    if p is None or p["id"] != a.get("read_id"):
        return {"accepted": False, "version": st["version"]}
    st["base"] = p["read"]
    st["pending"] = None
    st["during"] = []
    st["since"] = []
    _reset_touch(ctx)
    if p["changed"]:
        st["version"] += 1
    return {"accepted": True, "version": st["version"]}


def op_turn_end(ctx, a):
    """The assistant's turn ended: what changed since the baseline on anything its writes didn't touch is the
    producer's, made while it worked; that is kept for the next message. Then this read becomes the baseline."""
    st = _state(ctx)
    now = _read(ctx)
    base = _baseline(st, now)
    during = []
    if base is not None:
        _forget_gone(ctx, base, now)
        during = _untouched(ctx, base, now, _touch(ctx))
    st["during"] = st["during"] + during
    st["base"] = now
    st["pending"] = None
    _reset_touch(ctx)
    return {"during": _capped(list(st["during"])), "version": st["version"]}


def begin_write(ctx, client, op=None):
    """Before each write op: one from the assistant's MCP server that resolved nothing makes the turn's scope unknown."""
    if client != "audial-live/app" or op in NO_CHANGE_OPS:
        return
    t = ctx.cache.get("mirror_touch")
    if t is None:
        _reset_touch(ctx)
        t = ctx.cache["mirror_touch"]
    if not t["op_touched"]:
        t["all"] = True
    t["op_touched"] = False
    t["wrote"] = True


OPS = {
    "mirror.mark": op_mark,
    "mirror.changes": op_changes,
    "mirror.accept": op_accept,
    "mirror.turn_end": op_turn_end,
}
