"""Audio import, timed playback / recording (the basis of audio export), and waiting on a condition."""
import os

from .dispatch import NOT_YET, OpError, Pending
from .lom import _safe_name, clip_of, find_slot, find_track, resolve, walk
from .ops_set import _clip_info

AUDIO_EXTS = (".wav", ".aif", ".aiff", ".flac", ".mp3", ".ogg", ".m4a", ".mp4", ".aac", ".alac", ".caf")


def op_audio_import(ctx, a):
    """Put an audio file on a track: in the arrangement at `position` (beats) or into session `slot`.

    warp: true / false / omitted (Live's default). With warp=false the clip plays the raw file at its own speed and
    spans the whole file.
    """
    path = a.get("file")
    if not isinstance(path, str) or not os.path.isabs(path):
        raise OpError("BAD_ARGS", "file must be an absolute path")
    if not os.path.isfile(path):
        raise OpError("NOT_FOUND", "no file at %s" % path)
    if not path.lower().endswith(AUDIO_EXTS):
        raise OpError("BAD_ARGS", "Live can't import %s (use wav, aif, flac, mp3, ogg or m4a)" % os.path.basename(path))
    t = find_track(ctx, a.get("track"))
    if _bool(lambda: t.has_midi_input) or _bool(lambda: t.is_foldable):
        raise OpError("BAD_ARGS", "%r is not an audio track" % _safe_name(t))
    if a.get("slot") is not None:
        slot = find_slot(ctx, {"track": {"$obj": ctx.reg.ref(t)}, "index": a["slot"]})
        if slot.has_clip:
            if not a.get("replace"):
                raise OpError("BAD_ARGS", "slot %s already has a clip (pass replace=true)" % a["slot"])
            slot.delete_clip()
        if not hasattr(slot, "create_audio_clip"):
            raise OpError("LIVE_ERROR", "this Live version can't create session audio clips from a file")
        slot.create_audio_clip(path)
        clip = slot.clip
    else:
        if not hasattr(t, "create_audio_clip"):
            raise OpError("LIVE_ERROR", "this Live version can't create arrangement audio clips from a file")
        pos = float(a.get("position", 0.0))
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


def op_convert(ctx, a):
    """Live 12's Conversions module (Convert Drums/Harmony/Melody to New MIDI Track, Simpler conversions)."""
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
    before = len(song.tracks)
    if kind == "slices_to_drum_rack":
        from .lom import device_of
        fn(song, device_of(ctx, a.get("device")))
    else:
        clip = clip_of(ctx, a.get("clip"))
        if mode is None:
            fn(song, clip)
        else:
            enum = getattr(conv, "AudioToMidiType", None)
            value = getattr(enum, mode + "_to_midi", None) if enum is not None else None
            fn(song, clip, value if value is not None else {"drums": 0, "harmony": 1, "melody": 2}[mode])
    return {"new_tracks": len(song.tracks) - before, "tracks": len(song.tracks)}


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
    "wait.until": op_wait_until,
    "transport.play_range": op_play_range,
    "takes.wait": op_takes_wait,
}
