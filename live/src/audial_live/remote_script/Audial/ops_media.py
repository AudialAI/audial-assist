"""Audio import, timed playback / recording (the basis of audio export), and waiting on a condition."""
import math
import os

from . import ops_keep
from .dispatch import NOT_YET, OpError, Pending
from .lom import _safe_name, arm_states, clip_of, find_slot, find_track, resolve, restore_arms, walk
from .ops_set import _clip_info, _track_row

AUDIO_EXTS = (".wav", ".aif", ".aiff", ".flac", ".mp3", ".ogg", ".m4a", ".mp4", ".aac", ".alac", ".caf")


def op_audio_import(ctx, a):
    """Put an audio file on a track: in the arrangement at `position` (beats) or into session `slot`.

    warp: true / false / omitted (Live's default). With warp=false the clip plays the raw file at its own speed and
    spans the whole file. `length` (beats, above 0): at least how much of the arrangement it covers; while Assist
    records changes, what it lands on is checked over Live's own measure of the clip (_footprint), or this when longer.
    """
    path = a.get("file")
    if not isinstance(path, str) or not os.path.isabs(path):
        raise OpError("BAD_ARGS", "file must be an absolute path")
    if not os.path.isfile(path):
        raise OpError("NOT_FOUND", "no file at %s" % path)
    if not path.lower().endswith(AUDIO_EXTS):
        raise OpError("BAD_ARGS", "Live can't import %s (use wav, aif, flac, mp3, ogg or m4a)" % os.path.basename(path))
    given = a.get("length")
    if given is not None and (isinstance(given, bool) or not isinstance(given, (int, float)) or not given > 0
                              or math.isinf(given)):
        raise OpError("BAD_ARGS", "length must be a number of beats above 0, got %r" % (given,))
    t = find_track(ctx, a.get("track"))
    if _bool(lambda: t.has_midi_input) or _bool(lambda: t.is_foldable):
        raise OpError("BAD_ARGS", "%r is not an audio track" % _safe_name(t))
    if a.get("slot") is not None:
        slot = find_slot(ctx, {"track": {"$obj": ctx.reg.ref(t)}, "index": a["slot"]})
        if slot.has_clip:
            if not a.get("replace"):
                raise OpError("BAD_ARGS", "slot %s already has a clip (pass replace=true)" % a["slot"])
            ops_keep.check_clip(ctx, slot.clip)
            slot.delete_clip()
        if not hasattr(slot, "create_audio_clip"):
            raise OpError("LIVE_ERROR", "this Live version can't create session audio clips from a file")
        slot.create_audio_clip(path)
        clip = slot.clip
    else:
        if not hasattr(t, "create_audio_clip"):
            raise OpError("LIVE_ERROR", "this Live version can't create arrangement audio clips from a file")
        pos = float(a.get("position", 0.0))
        if ops_keep.at_risk(ctx, t, pos):  # Live trims or removes what the new clip lands on
            span = _footprint(ctx, t, path)
            ops_keep.check_span(ctx, t, pos, pos + max(span, float(given or 0)) if span else None)
        clip = t.create_audio_clip(path, pos)
        if clip is None:
            hits = [c for c in t.arrangement_clips if abs(c.start_time - pos) < 1e-6]
            clip = hits[-1] if hits else None
    if clip is None:
        raise OpError("LIVE_ERROR", "Live did not create the clip")
    warp = a.get("warp")
    if warp is not None:
        clip.warping = bool(warp)
        if not warp:
            _full_length_unwarped(clip)
    if a.get("name") is not None:
        clip.name = str(a["name"])
    if a.get("gain") is not None and not isinstance(a.get("gain"), str):
        clip.gain = float(a["gain"])
    if a.get("looping") is not None:
        clip.looping = bool(a["looping"])
    return _clip_info(ctx, clip)


