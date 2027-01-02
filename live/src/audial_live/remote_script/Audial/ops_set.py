"""Fast whole-set and per-object reads, and track / clip structure ops for the Audial Remote Script."""
from . import ops_keep
from .dispatch import NOT_YET, OpError, Pending
from .lom import (
    _index,
    _safe_name,
    clip_of,
    decode,
    device_of,
    encode,
    find_slot,
    find_track,
    param_info,
    props,
    set_param,
    touch,
    touch_all,
)
from .ops_turns import turn_open

WARP_MODES = {"beats": 0, "tones": 1, "texture": 2, "repitch": 3, "complex": 4, "rex": 5, "complex_pro": 6}
WARP_NAMES = {v: k for k, v in WARP_MODES.items()}
LAUNCH_MODES = {"trigger": 0, "gate": 1, "toggle": 2, "repeat": 3}
MONITOR = {"in": 0, "auto": 1, "off": 2}
CROSSFADE = {"a": 0, "none": 1, "b": 2}
SONG_PROPS = (
    "tempo", "signature_numerator", "signature_denominator", "is_playing", "current_song_time", "loop",
    "loop_start", "loop_length", "metronome", "record_mode", "session_record", "arrangement_overdub",
    "punch_in", "punch_out", "song_length", "last_event_time", "can_undo", "can_redo", "root_note", "scale_name",
    "clip_trigger_quantization", "midi_recording_quantization", "groove_amount", "swing_amount", "nudge_down",
    "nudge_up", "back_to_arranger", "session_automation_record", "re_enable_automation_enabled",
    "select_on_launch", "is_counting_in", "count_in_duration", "exclusive_arm", "exclusive_solo",
    "follow_song", "draw_mode", "is_ableton_link_enabled", "tempo_follower_enabled",
)
CLIP_PROPS = (
    "name", "color", "length", "start_time", "end_time", "is_arrangement_clip", "is_midi_clip", "is_audio_clip",
    "looping", "loop_start", "loop_end", "start_marker", "end_marker", "position", "signature_numerator",
    "signature_denominator", "is_playing", "is_recording", "is_triggered", "playing_position", "muted",
    "launch_mode", "launch_quantization", "legato", "velocity_amount", "has_envelopes", "warping", "warp_mode",
    "gain", "gain_display_string", "pitch_coarse", "pitch_fine", "file_path", "sample_length", "sample_rate",
    "ram_mode", "has_groove",
)


def _kind(t):
    try:
        if t.is_foldable:
            return "group"
    except Exception:
        pass
    try:
        if t.has_midi_input:
            return "midi"
    except Exception:
        pass
    return "audio"


def color_hex(c):
    try:
        return "#%06X" % (int(c) & 0xFFFFFF)
    except Exception:
        return None


def parse_color(v):
    if isinstance(v, int) and not isinstance(v, bool):
        return v
    s = str(v).strip().lstrip("#")
    try:
        return int(s, 16)
    except ValueError:
        raise OpError("BAD_ARGS", "colours are '#RRGGBB' or an integer, got %r" % (v,))


def _track_index(song, t):
    for i, x in enumerate(song.tracks):
        if x == t:
            return i
    return None


def _children(song, group):
    return [t for t in song.tracks if _safe_bool(lambda: t.is_grouped) and t.group_track == group]


def _descendants(song, group):
    out = []
    for t in song.tracks:
        g = t
        while _safe_bool(lambda: g.is_grouped):
            g = g.group_track
            if g == group:
                out.append(t)
                break
    return out