def _footprint(ctx, t, path):
    """How many beats of `t`'s arrangement Live's insert of `path` covers, measured by Live: the file goes into a free
    Session slot of `t` first and comes out again (the action made it). The clip's length or the file at the set tempo,
    whichever is longer (Live's auto-warp guesses the file's tempo), rounded up to whole bars. None when it can't be
    measured: then every clip after the insert counts (ops_keep.check_span)."""
    slot = next((s for s in _try_list(lambda: t.clip_slots) if not _bool(lambda: s.has_clip)), None)
    if slot is None or not hasattr(slot, "create_audio_clip"):
        return None
    song = ctx.song
    try:
        slot.create_audio_clip(path)
        c = slot.clip
        tempo = float(song.tempo)
        secs = [_num(lambda: float(c.sample_length) / float(c.sample_rate))]
        if _bool(lambda: c.warping):
            beats = [_num(lambda: c.length), _num(lambda: c.loop_end - c.loop_start),
                     _num(lambda: c.end_marker - c.start_marker)]
        else:  # an unwarped clip's markers are in seconds
            beats, secs = [], secs + [_num(lambda: c.end_marker - c.start_marker)]
        beats += [x * tempo / 60.0 for x in secs if x is not None]
        beats = [x for x in beats if x is not None and x > 0]
        if not beats:
            return None
        bar = _num(lambda: song.signature_numerator * 4.0 / song.signature_denominator) or 4.0
        return math.ceil(max(beats) / bar - 1e-6) * bar
    except Exception:
        return None
    finally:
        if _bool(lambda: slot.has_clip):
            try:
                slot.delete_clip()
            except Exception:
                pass


def _num(fn):
    try:
        x = float(fn())
    except Exception:
        return None
    return x if x == x else None


def _try_list(fn):
    try:
        return list(fn())
    except Exception:
        return []


def _full_length_unwarped(clip):
    """An unwarped clip's markers are in seconds; make it span the whole file."""
    try:
        secs = float(clip.sample_length) / float(clip.sample_rate)
    except Exception:
        return
    # Live keeps the auto-warp's whole-bar end after unwarping, so set both ends exactly (in either order:
    # Live refuses a loop end before the end marker or the other way round, depending on the current values).
    for order in (("end_marker", "loop_end"), ("loop_end", "end_marker")):
        for attr in order:
            try:
                setattr(clip, attr, secs)
            except Exception:
                pass
        try:
            if abs(clip.end_marker - secs) < 1e-6 and abs(clip.loop_end - secs) < 1e-6:
                return
        except Exception:
            return


def op_clip_source(ctx, a):
    """What an audio clip plays: file, sample rate, markers. For exporting a clip's audio without playback."""
    c = clip_of(ctx, a.get("clip"))
    if not getattr(c, "is_audio_clip", False):
        raise OpError("BAD_ARGS", "not an audio clip")
    d = _clip_info(ctx, c)
    try:
        song = ctx.song
        d["tempo"] = song.tempo
    except Exception:
        pass
    if d.get("warping") and a.get("sample_times"):
        try:
            d["start_sample"] = c.beat_to_sample_time(c.start_marker)
            d["end_sample"] = c.beat_to_sample_time(c.end_marker)
        except Exception:
            pass
    return d



MARKER_EPS = 1e-4  # beats / seconds: how close a marker Live reports must be to the one asked for


def _markers(c):
    return [(float(m.beat_time), float(m.sample_time)) for m in c.warp_markers]


def _has_marker(c, beat, secs=None):
    return any(abs(b - beat) < MARKER_EPS and (secs is None or abs(t - secs) < MARKER_EPS) for b, t in _markers(c))


def _secs_at(c, beat):
    """Seconds in the file that clip beat `beat` plays now (Live's markers, the shadow marker included, extended
    past the ends with the nearest segment's slope)."""
    pts = sorted(_markers(c))
    if len(pts) < 2:
        raise OpError("LIVE_ERROR", "Live gave fewer than two warp markers for this clip")
    i = 0
    while i < len(pts) - 2 and beat > pts[i + 1][0]:
        i += 1
    (b0, t0), (b1, t1) = pts[i], pts[i + 1]
    return t0 + (beat - b0) * (t1 - t0) / (b1 - b0)


def _file_seconds(c):
    """The clip's file length in seconds (None when Live doesn't say)."""
    try:
        return float(c.sample_length) / float(c.sample_rate)
    except Exception:
        return None


def _add_marker(ctx, c, beat, secs=None):
    """True when a warp marker at `beat` pinned to `secs` is there afterwards (see _add_marker_why)."""
    return _add_marker_why(ctx, c, beat, secs) is None


def _add_marker_why(ctx, c, beat, secs=None):
    """Add a warp marker at `beat` (clip beats) pinned to `secs` (seconds in the file; None = keep the timing).

    Live's Python API takes a WarpMarker; Max's takes a dict. Each form is tried and the markers read back: a try
    that Live ignores, or that lands somewhere else, has whatever it added taken out again. None when the marker is
    there; otherwise why not, in words that tell a marker past the file's end, one at its last sample, one Live
    refused, one it put somewhere else and one it ignored apart (P04)."""
    if secs is None:
        secs = _secs_at(c, beat)
    cls = getattr(getattr(ctx.live, "Clip", None), "WarpMarker", None)
    tries = []
    if cls is not None:
        tries += [lambda: cls(sample_time=secs, beat_time=beat), lambda: cls(secs, beat)]
    tries.append(lambda: {"beat_time": beat, "sample_time": secs})
    refused, form, elsewhere = [], [], []
    for make in tries:
        before = _markers(c)
        try:
            c.add_warp_marker(make())
        except TypeError as e:  # the other API's form
            form.append(str(e))
            continue
        except Exception as e:
            refused.append(str(e) or type(e).__name__)
            continue
        if _has_marker(c, beat, secs):
            return None
        for b, t in _markers(c):  # undo what this try added
            if not any(abs(b - b2) < MARKER_EPS and abs(t - t2) < MARKER_EPS for b2, t2 in before):
                elsewhere.append((b, t))
                try:
                    c.remove_warp_marker(b)
                except Exception:
                    pass
    where = ""
    end = _file_seconds(c)
    if end is not None:
        try:
            sr = float(c.sample_rate)
        except Exception:
            sr = 0.0
        if secs > end + 1e-9:
            where = "it is %s past the file's end (%.6f s); " % (
                "%.2f samples" % ((secs - end) * sr) if sr else "%.6f s" % (secs - end), end)
        elif sr and abs(secs - end) * sr <= 0.5:
            where = "it is at the file's last sample (%.6f s); " % end
    if refused:
        return where + "Live refused it: " + "; ".join(sorted(set(refused)))
    if elsewhere:
        return where + "Live put it at " + ", ".join("%.6f s (beat %g)" % (t, b) for b, t in elsewhere)
    if len(form) == len(tries):  # no form was accepted at all
        return where + "Live refused every form of it: " + "; ".join(sorted(set(form)))
    return where + "Live didn't add it"


def _set_end(c, end):
    """End a clip at `end` (its marker units), whichever of end marker and loop end Live wants changed first.
    None when both took; otherwise why not (Live's words, or where it kept them)."""
    errors = []
    for order in (("end_marker", "loop_end"), ("loop_end", "end_marker")):
        for attr in order:
            try:
                setattr(c, attr, end)
            except Exception as e:
                errors.append("%s: %s" % (attr, e))
        try:
            if abs(c.end_marker - end) < 1e-6 and abs(c.loop_end - end) < 1e-6:
                return None
        except Exception as e:
            return "Live didn't say where the clip ends (%s)" % e
    try:
        kept = "Live kept the end marker at %g and the loop end at %g" % (c.end_marker, c.loop_end)
    except Exception:
        kept = "Live didn't take it"
    return kept + (" (%s)" % "; ".join(sorted(set(errors))) if errors else "")