def _safe_bool(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def _song_info(ctx):
    song = ctx.song
    d = props(song, SONG_PROPS, ctx.reg)
    try:
        app = ctx.app
        d["live_version"] = "%d.%d.%d" % (app.get_major_version(), app.get_minor_version(), app.get_bugfix_version())
    except Exception:
        pass
    try:
        d["focused_view"] = ctx.app.view.focused_document_view
    except Exception:
        pass
    try:
        sel = song.view.selected_track
        d["selected_track"] = _track_index(song, sel) if sel != song.master_track else "master"
    except Exception:
        pass
    try:
        sc = song.view.selected_scene
        d["selected_scene"] = [i for i, s in enumerate(song.scenes) if s == sc][0]
    except Exception:
        pass
    for key, fn in (("beat_time", lambda: str(song.get_current_beats_song_time())),
                    ("smpte_time", lambda: str(song.get_current_smpte_song_time(0))),
                    ("appointed_device", lambda: _safe_name(song.appointed_device)),
                    ("selected_parameter", lambda: _safe_name(song.view.selected_parameter)),
                    ("detail_clip", lambda: _safe_name(song.view.detail_clip)),
                    ("file_path", lambda: song.file_path if hasattr(song, "file_path") else None),
                    ("scale_intervals", lambda: list(song.scale_intervals)),
                    ("link_start_stop_sync", lambda: bool(song.is_ableton_link_start_stop_sync_enabled))):
        try:
            v = fn()
            if v is not None and v != "":
                d[key] = v
        except Exception:
            pass
    try:
        hs = song.view.highlighted_clip_slot
        for ti, t in enumerate(song.tracks):
            for si, slot in enumerate(t.clip_slots):
                if slot == hs:
                    d["highlighted_slot"] = {"track": ti, "slot": si}
                    raise StopIteration
    except StopIteration:
        pass
    except Exception:
        pass
    return d


def _track_row(ctx, t, i, index_of, inc):
    reg = ctx.reg
    d = {"i": i, "ref": reg.ref(t), "name": _safe_name(t), "kind": _kind(t)}
    if ops_keep.is_kept(t) is not None:
        d["kept"] = True  # deleted by Assist, kept muted so it can be undone (ops_keep)
    try:
        if t.is_grouped:
            d["group"] = index_of.get(reg.ref(t.group_track))
    except Exception:
        pass
    if d["kind"] == "group":
        d["fold"] = _safe_bool(lambda: t.fold_state)
    for key in ("mute", "solo"):
        try:
            d[key] = bool(getattr(t, key))
        except Exception:
            pass
    try:
        if t.can_be_armed:
            d["arm"] = bool(t.arm)
    except Exception:
        pass
    d["color"] = color_hex(getattr(t, "color", None))
    try:
        md = t.mixer_device
        d["vol"] = str(md.volume)
        d["pan"] = str(md.panning)
        if "sends" in inc:
            d["sends"] = [str(s) for s in md.sends]
    except Exception:
        pass
    try:
        d["devices"] = [_safe_name(x) for x in t.devices]
    except Exception:
        pass
    if "clips" in inc:
        try:
            d["session"] = [
                dict({"slot": j, "name": s.clip.name, "length": s.clip.length, "playing": bool(s.clip.is_playing)},
                     **({"muted": True} if _safe_bool(lambda s=s: s.clip.muted) else {}))
                for j, s in enumerate(t.clip_slots) if s.has_clip
            ]
        except Exception:
            pass
        try:  # a deactivated clip gets a fourth item, "muted": it is there but doesn't play
            d["arrangement"] = [[c.start_time, c.end_time, c.name] + (["muted"] if _safe_bool(lambda c=c: c.muted)
                                                                      else []) for c in t.arrangement_clips]
        except Exception:
            pass
    if "routing" in inc:
        d["routing"] = _routing(t)
    if "meters" in inc:
        d.update(props(t, ("output_meter_left", "output_meter_right", "input_meter_left", "input_meter_right"), reg))
    return d


def _routing(t):
    out = {}
    for key in ("input_routing_type", "input_routing_channel", "output_routing_type", "output_routing_channel"):
        try:
            out[key.replace("_routing", "")] = getattr(t, key).display_name
        except Exception:
            pass
    try:
        out["monitoring"] = {0: "in", 1: "auto", 2: "off"}.get(int(t.current_monitoring_state))
    except Exception:
        pass
    return out


METERS_STOPPED = ("Live is stopped: these meter values are not levels (meters show nothing, or the last level "
                  "held, while nothing plays). Measure the audio instead (analyze_audio, or an export).")


def _meters_note(ctx, inc):
    return {"meters_note": METERS_STOPPED} if "meters" in inc and not _safe_bool(lambda: ctx.song.is_playing) else {}


def op_snapshot(ctx, a):
    """The whole set in one read. include: clips, sends, routing, meters, scenes (default on), returns (default on)."""
    inc = set(a.get("include") or [])
    song = ctx.song
    tracks = list(song.tracks)
    index_of = {ctx.reg.ref(t): i for i, t in enumerate(tracks)}
    out = {"song": _song_info(ctx), "tracks": [_track_row(ctx, t, i, index_of, inc) for i, t in enumerate(tracks)]}
    out.update(_meters_note(ctx, inc))
    if a.get("returns", True):
        out["returns"] = [
            dict(_track_row(ctx, t, i, {}, inc), letter=chr(65 + i)) for i, t in enumerate(song.return_tracks)
        ]
    m = song.master_track
    out["master"] = {"ref": ctx.reg.ref(m), "vol": str(m.mixer_device.volume), "devices": [_safe_name(x) for x in m.devices]}
    if a.get("scenes", True):
        scenes = []
        for i, s in enumerate(song.scenes):
            row = {"i": i, "name": _safe_name(s)}
            try:
                if getattr(s, "tempo_enabled", False) or (getattr(s, "tempo", -1) or -1) > 0:
                    row["tempo"] = s.tempo
            except Exception:
                pass
            scenes.append(row)
        out["scenes"] = scenes
    try:
        out["cues"] = [{"name": _safe_name(c), "time": c.time} for c in song.cue_points]
    except Exception:
        pass
    return out


def op_song_info(ctx, a):
    return _song_info(ctx)


def _clip_info(ctx, c):
    d = props(c, CLIP_PROPS, ctx.reg)
    d["ref"] = ctx.reg.ref(c)
    if "color" in d:
        d["color"] = color_hex(d["color"])
    if "warp_mode" in d:
        d["warp_mode"] = WARP_NAMES.get(d["warp_mode"], d["warp_mode"])
    if d.get("is_audio_clip") and d.get("warping") is False:
        d["marker_units"] = "seconds"
    else:
        d["marker_units"] = "beats"
    return d


def op_clip_info(ctx, a):
    c = _clip(ctx, a.get("clip"))
    d = _clip_info(ctx, c)
    if a.get("warp_markers"):
        try:
            d["warp_markers"] = _warp_rows(c)
        except Exception:
            pass
    return d


SHADOW_GAP = 0.03125  # Live lists a hidden "shadow" marker 1/32 beat after the last real one; it can't be deleted


def _warp_rows(c):
    rows = [{"beat": m.beat_time, "sample": m.sample_time} for m in c.warp_markers]
    if len(rows) >= 2 and abs(rows[-1]["beat"] - rows[-2]["beat"] - SHADOW_GAP) < 1e-6:
        rows[-1]["shadow"] = True
    return rows


def _clip(ctx, v):
    return clip_of(ctx, v)


def op_track_info(ctx, a):
    song = ctx.song
    t = find_track(ctx, a.get("track"))
    inc = set(a.get("include") or ["clips", "devices", "mixer", "routing"])
    reg = ctx.reg
    d = {"ref": reg.ref(t), "name": _safe_name(t), "kind": _kind(t), "index": _track_index(song, t)}
    if ops_keep.is_kept(t) is not None:
        d["kept"] = True
    d.update(props(t, ("mute", "solo", "arm", "can_be_armed", "is_foldable", "fold_state", "is_grouped", "is_visible",
                       "has_audio_input", "has_midi_input", "is_frozen", "can_be_frozen", "playing_slot_index",
                       "fired_slot_index", "back_to_arranger", "muted_via_solo", "implicit_arm"), reg))
    d["color"] = color_hex(getattr(t, "color", None))
    try:
        if t.is_grouped:
            d["group"] = {"index": _track_index(song, t.group_track), "name": _safe_name(t.group_track)}
    except Exception:
        pass
    if d.get("is_foldable"):
        d["children"] = [_track_index(song, c) for c in _children(song, t)]
    if "mixer" in inc:
        try:
            md = t.mixer_device
            mix = {"volume": param_info(md.volume), "pan": param_info(md.panning)}
            sends = list(md.sends)
            rts = list(song.return_tracks)
            mix["sends"] = [dict(param_info(s), to=_safe_name(rts[i]) if i < len(rts) else None) for i, s in enumerate(sends)]
            for key in ("crossfade_assign", "panning_mode"):
                if hasattr(md, key):
                    mix[key] = encode(getattr(md, key), reg)
            if hasattr(md, "track_activator"):
                mix["active"] = bool(md.track_activator.value)
            d["mixer"] = mix
        except Exception:
            pass
    if "routing" in inc:
        d["routing"] = _routing(t)
        if a.get("available_routings"):
            for key in ("available_input_routing_types", "available_input_routing_channels",
                        "available_output_routing_types", "available_output_routing_channels"):
                try:
                    d["routing"][key] = [x.display_name for x in getattr(t, key)]
                except Exception:
                    pass
    if "clips" in inc:
        slots = []
        try:
            for j, s in enumerate(t.clip_slots):
                if s.has_clip:
                    c = s.clip
                    slots.append({"slot": j, "ref": reg.ref(c), "name": c.name, "length": c.length,
                                  "playing": bool(c.is_playing), "color": color_hex(c.color)})
        except Exception:
            pass
        d["session_clips"] = slots
        try:
            d["slot_count"] = len(t.clip_slots)
        except Exception:
            pass
        arr = []
        try:
            for j, c in enumerate(t.arrangement_clips):
                row = {"index": j, "ref": reg.ref(c), "name": c.name, "start": c.start_time, "end": c.end_time}
                if getattr(c, "is_audio_clip", False):
                    row["warping"] = bool(c.warping)
                    row["file"] = getattr(c, "file_path", None)
                arr.append(row)
        except Exception:
            pass
        d["arrangement_clips"] = arr
    if "devices" in inc:
        devs = []
        try:
            for j, dv in enumerate(t.devices):
                devs.append(_device_row(ctx, dv, j, params=bool(a.get("params"))))
        except Exception:
            pass
        d["devices"] = devs
    if "meters" in inc:
        d.update(props(t, ("output_meter_left", "output_meter_right", "output_meter_level", "input_meter_left",
                           "input_meter_right", "input_meter_level"), reg))
        d.update(_meters_note(ctx, inc))
    return d


def _device_row(ctx, dv, j, params=False, depth=0):
    reg = ctx.reg
    row = {"index": j, "ref": reg.ref(dv), "name": _safe_name(dv)}
    row.update(props(dv, ("class_name", "class_display_name", "type", "is_active", "can_have_chains",
                          "can_have_drum_pads"), reg))
    if params:
        row["parameters"] = [dict(param_info(p), index=k) for k, p in enumerate(dv.parameters)]
    else:
        try:
            row["parameter_count"] = len(dv.parameters)
        except Exception:
            pass
    if row.get("can_have_chains") and depth < 4:
        try:
            row["chains"] = [
                {"index": k, "name": _safe_name(ch),
                 "devices": [_device_row(ctx, x, n, params=False, depth=depth + 1) for n, x in enumerate(ch.devices)]}
                for k, ch in enumerate(dv.chains)
            ]
        except Exception:
            pass
        row.update(props(dv, ("variation_count", "selected_variation_index", "visible_macro_count",
                              "has_macro_mappings"), reg))
    if row.get("can_have_drum_pads"):
        try:
            row["pads"] = [{"note": int(p.note), "name": _safe_name(p), "chains": len(p.chains)}
                           for p in dv.drum_pads if len(p.chains)]
        except Exception:
            pass
    if hasattr(dv, "presets"):
        try:
            row["presets"] = [str(x) for x in dv.presets]
            row["selected_preset_index"] = int(dv.selected_preset_index)
        except Exception:
            pass
    return row


def op_device_info(ctx, a):
    dev = device_of(ctx, a.get("device"))
    return _device_row(ctx, dev, a.get("index", 0), params=a.get("params", True))


# -- structure ------------------------------------------------------------------------------------------------------
def op_track_create(ctx, a):
    """kind audio|midi|return; index (−1 = end); group (track spec): put it inside that group; name; color."""
    song = ctx.song
    kind = str(a.get("kind", "midi")).lower()
    name, color = a.get("name"), a.get("color")
    if kind == "return":
        song.create_return_track()
        t = list(song.return_tracks)[-1]
        _name_color(t, name, color)
        touch(ctx, t)  # the assistant's own (ops_mirror)
        return {"ref": ctx.reg.ref(t), "return_index": len(song.return_tracks) - 1, "name": _safe_name(t)}
    if kind not in ("audio", "midi"):
        raise OpError("BAD_ARGS", "kind must be audio, midi or return")
    create = song.create_audio_track if kind == "audio" else song.create_midi_track
    group = a.get("group")
    grouped = None
    if group is not None:
        g = find_track(ctx, group)
        if not _safe_bool(lambda: g.is_foldable):
            raise OpError("BAD_ARGS", "%r is not a group track" % _safe_name(g))
        gi = _track_index(song, g)
        try:
            if g.fold_state:
                g.fold_state = 0
        except Exception:
            pass
        kids = _children(song, g)
        at_end = a.get("position", "end") == "end" and kids
        index = (_track_index(song, kids[-1]) + 1) if at_end else gi + 1
        create(index)
        t = song.tracks[index]
        if at_end and not (_safe_bool(lambda: t.is_grouped) and t.group_track == g):
            song.delete_track(index)
            index = _track_index(song, kids[-1])
            create(index)
            t = song.tracks[index]
        grouped = _safe_bool(lambda: t.is_grouped) and t.group_track == g
    else:
        index = a.get("index", -1)
        n = len(song.tracks)
        if not isinstance(index, int) or isinstance(index, bool) or not -1 <= index <= n:
            raise OpError("BAD_ARGS", "index must be -1..%d" % n)
        create(index)
        index = n if index == -1 else index
        t = song.tracks[index]
    _name_color(t, name, color)
    touch(ctx, t)  # the assistant's own (ops_mirror)
    out = {"ref": ctx.reg.ref(t), "index": index, "name": _safe_name(t)}
    if grouped is not None:
        out["grouped"] = grouped
    return out


def _name_color(t, name, color):
    if name is not None:
        t.name = str(name)
    if color is not None:
        t.color = parse_color(color)


def op_track_delete(ctx, a):
    """Delete a track (a group: with its tracks). While Assist records an action, one that was there before it is
    kept instead, muted and marked, so the action's undo can bring it back (ops_keep)."""
    song = ctx.song
    t = find_track(ctx, a.get("track"))
    act = ops_keep.recording(ctx)
    if act is not None and ops_keep.was_there(act, t) and t != song.master_track:  # a return track too
        return ops_keep.keep_track(ctx, act, t)
    ref = ctx.reg.ref(t)
    rts = list(song.return_tracks)
    if t in rts:
        song.delete_return_track(rts.index(t))
        ctx.reg.forget(ref)
        return None
    i = _track_index(song, t)
    if i is None:
        raise OpError("BAD_ARGS", "the master track can't be deleted")
    try:
        song.delete_track(i)
    except RuntimeError as e:
        raise OpError("LIVE_ERROR", "%s (Live refuses to delete the last track in a group: delete the group "
                                    "instead, or add another track first)" % e)
    ctx.reg.forget(ref)  # its id dies with it: a Live object later made at the same address gets a new one
    return None


def _param_list(dv):
    out = []
    for p in dv.parameters:
        try:
            out.append((str(p.name), float(p.value)))
        except Exception:
            pass
    return out


def _compare_devices(orig, copy, prefix=""):
    """How a copy's devices compare with the original's, by position, racks' chains included: a list of differences
    (empty when they match). A parameter Live lists on only one of them is a difference, whatever its value: P05a's
    copy listed ten fewer on a Simpler, and why isn't known."""
    diffs = []
    orig, copy = list(orig), list(copy)
    for k in range(max(len(orig), len(copy))):
        if k >= len(copy):
            diffs.append({"device": prefix + _safe_name(orig[k]), "missing_on_copy": True})
            continue
        if k >= len(orig):
            diffs.append({"device": prefix + _safe_name(copy[k]), "only_on_copy": True})
            continue
        do, dc = orig[k], copy[k]
        path = prefix + _safe_name(do)
        if _safe_name(do) != _safe_name(dc) or getattr(do, "class_name", None) != getattr(dc, "class_name", None):
            diffs.append({"device": path, "copy_is": _safe_name(dc)})
            continue
        po, pc = _param_list(do), _param_list(dc)
        left = [n for n, _ in pc]
        only_o = []
        for n, _ in po:
            if n in left:
                left.remove(n)
            else:
                only_o.append(n)
        right = [n for n, _ in po]
        only_c = []
        for n, _ in pc:
            if n in right:
                right.remove(n)
            else:
                only_c.append(n)
        copies = {}
        for n, v in pc:
            copies.setdefault(n, []).append(v)
        differ = []
        for n, v in po:
            if copies.get(n):
                w = copies[n].pop(0)
                if abs(v - w) > 1e-9:
                    differ.append({"name": n, "original": v, "copy": w})
        d = {"device": path}
        if len(po) != len(pc):
            d["parameters"] = {"original": len(po), "copy": len(pc)}
        if only_o:
            d["only_on_original"] = only_o
        if only_c:
            d["only_on_copy"] = only_c
        if differ or len(d) > 1:
            d["values_differ"] = differ
        if len(d) > 1:
            diffs.append(d)
        co, cc = list(getattr(do, "chains", []) or []), list(getattr(dc, "chains", []) or [])
        for n in range(max(len(co), len(cc))):
            if n >= len(cc) or n >= len(co):
                diffs.append({"device": path, "chains": {"original": len(co), "copy": len(cc)}})
                break
            diffs += _compare_devices(co[n].devices, cc[n].devices, "%s > %s > " % (path, _safe_name(co[n])))
    return diffs


def _clip_count(t):
    n = len(list(getattr(t, "arrangement_clips", []) or []))
    return n + sum(1 for s in t.clip_slots if _safe_bool(lambda: s.has_clip))


def op_track_duplicate(ctx, a):
    """Duplicate a track (a group with its tracks). Replies with the copy and how its devices compare with the
    original's (`devices`: match, differences). clips=false: the copies lose the clips Live copied, in this same step,
    so nothing plays twice even if the work stops here; a clip Live won't delete leaves that copy muted and an error."""
    song = ctx.song
    t = find_track(ctx, a.get("track"))
    i = _track_index(song, t)
    if i is None:
        raise OpError("BAD_ARGS", "only regular tracks can be duplicated")
    kids = _descendants(song, t) if _safe_bool(lambda: t.is_foldable) else []
    song.duplicate_track(i)
    j = i + 1 + len(kids)
    nt = song.tracks[j]
    if a.get("name") is not None:
        nt.name = str(a["name"])
    touch(ctx, nt)
    pairs = [(t, nt)] + [(k, song.tracks[j + 1 + n]) for n, k in enumerate(kids)]
    diffs = []
    for o, c in pairs:
        prefix = "" if o is t else "%s: " % _safe_name(c)
        diffs += _compare_devices(o.devices, c.devices, prefix)
    if a.get("clips") is False:
        stuck = []  # every copy that keeps clips is muted before the error, not only the first
        for _, c in pairs:
            errors = []
            for clip in list(getattr(c, "arrangement_clips", []) or []):
                try:
                    c.delete_clip(clip)
                except Exception as e:
                    errors.append(str(e))
            for slot in c.clip_slots:
                if _safe_bool(lambda: slot.has_clip):
                    try:
                        slot.delete_clip()
                    except Exception as e:
                        errors.append(str(e))
            left = _clip_count(c)
            if left:
                try:
                    c.mute = True
                except Exception:
                    pass
                stuck.append((c, left, "; ".join(sorted(set(errors))) or "it didn't delete them"))
        if len(stuck) == 1 and stuck[0][0] is nt:
            _, left, why = stuck[0]
            raise OpError("LIVE_ERROR", "Made the copy %r (#%d, index %d), but %d of the copy's clips are still on it "
                          "(Live: %s). The copy is muted so nothing plays twice: delete those clips or the copy, then "
                          "unmute it." % (_safe_name(nt), ctx.reg.ref(nt), j, left, why))
        if stuck:
            rows = "; ".join("%r (#%d, index %s): %d clip%s (Live: %s)" % (
                _safe_name(c), ctx.reg.ref(c), _track_index(song, c), left, "" if left == 1 else "s", why)
                for c, left, why in stuck)
            raise OpError("LIVE_ERROR", "Made the copy %r (#%d, index %d), but clips are still on %s. %s muted so "
                          "nothing plays twice: delete those clips or the %s, then unmute %s." % (
                              _safe_name(nt), ctx.reg.ref(nt), j, rows,
                              "That copy is" if len(stuck) == 1 else "Those copies are",
                              "copy" if len(stuck) == 1 else "copies", "it" if len(stuck) == 1 else "them"))
    return {"ref": ctx.reg.ref(nt), "index": j, "name": _safe_name(nt),
            "devices": {"match": not diffs, "differences": diffs}, "clips_on_copy": sum(_clip_count(c) for _, c in pairs)}


_ROUTING_ALIASES = {"master": "main", "main": "master"}  # Live 12 renamed the Master track "Main"


def _routing_pick(options, want, what):
    want_l = str(want).strip().lower()
    opts = list(options)
    names = [want_l] + ([_ROUTING_ALIASES[want_l]] if want_l in _ROUTING_ALIASES else [])
    for n in names:
        for o in opts:
            if o.display_name.lower() == n:
                return o
    for o in opts:
        if want_l in o.display_name.lower():
            return o
    raise OpError("NOT_FOUND", "no %s %r; choices: %s" % (what, want, ", ".join(o.display_name for o in opts)))


def op_track_set(ctx, a):
    """Many track settings in one step. volume / pan / sends take raw values or display text ("-6 dB", "25L")."""
    t = find_track(ctx, a.get("track"))
    p = a.get("props") or {}
    if not isinstance(p, dict) or not p:
        raise OpError("BAD_ARGS", "props must be a non-empty object")
    md = t.mixer_device
    changed, later = set(), []
    for key, v in p.items():
        if key == "name":
            t.name = str(v)
        elif key == "color":
            t.color = parse_color(v)
        elif key in ("mute", "solo", "arm"):
            setattr(t, key, bool(v))
        elif key == "fold":
            t.fold_state = 1 if v else 0
        elif key == "monitoring":
            t.current_monitoring_state = MONITOR[str(v).lower()] if isinstance(v, str) else int(v)
        elif key in ("volume", "pan"):
            param = md.volume if key == "volume" else md.panning
            set_param(param, display=v) if isinstance(v, str) else set_param(param, value=v)
        elif key == "sends":
            sends = list(md.sends)
            for sk, sv in v.items():
                idx = ord(sk.upper()) - 65 if isinstance(sk, str) and len(sk) == 1 and sk.isalpha() else int(sk)
                s = _index(sends, idx, "send")
                set_param(s, display=sv) if isinstance(sv, str) else set_param(s, value=sv)
        elif key == "active":
            md.track_activator.value = 1.0 if v else 0.0
        elif key == "crossfade":
            md.crossfade_assign = CROSSFADE[str(v).lower()]
        elif key == "input":
            t.input_routing_type = _routing_pick(t.available_input_routing_types, v, "input")
            changed.add("input")
        elif key == "output":
            t.output_routing_type = _routing_pick(t.available_output_routing_types, v, "output")
            changed.add("output")
        elif key in ("input_channel", "output_channel"):
            side = key.split("_")[0]
            try:
                _set_channel(t, side, v)
            except OpError:
                if side not in changed:
                    raise
                later.append((side, v))  # Live lists the new type's channels from its next tick
        elif key == "back_to_arranger":
            t.back_to_arranger = bool(v)
        elif key == "collapsed":
            t.view.is_collapsed = bool(v)
        elif key == "implicit_arm":
            t.implicit_arm = bool(v)
        elif key == "panning_mode":
            md.panning_mode = {"stereo": 0, "split": 1}.get(str(v).lower(), v) if isinstance(v, str) else int(v)
        elif key in ("split_left", "split_right"):
            param = md.left_split_stereo if key == "split_left" else md.right_split_stereo
            set_param(param, display=v) if isinstance(v, str) else set_param(param, value=v)
        elif key in ("crossfader", "cue_volume"):
            param = getattr(md, key)
            set_param(param, display=v) if isinstance(v, str) else set_param(param, value=v)
        elif key == "delay":
            if hasattr(t, "delay"):
                t.delay = float(v)
            else:
                raise OpError("LIVE_ERROR", "this Live version exposes no track delay")
        else:
            if not hasattr(t, key):
                raise OpError("BAD_ARGS", "unknown track setting %r" % key)
            setattr(t, key, decode(ctx, v))
    if not later:
        return None

    def check(deadline):
        for side, v in list(later):
            try:
                _set_channel(t, side, v)
                later.remove((side, v))
            except OpError:
                pass
        return None if not later else NOT_YET

    wanted = ", ".join("%s channel %r" % (side, v) for side, v in later)
    return Pending(check, timeout_s=1.5, hint="Live never offered the %s" % wanted)


def _set_channel(t, side, v):
    if side == "input":
        t.input_routing_channel = _routing_pick(t.available_input_routing_channels, v, "input channel")
    else:
        t.output_routing_channel = _routing_pick(t.available_output_routing_channels, v, "output channel")


def _note_specs(ctx, notes):
    from .ops_notes import note_specs
    return note_specs(ctx, notes)


def op_clip_create(ctx, a):
    """A MIDI clip: in a session slot (slot) or the arrangement (start), with optional notes, name, colour, loop."""
    t = find_track(ctx, a.get("track"))
    length = float(a.get("length", 4.0))
    if length <= 0:
        raise OpError("BAD_ARGS", "length must be > 0 beats")
    if not _safe_bool(lambda: t.has_midi_input):
        raise OpError("BAD_ARGS", "%r is not a MIDI track; use audio.import for audio" % _safe_name(t))
    if a.get("slot") is not None:
        slot = find_slot(ctx, {"track": {"$obj": ctx.reg.ref(t)}, "index": a["slot"]})
        if slot.has_clip:
            if not a.get("replace"):
                raise OpError("BAD_ARGS", "slot %s already has a clip (pass replace=true)" % a["slot"])
            ops_keep.check_clip(ctx, slot.clip)
            slot.delete_clip()
        slot.create_clip(length)
        clip = slot.clip
    else:
        start = float(a.get("start", 0.0))
        ops_keep.check_span(ctx, t, start, start + length)  # Live trims or removes what the new clip covers
        if hasattr(t, "create_midi_clip"):
            clip = t.create_midi_clip(start, length)
            if clip is None:
                hits = [c for c in t.arrangement_clips if abs(c.start_time - start) < 1e-6]
                clip = hits[-1] if hits else None
        else:  # older Live: build in a free slot, copy to the arrangement, remove the slot clip
            free = [s for s in t.clip_slots if not s.has_clip]
            if not free:
                raise OpError("LIVE_ERROR", "no free session slot to build the clip in")
            free[0].create_clip(length)
            t.duplicate_clip_to_arrangement(free[0].clip, start)
            free[0].delete_clip()
            hits = [c for c in t.arrangement_clips if abs(c.start_time - start) < 1e-6]
            clip = hits[-1] if hits else None
        if clip is None:
            raise OpError("LIVE_ERROR", "Live did not create the clip")
    _clip_set(ctx, clip, {k: a[k] for k in ("name", "color", "looping", "loop_start", "loop_end") if k in a})
    if a.get("notes"):
        clip.add_new_notes(tuple(_note_specs(ctx, a["notes"])))
    return _clip_info(ctx, clip)


def op_clip_delete(ctx, a):
    c = _clip(ctx, a.get("clip"))
    ops_keep.check_clip(ctx, c)  # while Assist records: only what its undo can rebuild exactly
    if getattr(c, "is_arrangement_clip", False):
        track = c.canonical_parent if hasattr(c, "canonical_parent") else find_track(ctx, a["clip"]["track"])
        track.delete_clip(c)
    else:
        c.canonical_parent.delete_clip()
    return None


def op_clip_duplicate(ctx, a):
    """to: {"slot": i, "track"?: t} (session) or {"arrangement": beat, "track"?: t}."""
    c = _clip(ctx, a.get("clip"))
    to = a.get("to") or {}
    if "arrangement" in to:
        if "track" in to:
            tt = find_track(ctx, to["track"])
        elif getattr(c, "is_arrangement_clip", False):
            tt = c.canonical_parent
        else:
            tt = c.canonical_parent.canonical_parent
        beat = float(to["arrangement"])
        ops_keep.check_span(ctx, tt, beat, beat + c.length, but=c)  # Live trims or removes what it lands on
        tt.duplicate_clip_to_arrangement(c, beat)
        hits = [x for x in tt.arrangement_clips if abs(x.start_time - beat) < 1e-6]
        return _clip_info(ctx, hits[-1]) if hits else None
    if "slot" in to:
        if getattr(c, "is_arrangement_clip", False):
            raise OpError("BAD_ARGS", "Live can't copy an arrangement clip into a session slot")
        src_slot = c.canonical_parent
        tt = find_track(ctx, to["track"]) if "track" in to else src_slot.canonical_parent
        dst = _index(tt.clip_slots, int(to["slot"]), "clip slot")
        if dst.has_clip:
            ops_keep.check_clip(ctx, dst.clip)  # it replaces the clip there
        src_slot.duplicate_clip_to(dst)
        return _clip_info(ctx, dst.clip)
    raise OpError("BAD_ARGS", "to needs slot or arrangement")


def _clip_set(ctx, c, p):
    if "loop_start" in p and "loop_end" in p:
        new_s, new_e = float(p["loop_start"]), float(p["loop_end"])
        if new_s >= new_e:
            raise OpError("BAD_ARGS", "loop_start must be before loop_end")
        if new_s >= c.loop_end:
            c.loop_end = new_e
            c.loop_start = new_s
        else:
            c.loop_start = new_s
            c.loop_end = new_e
        p = {k: v for k, v in p.items() if k not in ("loop_start", "loop_end")}
    if "start_marker" in p and "end_marker" in p:
        new_s, new_e = float(p["start_marker"]), float(p["end_marker"])
        if new_s >= c.end_marker:
            c.end_marker = new_e
            c.start_marker = new_s
        else:
            c.start_marker = new_s
            c.end_marker = new_e
        p = {k: v for k, v in p.items() if k not in ("start_marker", "end_marker")}
    for key, v in p.items():
        if key == "color":
            c.color = parse_color(v)
        elif key == "warp_mode":
            c.warp_mode = WARP_MODES[str(v).lower()] if isinstance(v, str) else int(v)
        elif key == "launch_mode":
            c.launch_mode = LAUNCH_MODES[str(v).lower()] if isinstance(v, str) else int(v)
        elif key == "gain" and isinstance(v, str):
            _set_gain_display(c, v)
        elif key == "pitch":
            c.pitch_coarse = int(v)
        elif key in ("grid_quantization", "grid_is_triplet"):
            setattr(c.view, key, decode(ctx, v))
        else:
            if not hasattr(c, key):
                raise OpError("BAD_ARGS", "unknown clip setting %r" % key)
            setattr(c, key, decode(ctx, v))


def _set_gain_display(c, text):
    from .lom import display_number
    want = display_number(text)
    lo, hi = 0.0, 1.0
    for _ in range(40):
        mid = (lo + hi) / 2
        c.gain = mid
        got = display_number(c.gain_display_string)
        if got is None:
            break
        if got < want:
            lo = mid
        else:
            hi = mid
    c.gain = (lo + hi) / 2


def op_clip_set(ctx, a):
    c = _clip(ctx, a.get("clip"))
    p = a.get("props") or {}
    if not isinstance(p, dict) or not p:
        raise OpError("BAD_ARGS", "props must be a non-empty object")
    _clip_set(ctx, c, dict(p))
    return _clip_info(ctx, c) if a.get("return_info") else None


def _device_parent(ctx, dev):
    parent = getattr(dev, "canonical_parent", None)
    if parent is not None and hasattr(parent, "devices"):
        return parent
    song = ctx.song
    for t in list(song.tracks) + list(song.return_tracks) + [song.master_track]:
        if dev in list(t.devices):
            return t
    raise OpError("NOT_FOUND", "can't find the device's track or chain")


def op_device_delete(ctx, a):
    dev = device_of(ctx, a.get("device"))
    act = ops_keep.recording(ctx)
    if act is not None and ops_keep.keep_device(ctx, act, dev):  # kept switched off, so its undo can bring it back
        return None
    parent = _device_parent(ctx, dev)
    idx = [i for i, d in enumerate(parent.devices) if d == dev][0]
    parent.delete_device(idx)
    return None


def op_device_toggle(ctx, a):
    dev = device_of(ctx, a.get("device"))
    on = dev.parameters[0]
    state = a.get("state", "toggle")
    v = 1.0 if state == "on" else 0.0 if state == "off" else (0.0 if on.value else 1.0)
    on.value = v
    return {"on": bool(v), "name": _safe_name(dev)}


def op_chain_set(ctx, a):
    rack = device_of(ctx, a.get("device"))
    chain = _index(rack.chains, int(a.get("chain", 0)), "chain")
    for key, v in (a.get("props") or {}).items():
        if key in ("volume", "pan"):
            p = chain.mixer_device.volume if key == "volume" else chain.mixer_device.panning
            set_param(p, display=v) if isinstance(v, str) else set_param(p, value=v)
        elif key == "color":
            chain.color = parse_color(v)
        elif key in ("name", "mute", "solo"):
            setattr(chain, key, v)
        else:
            if not hasattr(chain, key):
                raise OpError("BAD_ARGS", "unknown chain setting %r" % key)
            setattr(chain, key, decode(ctx, v))
    return None


# -- arrangement time edits -----------------------------------------------------------------------------------------
# Live's API has no "delete / duplicate / insert time" (Live 12.4), so these move arrangement clips themselves: a clip
# moves by copying it to the new place and deleting the original. Live overwrites whatever a pasted clip lands on,
# so every move first parks the clips beyond the end of the set, then puts them in their final places.
_EPS = 1e-6


def _arr_tracks(song):
    return [t for t in song.tracks if not getattr(t, "is_foldable", False)]


def _paste(track, clip, beat):
    new = track.duplicate_clip_to_arrangement(clip, beat)
    if new is None:
        hits = [x for x in track.arrangement_clips if abs(x.start_time - beat) < _EPS]
        new = hits[-1] if hits else None
    return new


def _move_many(song, moves):
    """moves: [(track, clip, new_start)]. Returns the clips at their new places, in the same order."""
    if not moves:
        return []
    last = 0.0
    for t in _arr_tracks(song):
        for c in t.arrangement_clips:
            last = max(last, c.end_time)
    span = max(abs(new - c.start_time) for _t, c, new in moves)
    off = last + span + 16.0 - min(c.start_time for _t, c, _n in moves)
    parked = []
    for t, c, new in moves:
        p = _paste(t, c, c.start_time + off)
        t.delete_clip(c)
        parked.append((t, p, new))
    out = []
    for t, p, new in parked:
        q = _paste(t, p, new)
        t.delete_clip(p)
        out.append(q)
    return out


def _undo_step(ctx, fn):
    if turn_open(ctx):
        return fn()
    song = ctx.song
    began = False
    try:
        song.begin_undo_step()
        began = True
    except Exception:
        pass
    try:
        return fn()
    finally:
        if began:
            try:
                song.end_undo_step()
            except Exception:
                pass


def op_arrangement_time(ctx, a):
    """action delete | duplicate | insert_silence over [start, start + length) beats, on every track."""
    song = ctx.song
    action = a.get("action")
    if action not in ("delete", "duplicate", "insert_silence"):
        raise OpError("BAD_ARGS", "action must be delete, duplicate or insert_silence")
    start, length = float(a.get("start", 0.0)), float(a.get("length", 0.0))
    if length <= 0 or start < 0:
        raise OpError("BAD_ARGS", "need start >= 0 and length > 0 (beats)")
    end = start + length
    cuts = [start] if action == "insert_silence" else [start, end]
    crossing = []
    for t in _arr_tracks(song):
        for c in t.arrangement_clips:
            for x in cuts:
                if c.start_time < x - _EPS and c.end_time > x + _EPS:
                    crossing.append({"track": _safe_name(t), "clip": _safe_name(c), "start": c.start_time,
                                     "end": c.end_time, "edit_point": x})
    if crossing:
        raise OpError("BAD_ARGS", "%d clip(s) cross an edit point; Live's API can't split clips, so pick edit points "
                      "between clips (or split them in Live first)" % len(crossing), data={"clips": crossing[:25]})
    touch_all(ctx)  # it moves clips on every track
    if action == "delete":
        for t in _arr_tracks(song):
            for c in list(t.arrangement_clips):
                if c.start_time >= start - _EPS and c.end_time <= end + _EPS:
                    ops_keep.check_clip(ctx, c)

    def run():
        moves, copies, deleted = [], [], 0
        for t in _arr_tracks(song):
            for c in list(t.arrangement_clips):
                s = c.start_time
                if action == "delete":
                    if s >= start - _EPS and c.end_time <= end + _EPS:
                        t.delete_clip(c)
                        deleted += 1
                    elif s >= end - _EPS:
                        moves.append((t, c, s - length))
                elif action == "insert_silence":
                    if s >= start - _EPS:
                        moves.append((t, c, s + length))
                else:
                    if s >= end - _EPS:
                        moves.append((t, c, s + length))
                    elif s >= start - _EPS:
                        copies.append((t, c, s + length))
        _move_many(song, moves)
        for t, c, new in copies:
            _paste(t, c, new)
        return {"action": action, "start": start, "length": length, "moved": len(moves), "copied": len(copies),
                "deleted": deleted, "note": "track automation and locators stay where they are"}

    return _undo_step(ctx, run)


def op_clip_move(ctx, a):
    """Move an arrangement clip to `to` (beats) on its track, or onto another track of the same kind."""
    c = _clip(ctx, a.get("clip"))
    if not getattr(c, "is_arrangement_clip", False):
        raise OpError("BAD_ARGS", "only arrangement clips move; use clip.duplicate for session clips")
    t = c.canonical_parent
    dest = find_track(ctx, a["track"]) if a.get("track") is not None else t
    to = float(a.get("to", 0.0))
    if to < 0:
        raise OpError("BAD_ARGS", "to must be >= 0")
    ops_keep.check_span(ctx, dest, to, to + (c.end_time - c.start_time), but=c)

    def run():
        if dest is t:
            return _move_many(ctx.song, [(t, c, to)])[0]
        n = _paste(dest, c, to)
        t.delete_clip(c)
        return n

    new = _undo_step(ctx, run)
    return _clip_info(ctx, new) if new is not None else None


def _cue_times(song):
    return [float(q.time) for q in song.cue_points]


def _cue_at(song, time):
    hits = [q for q in song.cue_points if abs(float(q.time) - time) < _EPS]
    return hits[0] if hits else None


def _cue_time(a, key="time"):
    t = a.get(key)
    if isinstance(t, bool) or not isinstance(t, (int, float)) or not 0 <= t < float("inf"):
        raise OpError("BAD_ARGS", "%s must be a number of beats, 0 or more" % key)
    return float(t)


def _back_to(a):
    return None if a.get("back_to") is None else _cue_time(a, "back_to")


# Live puts a new locator on the Arrangement's grid line nearest the playhead, and how far apart those lines are
# depends on the zoom: at Live's default zoom beat 30 becomes 32. Zoomed in this far the grid is finer than the
# 1e-6 beat a locator is checked to, so it lands where it is asked for; the zoom goes back after, step for step.
ZOOM_STEPS = 40
_ZOOM_IN, _ZOOM_OUT = 3, 2  # NavDirection right / left: the Arrangement zooms in / out in time


def _zoom_in(ctx):
    """How many steps the Arrangement zoomed in (0 when Live wouldn't)."""
    n = 0
    try:
        view = ctx.app.view
        for _ in range(ZOOM_STEPS):
            view.zoom_view(_ZOOM_IN, "Arranger", False)
            n += 1
    except Exception:
        pass
    return n


def _zoom_out(ctx, n):
    try:
        view = ctx.app.view
        for _ in range(n):
            view.zoom_view(_ZOOM_OUT, "Arranger", False)
    except Exception:
        pass


def _at_playhead(ctx, time, back_to, fn, does):
    """Live adds or removes a locator where the playhead is, so the playhead goes to beat `time` (Live moves it on its
    next tick), fn runs there, and the playhead goes back to beat `back_to` (where it is now when None): also when fn
    fails or the playhead never gets there. A caller adding several locators passes where the playhead was before
    the first, so a move Live hasn't made yet is never taken for where it was."""
    song = ctx.song
    if song.is_playing:
        raise OpError("BAD_ARGS", "Live is playing: stop it first (Live %s a locator where the playhead is)" % does)
    touch(ctx, song)  # locators are the song's
    was = song.current_song_time if back_to is None else back_to
    zoomed = _zoom_in(ctx)
    song.current_song_time = time

    def back():
        song.current_song_time = was
        _zoom_out(ctx, zoomed)

    def check(deadline):
        if abs(float(song.current_song_time) - time) > _EPS:
            return NOT_YET
        try:
            return fn()
        finally:
            back()
    return Pending(check, timeout_s=2.0, hint="Live didn't move the playhead to beat %g" % time, on_timeout=back)


def op_cue_add(ctx, a):
    """A locator named `name` at beat `time`. One already at that time is left as it is: the reply is that one, with
    added false. Live must be stopped. back_to: the beat the playhead goes back to after (default: where it is)."""
    song = ctx.song
    time, name, back_to = _cue_time(a), a.get("name"), _back_to(a)

    def reply(q, added):
        return {"added": added, "name": _safe_name(q), "time": float(q.time)}

    def add():
        there = _cue_at(song, time)
        if there is not None:  # made meanwhile: Live's toggle would remove it
            return reply(there, False)
        had = set(_cue_times(song))
        song.set_or_delete_cue()
        q = _cue_at(song, time)
        if q is None:
            now = set(_cue_times(song))
            moved = sorted(now - had)
            gone = sorted(had - now)
            raise OpError("LIVE_ERROR", "Live didn't add a locator at beat %g%s%s" % (
                time, "; it put one at beat %g instead: delete it" % moved[0] if moved else "",
                "; it removed the one at beat %g instead" % gone[0] if gone else ""))
        if name is not None:
            q.name = str(name)
        return reply(q, True)
    there = _cue_at(song, time)
    if there is not None:
        ops_keep.changes_nothing(ctx)
        return reply(there, False)
    return _at_playhead(ctx, time, back_to, add, "adds")


def op_cue_delete(ctx, a):
    """Remove the locator at beat `time` (deleted false when there is none). Live must be stopped. back_to: as for
    cue.add."""
    song = ctx.song
    time, back_to = _cue_time(a), _back_to(a)

    def remove():
        if _cue_at(song, time) is None:
            return {"deleted": False}
        song.set_or_delete_cue()
        if _cue_at(song, time) is not None:
            raise OpError("LIVE_ERROR", "Live didn't remove the locator at beat %g" % time)
        return {"deleted": True}
    if _cue_at(song, time) is None:
        ops_keep.changes_nothing(ctx)
        return {"deleted": False}
    return _at_playhead(ctx, time, back_to, remove, "removes")


OPS = {
    "device.delete": op_device_delete,
    "device.toggle": op_device_toggle,
    "chain.set": op_chain_set,
    "set.snapshot": op_snapshot,
    "song.info": op_song_info,
    "track.info": op_track_info,
    "track.create": op_track_create,
    "track.delete": op_track_delete,
    "track.duplicate": op_track_duplicate,
    "track.set": op_track_set,
    "clip.info": op_clip_info,
    "clip.create": op_clip_create,
    "clip.delete": op_clip_delete,
    "clip.duplicate": op_clip_duplicate,
    "clip.set": op_clip_set,
    "clip.move": op_clip_move,
    "arrangement.time": op_arrangement_time,
    "cue.add": op_cue_add,
    "cue.delete": op_cue_delete,
    "device.info": op_device_info,
}