def op_clip_warp_to(ctx, a):
    """Warp an audio clip to `markers` ([[clip beat, seconds in the file], ...], starting at [0, 0]) and end it at
    `end` (clip beats). Live's markers after the first are removed first (its hidden shadow marker stays).

    Replies with the clip, the markers Live ended up with, and `matched`: whether every marker asked for is there."""
    c = clip_of(ctx, a.get("clip"))
    if not getattr(c, "is_audio_clip", False):
        raise OpError("BAD_ARGS", "not an audio clip")
    want = sorted((float(b), float(t)) for b, t in (a.get("markers") or []))
    if not want or abs(want[0][0]) > 1e-9 or abs(want[0][1]) > 1e-9:
        raise OpError("BAD_ARGS", "markers must start with [0, 0]")
    if not c.warping:
        c.warping = True
    for b, _ in _markers(c)[1:]:
        try:
            c.remove_warp_marker(b)
        except Exception:  # the shadow marker can't be deleted
            pass
    missing, why = [], []
    for b, t in want[1:]:
        reason = _add_marker_why(ctx, c, b, t)
        if reason is not None:
            missing.append([b, t])
            why.append(reason)
    end_why = None
    if a.get("end") is not None:
        end_why = _set_end(c, float(a["end"]))
    d = _clip_info(ctx, c)
    d["warp_markers"] = [{"beat": b, "sample": t} for b, t in _markers(c)]
    d["file_seconds"] = _file_seconds(c)
    d["matched"] = not missing
    if missing:
        d["missing"] = missing
        d["why_missing"] = why
    if a.get("end") is not None:
        d["end_asked"] = float(a["end"])
        d["end_set"] = end_why is None
        if end_why is not None:
            d["end_why"] = end_why
    return d


def op_clip_add_warp_marker(ctx, a):
    """Add one warp marker: `beat` (clip beats), `seconds` (in the file; omit to keep the current timing)."""
    c = clip_of(ctx, a.get("clip"))
    if not getattr(c, "is_audio_clip", False) or not c.warping:
        raise OpError("BAD_ARGS", "warp markers need a warped audio clip")
    beat = a.get("beat")
    if beat is None:
        raise OpError("BAD_ARGS", "add needs beat: the clip beat to pin (seconds, in the file, is optional)")
    secs = a.get("seconds")
    if not _add_marker(ctx, c, float(beat), None if secs is None else float(secs)):
        raise OpError("LIVE_ERROR", "Live didn't add a warp marker at beat %s" % beat)
    return {"warp_markers": [{"beat": b, "sample": t} for b, t in _markers(c)]}

_CMP = {
    ">=": lambda x, y: x >= y, ">": lambda x, y: x > y, "<=": lambda x, y: x <= y, "<": lambda x, y: x < y,
    "==": lambda x, y: x == y, "!=": lambda x, y: x != y,
}


def op_wait_until(ctx, a):
    """Reply when target.prop compares true to value (checked every tick)."""
    target = a.get("target")
    prop = a.get("prop")
    cmp = _CMP.get(a.get("cmp", "=="))
    if cmp is None:
        raise OpError("BAD_ARGS", "cmp must be one of %s" % ", ".join(_CMP))
    value = a.get("value")

    def check(deadline):
        cur = walk(resolve(ctx, target), prop)
        return {"value": cur} if cmp(cur, value) else NOT_YET

    return Pending(check, timeout_s=float(a.get("timeout_s", 30)))


def op_play_range(ctx, a):
    """Play the arrangement from `start` to `end` (beats) and stop; with record=true, Live records meanwhile.

    For sample-accurate recording the caller sets punch in / out to the range first; `preroll` beats of playback
    before `start` let the audio settle.
    """
    song = ctx.song
    start, end = float(a.get("start", 0.0)), float(a.get("end", 0.0))
    if end <= start:
        raise OpError("BAD_ARGS", "end must be after start")
    record = bool(a.get("record"))
    preroll = max(0.0, float(a.get("preroll", 0.0)))
    if not record:
        ops_keep.changes_nothing(ctx)  # playing changes nothing in the set
    else:
        ops_keep.takes_land_where_read(ctx)  # recording makes takes on every armed track
    if song.is_playing:
        song.stop_playing()
    t0 = max(0.0, start - preroll)
    song.current_song_time = t0
    song.continue_playing()
    if record:
        song.record_mode = True
    tempo = float(song.tempo)
    seconds = (end - t0) * 60.0 / tempo
    # Live applies the jump to t0 on its next tick, so until then the position still reads the old place (maybe past
    # `end`). Only judge the end once Live is playing inside the range (or, for a range shorter than a tick, once
    # it has had time to start).
    state = {"started": False, "t_call": ctx.clock()}

    def stop():
        try:
            song.stop_playing()
        finally:
            if record:
                song.record_mode = False

    def check(deadline):
        if getattr(song, "is_counting_in", False):
            return NOT_YET
        pos, playing = song.current_song_time, song.is_playing
        if not state["started"]:
            settled = ctx.clock() - state["t_call"] > 0.25
            if playing and (t0 - 1e-3 <= pos < end or settled):
                state["started"] = True
            elif settled and not playing and ctx.clock() - state["t_call"] > 2.0:
                stop()
                raise OpError("LIVE_ERROR", "Live's transport didn't start (is the audio engine on?)")
            return NOT_YET
        if pos >= end or not playing:
            stop()
            return {"start": start, "end": end, "stopped_at": pos, "seconds": seconds}
        return NOT_YET

    timeout = float(a.get("timeout_s", seconds + 30.0))
    return Pending(check, timeout_s=timeout, on_timeout=stop, hint="the transport never reached the end")


def _bool(fn):
    try:
        return bool(fn())
    except Exception:
        return False


_CONVERSIONS = {
    "audio_to_midi_drums": ("audio_to_midi_clip", "drums"), "audio_to_midi_harmony": ("audio_to_midi_clip", "harmony"),
    "audio_to_midi_melody": ("audio_to_midi_clip", "melody"), "simpler_track": ("create_midi_track_with_simpler", None),
    "slices_to_drum_rack": ("sliced_simpler_to_drum_rack", None),
}


CONVERT_TIMEOUT_S = 150.0
CONVERT_SETTLE_S = 1.0  # after its new track appears, the longest Live takes to put the clip on it
CONVERT_BUSY_S = 600.0  # how long an unfinished conversion blocks the next one


def op_convert(ctx, a):
    """Live 12's Conversions module (Convert Drums/Harmony/Melody to New MIDI Track, Simpler conversions).

    Live converts in the background and adds the new track later, so the reply waits for that track (it is not a
    no-op when Live hasn't finished yet). Live arms the track it makes, which with Exclusive Arm disarms the user's:
    the new track is disarmed here and every other track's arm put back. While a conversion is unfinished, another
    one is refused.
    """
    kind = a.get("kind")
    if kind not in _CONVERSIONS:
        raise OpError("BAD_ARGS", "kind must be one of %s" % ", ".join(_CONVERSIONS))
    conv = getattr(ctx.live, "Conversions", None)
    if conv is None:
        raise OpError("LIVE_ERROR", "this Live version has no Conversions API (needs Live 12)")
    fn_name, mode = _CONVERSIONS[kind]
    fn = getattr(conv, fn_name, None)
    if fn is None:
        raise OpError("LIVE_ERROR", "Live has no %s" % fn_name)
    song = ctx.song
    now = ctx.clock()
    busy = ctx.cache.get("convert")
    if busy is not None:
        if len(song.tracks) > busy["tracks"] or now - busy["at"] > CONVERT_BUSY_S:
            ctx.cache.pop("convert", None)
        else:
            raise OpError("BUSY", "Live is still working on the last conversion (started %d s ago) and hasn't added "
                                  "its track yet. Don't convert again: check the track list for the new track in a "
                                  "moment." % int(now - busy["at"]))
    before = set(ctx.reg.ref(t) for t in song.tracks)
    arms = arm_states(ctx)
    ctx.cache["convert"] = {"tracks": len(before), "at": now}
    try:
        if kind == "slices_to_drum_rack":
            from .lom import device_of
            dev = device_of(ctx, a.get("device"))
            if ops_keep.recording(ctx) is not None:  # Live swaps the Simpler for the rack, on its own track
                ops_keep.refuse("Turning a sliced Simpler into a Drum Rack")
            fn(song, dev)
        else:
            clip = clip_of(ctx, a.get("clip"))
            if mode is None:
                fn(song, clip)
            else:
                enum = getattr(conv, "AudioToMidiType", None)
                value = getattr(enum, mode + "_to_midi", None) if enum is not None else None
                fn(song, clip, value if value is not None else {"drums": 0, "harmony": 1, "melody": 2}[mode])
    except Exception:
        ctx.cache.pop("convert", None)
        raise
    state = {"seen_at": None}
    timeout = float(a.get("timeout_s", CONVERT_TIMEOUT_S))
    settle = float(a.get("settle_s", CONVERT_SETTLE_S))

    def fresh():
        return [t for t in song.tracks if ctx.reg.ref(t) not in before]

    def has_clip(t):
        try:
            if len(t.arrangement_clips):
                return True
        except Exception:
            pass
        try:
            return any(s.has_clip for s in t.clip_slots)
        except Exception:
            return False

    def finish(new):
        ctx.cache.pop("convert", None)
        rows = []
        tracks = list(song.tracks)
        changed = set(restore_arms(ctx, arms, lost_only=True))  # new tracks disarmed, the user's re-armed
        for t in new:
            disarmed = ctx.reg.ref(t) in changed
            i = next((k for k, x in enumerate(tracks) if ctx.reg.ref(x) == ctx.reg.ref(t)), None)
            row = _track_row(ctx, t, i, {}, {"clips"})
            row["disarmed"] = disarmed
            rows.append(row)
        return {"new_tracks": len(new), "tracks": len(tracks), "created": rows}

    def check(deadline):
        new = fresh()
        t = ctx.clock()
        if not new:
            # Slice to Drum Rack can work on the Simpler's own track; nothing else finishes without a new track
            if kind == "slices_to_drum_rack" and t - now >= settle:
                return finish([])
            return NOT_YET
        if state["seen_at"] is None:
            state["seen_at"] = t
        if all(has_clip(x) for x in new) or t - state["seen_at"] >= settle:
            return finish(new)
        return NOT_YET

    return Pending(check, timeout_s=timeout,
                   hint="Live is still converting (a long clip can take a while). Don't convert again: check the "
                        "track list for the new track in a moment.")


def op_takes_wait(ctx, a):
    """Reply once every track has a recorded arrangement clip, none is still recording, and `settle_s` has passed
    since then (Live finishes writing a take after the transport stops; deleting its track sooner is unsafe)."""
    tracks = [find_track(ctx, t) for t in a.get("tracks") or []]
    settle = float(a.get("settle_s", 0.5))
    state = {"ready_at": None}

    def ready():
        for t in tracks:
            clips = list(t.arrangement_clips)
            if not clips or any(_bool(lambda c=c: c.is_recording) for c in clips):
                return False
        return not ctx.song.is_playing

    def check(deadline):
        if not ready():
            state["ready_at"] = None
            return NOT_YET
        now = ctx.clock()
        if state["ready_at"] is None:
            state["ready_at"] = now
        if now - state["ready_at"] < settle:
            return NOT_YET
        return {"takes": [[_clip_info(ctx, c) for c in t.arrangement_clips] for t in tracks]}

    return Pending(check, timeout_s=float(a.get("timeout_s", 15)), hint="Live didn't finish the recording")


OPS = {
    "convert": op_convert,
    "audio.import": op_audio_import,
    "audio.clip_source": op_clip_source,
    "clip.warp_to": op_clip_warp_to,
    "clip.add_warp_marker": op_clip_add_warp_marker,
    "wait.until": op_wait_until,
    "transport.play_range": op_play_range,
    "takes.wait": op_takes_wait,
}
