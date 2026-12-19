"""Import and export: audio files onto tracks, MIDI files in and out, audio export (real-time bounce) and clip export."""
from __future__ import annotations

import math
import time
from pathlib import Path
from typing import Annotated, Any, Literal

import anyio
from mcp.server.mcpserver import Context
from pydantic import Field

from audial_live import audio_io, placement
from audial_live.client import LiveError
from audial_live.midi_io import MidiTrack, read_midi, write_midi
from audial_live.tools._common import WRITE, Bar, Beat, ClipRef, TrackRef, drop_none, guarded
from audial_live.tools.tracks import track_steps

EXPORT_PREFIX = "Audial export"
ROUTING_SETTLE_S = 0.5  # after setting up the recorders, before playing
TAKE_SETTLE_S = 0.5  # after the takes are complete, before removing their tracks


def _check_files(files: list[str]) -> list[Path]:
    out = []
    for f in files:
        p = Path(f).expanduser()
        if not p.is_absolute():
            raise LiveError("BAD_ARGS", f"use absolute paths ({f})")
        if not p.is_file():
            raise LiveError("NOT_FOUND", f"no file at {p}")
        if p.suffix.lower() not in audio_io.IMPORTABLE:
            raise LiveError("BAD_ARGS", f"Live can't import {p.name}")
        out.append(p)
    return out


def _clip_song_notes(info: dict, notes: list[dict]) -> list[dict]:
    """Notes of an arrangement clip at song positions (beats), unrolling loops as Live plays them."""
    start, end = info["start_time"], info["end_time"]
    sm = info.get("start_marker", 0.0)
    out = []
    if not info.get("looping"):
        for n in notes:
            if sm <= n["start"] < info.get("end_marker", math.inf):
                t = start + n["start"] - sm
                if t < end:
                    out.append(dict(n, start=t, duration=min(n["duration"], end - t)))
        return out
    ls, le = info["loop_start"], info["loop_end"]
    span = le - ls
    if span <= 0:
        return out
    # first pass plays from the start marker to the loop end, then the loop repeats
    for n in notes:
        if sm <= n["start"] < le:
            t = start + n["start"] - sm
            if t < end:
                out.append(dict(n, start=t, duration=min(n["duration"], end - t)))
    first_loop = start + (le - sm)
    k = 0
    while first_loop + k * span < end:
        base = first_loop + k * span
        for n in notes:
            if ls <= n["start"] < le:
                t = base + n["start"] - ls
                if t < end:
                    out.append(dict(n, start=t, duration=min(n["duration"], end - t)))
        k += 1
    return out


def register(mcp, live):
    @mcp.tool(title="Import audio files", annotations=WRITE)
    @guarded
    def import_audio(
        files: Annotated[list[str], Field(description="Absolute paths (wav, aif, flac, mp3, ogg, m4a)")],
        track: Annotated[TrackRef | None, Field(description="Put every file on this audio track (back to back); "
                                                              "omit to make one new track per file")] = None,
        bar: Bar = None,
        beat: Beat = None,
        warp: Annotated[bool, Field(description="false = raw audio at its own speed (default); true = Live warps "
                                                 "it to the set tempo")] = False,
        gap_bars: Annotated[float, Field(ge=0, description="Space between files on one track")] = 1.0,
        slot: Annotated[int | None, Field(description="Session slot instead of the arrangement")] = None,
        group: Annotated[str | None, Field(description="Put the new tracks in a new group with this name")] = None,
        end_bar: Annotated[float | None, Field(description="Song bar where the clip stops (one file)")] = None,
        end_beat: Beat = None,
        like_clip: Annotated[ClipRef | None, Field(description=(
            "An arrangement audio clip this file was made from (e.g. its stem): the new clip plays the same moment "
            "at every beat, following that clip's warp. bar / end_bar default to its start and end"))] = None,
        from_seconds: Annotated[float | None, Field(ge=0, description="Start this far into the file")] = None,
    ) -> dict:
        """Put audio files onto tracks — new tracks (named after the files) or one existing track — in the
        arrangement at a bar, or into a session slot. Unwarped by default: the clips span the whole file.

        With end_bar, like_clip or from_seconds: places just that part of one file (cut to a WAV beside it) and
        reads back where it landed; a clip that didn't land as asked is muted, with a `warning`."""
        L = live()
        paths = _check_files(files)
        if like_clip is not None or end_bar is not None or end_beat is not None or from_seconds is not None:
            if len(paths) != 1 or slot is not None or group:
                raise LiveError("BAD_ARGS", "end_bar, like_clip and from_seconds place one file in the arrangement "
                                            "(no slot or group)")
            return _place_span(L, paths[0], track, bar, beat, end_bar, end_beat, like_clip, from_seconds, warp)
        start = L.to_beats(bar, beat, 0.0)
        tempo = L.song()["tempo"]
        bpb = L.beats_per_bar()
        if track is not None:
            steps, pos = [], start
            for i, p in enumerate(paths):
                args = {"track": track, "file": str(p), "warp": warp}
                if slot is not None:
                    args["slot"] = slot + i
                else:
                    args["position"] = pos
                steps.append({"id": f"a{i}", "op": "audio.import", "args": args})
                secs = audio_io.info(p)["seconds"] or 0.0
                pos += math.ceil(secs * tempo / 60.0 / bpb) * bpb + gap_bars * bpb
            res = L.batch(steps, timeout_s=120)["steps"]
            return {"clips": [_brief(L, res[f"a{i}"]) for i in range(len(paths))]}
        specs = []
        for p in paths:
            a = {"file": str(p), "warp": warp}
            if slot is not None:
                a["slot"] = slot
            else:
                a["beat"] = start
            specs.append({"kind": "audio", "name": p.stem, "audio": a})
        if group:
            from audial_live.tools.groups import make_group_impl
            out = make_group_impl(L, group, specs, None, None)
            return {"group": out["group"], "tracks": out["tracks"]}
        steps = []
        for i, s in enumerate(specs):
            steps += track_steps(L, s, f"t{i}")
        res = L.batch(steps, timeout_s=120)["steps"]
        return {"tracks": [res[f"t{i}"] for i in range(len(specs))],
                "clips": [_brief(L, res[f"a:t{i}:0"]) for i in range(len(specs))]}

    @mcp.tool(title="Import a MIDI file", annotations=WRITE)
    @guarded
    def import_midi(
        file: Annotated[str, Field(description="Absolute path to a .mid file")],
        track: Annotated[TrackRef | None, Field(description="Merge everything into one clip on this MIDI track; omit "
                                                              "to create one track per MIDI track/channel")] = None,
        bar: Bar = None,
        beat: Beat = None,
        timing: Annotated[Literal["beats", "seconds"], Field(description="beats: the file's beat grid becomes Live's "
                                                                          "(normal); seconds: keep real time positions "
                                                                          "at Live's tempo")] = "beats",
        set_tempo: Annotated[bool, Field(description="Set Live's tempo to the file's first tempo first")] = False,
        instrument: Annotated[str | None, Field(description="Device or preset to load on each new track, e.g. "
                                                             "'Operator' or an absolute .vstpreset path")] = None,
        drum_instrument: Annotated[str | None, Field(description="For channel-10 (drum) tracks, e.g. 'Drum Rack' "
                                                                  "or a kit name")] = None,
        slot: Annotated[int | None, Field(description="Session slot instead of the arrangement")] = None,
    ) -> dict:
        """Import a Standard MIDI File: notes, velocities and lengths, onto new MIDI tracks or one existing track."""
        L = live()
        p = Path(file).expanduser()
        if not p.is_file():
            raise LiveError("NOT_FOUND", f"no file at {p}")
        probe = read_midi(p)
        if set_tempo and probe.tempos:
            L.call("lom.set", target="song", props={"tempo": round(probe.first_bpm, 3)})
        mf = read_midi(p, timing=timing, live_tempo=L.song(True)["tempo"] if timing == "seconds" else None,
                       split_channels=track is None)
        if not mf.tracks:
            raise LiveError("BAD_ARGS", "the file has no notes")
        pos = L.to_beats(bar, beat, 0.0)
        place = {"slot": slot} if slot is not None else {"beat": pos}
        if track is not None:
            notes = [n for t in mf.tracks for n in t.notes]
            spec_midi = dict(place, notes=notes, name=p.stem)
            from audial_live.tools.content import midi_notes_from
            notes, length = midi_notes_from(spec_midi, L)
            args = {"track": track, "length": length, "notes": notes, "name": p.stem}
            args.update({"slot": slot} if slot is not None else {"start": pos})
            info = L.call("clip.create", **args)
            return {"clip": _brief(L, info), "notes": len(notes)}
        steps = []
        for i, t in enumerate(mf.tracks):
            spec: dict[str, Any] = {"kind": "midi", "name": t.name, "midi": dict(place, notes=t.notes, name=t.name)}
            inst = drum_instrument if t.is_drums and drum_instrument else instrument
            if inst:
                spec["devices"] = [{"preset": inst} if inst.startswith("/") else inst]
            steps += track_steps(L, spec, f"t{i}")
        res = L.batch(steps, timeout_s=180)["steps"]
        return {"tracks": [{"track": res[f"t{i}"], "notes": len(t.notes), "drums": t.is_drums}
                           for i, t in enumerate(mf.tracks)], "timing": timing,
                "file_tempo": round(probe.first_bpm, 3), "live_tempo": L.song(True)["tempo"]}

    @mcp.tool(title="Export MIDI", annotations=WRITE)
    @guarded
    def export_midi(
        file: Annotated[str, Field(description="Absolute path for the .mid file")],
        clips: Annotated[list[dict[str, Any]] | None, Field(description="Clip specs; each becomes one MIDI track")] = None,
        tracks: Annotated[list[int | str] | None, Field(description="Export these tracks' arrangement clips (loops "
                                                                      "unrolled, song positions kept)")] = None,
        start_bar: Bar = None,
        end_bar: Bar = None,
    ) -> dict:
        """Write MIDI clips — or whole tracks' arrangements over a bar range — to a Standard MIDI File, with the
        set's tempo and time signature."""
        L = live()
        song = L.song(True)
        out_tracks: list[MidiTrack] = []
        if clips:
            reqs = []
            for c in clips:
                spec = L.clip_spec(c)
                reqs += [("clip.info", {"clip": spec}), ("notes.get", {"clip": spec})]
            res = L.many(reqs)
            for i in range(len(clips)):
                info, notes = res[2 * i], res[2 * i + 1]["notes"]
                base = info["loop_start"] if info.get("looping") else info.get("start_marker", 0.0)
                ns = [dict(n, start=n["start"] - base) for n in notes if n["start"] >= base]
                out_tracks.append(MidiTrack(info.get("name") or f"Clip {i + 1}", ns))
        elif tracks:
            lo = L.to_beats(start_bar, None, 0.0)
            hi = L.to_beats(end_bar, None, math.inf) if end_bar is not None else math.inf
            infos = L.many([("track.info", {"track": t, "include": ["clips"]}) for t in tracks])
            for ti in infos:
                arr = [c for c in ti["arrangement_clips"] if c["end"] > lo and c["start"] < hi]
                reqs = []
                for c in arr:
                    reqs += [("clip.info", {"clip": {"$obj": c["ref"]}}), ("notes.get", {"clip": {"$obj": c["ref"]}})]
                res = L.many(reqs, raise_errors=False) if reqs else []
                notes: list[dict] = []
                for k in range(len(arr)):
                    info, got = res[2 * k], res[2 * k + 1]
                    if isinstance(got, LiveError) or not info.get("is_midi_clip"):
                        continue
                    for n in _clip_song_notes(info, got["notes"]):
                        if lo <= n["start"] < hi:
                            notes.append(dict(n, start=n["start"] - (lo if lo != -math.inf else 0.0)))
                out_tracks.append(MidiTrack(ti["name"], sorted(notes, key=lambda n: (n["start"], n["pitch"]))))
        else:
            raise LiveError("BAD_ARGS", "give clips or tracks")
        path = write_midi(Path(file).expanduser(), out_tracks, bpm=song["tempo"],
                          time_signature=(song["signature_numerator"], song["signature_denominator"]))
        return {"file": str(path), "tracks": [{"name": t.name, "notes": len(t.notes)} for t in out_tracks],
                "tempo": song["tempo"]}

    @mcp.tool(title="Export audio (bounce)", annotations=WRITE)
    @guarded
    async def export_audio(
        ctx: Context,
        file: Annotated[str, Field(description="Absolute .wav / .aif / .flac path. With several tracks it is a folder "
                                                "(one file per track) or a file name used as a prefix")],
        tracks: Annotated[list[int | str] | None, Field(description="Stems to export (each track's output after its "
                                                                      "devices and fader); omit for the master mix")] = None,
        start_bar: Bar = None,
        end_bar: Bar = None,
        start_beat: Beat = None,
        end_beat: Beat = None,
        bit_depth: Literal["16", "24", "32", "float"] = "24",
        tail_seconds: Annotated[float, Field(ge=0, le=30, description="Extra recording after the end (reverb tails)")] = 0.0,
        tap: Annotated[Literal["post_mixer", "post_fx"], Field(description="Stems: after the fader (post_mixer) or "
                                                                            "before it (post_fx)")] = "post_mixer",
    ) -> dict:
        """Render audio by playing the arrangement in real time and recording it inside Live (Live's API has no
        offline render). Takes as long as the range plays; Live is audible meanwhile. Default range: the whole
        song. Several stems record in one pass. Temporary tracks are removed and settings restored afterwards."""
        return await _render(ctx, live(), file, tracks, start_bar, end_bar, start_beat, end_beat, bit_depth,
                             tail_seconds, tap)

    @mcp.tool(title="Analyse audio", annotations=WRITE)
    @guarded
    async def analyze_audio(
        ctx: Context,
        tracks: Annotated[list[int | str] | None, Field(description="Tracks to measure (their output); omit for the master")] = None,
        clip: Annotated[dict[str, Any] | None, Field(description="An audio clip: analyse its file region instantly, no playback")] = None,
        start_bar: Bar = None,
        end_bar: Bar = None,
    ) -> dict:
        """Peak / RMS level, crest factor, energy per octave band, spectral centroid, dominant frequency and stereo
        correlation — of tracks or the master (recorded in real time over the bar range, default bars 1–3), or of an
        audio clip's file (instant)."""
        import tempfile

        L = live()
        if clip is not None:
            def offline():
                src = L.call("audio.clip_source", clip=L.clip_spec(clip), sample_times=True)
                sr = src.get("sample_rate") or 44100
                if src.get("warping"):
                    a, b = (src.get("start_sample") or 0) / sr, (src.get("end_sample") or 0) / sr
                else:
                    a, b = src.get("start_marker", 0.0), src.get("end_marker", 0.0)
                return dict(audio_io.analyze(src["file_path"], a, max(0.0, b - a)), source=src["file_path"])
            return await anyio.to_thread.run_sync(offline)
        with tempfile.TemporaryDirectory() as td:
            target = str(Path(td) / ("capture.wav" if not tracks or len(tracks) == 1 else "capture"))
            out = await _render(ctx, L, target, tracks, start_bar or 1, end_bar or (start_bar or 1) + 2, None, None,
                                "float", 0.0, "post_mixer")
            return {"start_bar": out["start_bar"], "end_bar": out["end_bar"],
                    "results": [dict(audio_io.analyze(f["file"]), source=f["source"]) for f in out["files"]]}

    @mcp.tool(title="Export a clip's audio", annotations=WRITE)
    @guarded
    def export_clip_audio(
        clip: Annotated[dict[str, Any], Field(description="An audio clip spec")],
        file: Annotated[str, Field(description="Absolute .wav / .aif / .flac path")],
        bit_depth: Literal["16", "24", "32", "float"] = "24",
        start_bar: Annotated[float | None, Field(description="Only from this song bar (arrangement clip)")] = None,
        end_bar: Annotated[float | None, Field(description="Only up to this song bar")] = None,
        start_beat: Beat = None,
        end_beat: Beat = None,
    ) -> dict:
        """Write the part of the audio file an audio clip plays (its start to end markers, or just start_bar to
        end_bar of the song), instantly, without playback. Clip gain, warping, pitch and devices are not applied —
        use export_audio for that. With a range, `bpm` is the excerpt's own tempo in the file: pass it to
        Audial's generate_midi, and import the MIDI at start_bar."""
        L = live()
        if any(v is not None for v in (start_bar, end_bar, start_beat, end_beat)):
            return _export_span(L, clip, file, bit_depth, start_bar, end_bar, start_beat, end_beat)
        src = L.call("audio.clip_source", clip=L.clip_spec(clip), sample_times=True)
        sr = src.get("sample_rate") or audio_io.info(src["file_path"])["sample_rate"]
        if src.get("warping"):
            a = src.get("start_sample")
            b = src.get("end_sample")
            if a is None or b is None:
                raise LiveError("LIVE_ERROR", "Live didn't give sample positions for this warped clip")
            start_s, secs = a / sr, (b - a) / sr
        else:
            start_s, secs = src["start_marker"], src["end_marker"] - src["start_marker"]
        out = audio_io.cut(src["file_path"], Path(file).expanduser(), start_s, secs, bit_depth)
        return dict(out, source=src["file_path"])


async def _render(ctx, L, file, tracks, start_bar, end_bar, start_beat, end_beat, bit_depth, tail_seconds, tap) -> dict:

    def prepare():
        return _export_prepare(L, file, tracks, start_bar, end_bar, start_beat, end_beat, tail_seconds, tap)

    plan = await anyio.to_thread.run_sync(prepare)
    await anyio.sleep(ROUTING_SETTLE_S)  # Live rebuilds its audio graph after the routing, arm and solo changes
    total = plan["seconds"]
    done = anyio.Event()
    result: dict[str, Any] = {}

    def record():
        try:
            result["play"] = L.call("transport.play_range", _timeout=total + 60, start=plan["start"],
                                    end=plan["rec_end"], record=True, preroll=plan["preroll"],
                                    timeout_s=total + 45)
        except Exception as e:  # noqa: BLE001
            result["error"] = e
        finally:
            done.set()

    async with anyio.create_task_group() as tg:
        tg.start_soon(anyio.to_thread.run_sync, record)
        t0 = time.monotonic()
        while not done.is_set():
            el = time.monotonic() - t0
            try:
                await ctx.report_progress(min(el, total), total, f"recording: {el:.0f} of {total:.0f} s")
            except Exception:
                pass
            with anyio.move_on_after(1.0):
                await done.wait()

    def finish():
        return _export_finish(L, plan, bit_depth, result.get("error"))

    return await anyio.to_thread.run_sync(finish)


def _span_file(path: Path, L, span) -> Path:
    """Where a placed part of `path` is written: beside it, named after the bars it covers."""
    a, b = L.to_bar(span.start), L.to_bar(span.end)
    return path.with_name(f"{path.stem} bar {a:g} to {b:g}.wav")


def _place_span(L, path: Path, track, bar, beat, end_bar, end_beat, like_clip, from_seconds, warp) -> dict:
    tempo = float(L.song(fresh=True)["tempo"])
    start = None if bar is None and beat is None else L.to_beats(bar, beat)
    end = None if end_bar is None and end_beat is None else L.to_beats(end_bar, end_beat)
    notes = []
    if like_clip is not None:
        if from_seconds is not None:
            raise LiveError("BAD_ARGS", "give like_clip or from_seconds, not both")
        info = L.call("clip.info", clip=L.clip_spec(like_clip), warp_markers=True)
        if not info.get("is_audio_clip") or not info.get("is_arrangement_clip"):
            raise LiveError("BAD_ARGS", "like_clip must be an audio clip in the arrangement")
        try:
            span = placement.span_of_clip(info, tempo, L.beats_per_bar(), start, end)
        except ValueError as e:
            raise LiveError("BAD_ARGS", f"Can't line up with '{info.get('name')}': {e}.") from e
        warped = span.warped
        ref = audio_io.info(info.get("file_path") or "")["seconds"]
        own = audio_io.info(path)["seconds"]
        if ref and own and abs(ref - own) > 0.5:
            notes.append(f"{path.name} is {own:.1f} s long and the clip's file {ref:.1f} s, so it may not be made "
                         "from it and may not line up.")
    else:
        try:
            span = placement.span_of_file(tempo, 0.0 if start is None else start, end, from_seconds or 0.0,
                                          audio_io.info(path)["seconds"])
        except ValueError as e:
            raise LiveError("BAD_ARGS", f"Can't place {path.name}: {e}.") from e
        warped = bool(warp)
    dest = _span_file(path, L, span)
    try:
        audio_io.cut(path, dest, span.secs[0], span.seconds)
    except Exception as e:  # noqa: BLE001
        raise LiveError("LIVE_ERROR", f"Can't write {dest}: {e}") from e
    if track is not None:
        info = L.call("audio.import", track=track, file=str(dest), position=span.start, warp=warped, name=path.stem)
        new_track = None
    else:
        spec = {"kind": "audio", "name": path.stem,
                "audio": {"file": str(dest), "beat": span.start, "warp": warped, "name": path.stem}}
        res = L.batch(track_steps(L, spec, "t0"), timeout_s=120)["steps"]
        info, new_track = res["a:t0:0"], res["t0"]
    clip = {"$obj": info["ref"]}
    matched = True
    if warped and span.markers:
        matched = bool(L.call("clip.warp_to", clip=clip, markers=span.markers, end=span.end - span.start)["matched"])
    got = L.call("clip.info", clip=clip)
    at, ends = float(got["start_time"]), float(got["end_time"])
    out: dict[str, Any] = {"clip": _brief(L, got), "file": str(dest),
                           "seconds_in_file": [round(span.secs[0], 4), round(span.secs[1], 4)]}
    if new_track is not None:
        out["track"] = new_track
    if not matched or abs(at - span.start) > 0.01 or abs(ends - span.end) > 0.01:
        L.call("clip.set", clip=clip, props={"muted": True})
        why = "Live didn't take its warp markers" if not matched else (
            f"it runs from bar {L.to_bar(at):g} to {L.to_bar(ends):g}")
        notes.append(f"The clip should run from bar {L.to_bar(span.start):g} to {L.to_bar(span.end):g}, but {why}. "
                     "It is muted so it can't play in the wrong place: say so, and fix or delete it.")
        out["clip"]["muted"] = True
    if notes:
        out["warning"] = " ".join(notes)
    return out


def _export_span(L, clip, file, bit_depth, start_bar, end_bar, start_beat, end_beat) -> dict:
    tempo = float(L.song(fresh=True)["tempo"])
    info = L.call("clip.info", clip=L.clip_spec(clip), warp_markers=True)
    if not info.get("is_audio_clip") or not info.get("is_arrangement_clip"):
        raise LiveError("BAD_ARGS", "start_bar / end_bar need an audio clip in the arrangement")
    start = None if start_bar is None and start_beat is None else L.to_beats(start_bar, start_beat)
    end = None if end_bar is None and end_beat is None else L.to_beats(end_bar, end_beat)
    try:
        span = placement.span_of_clip(info, tempo, L.beats_per_bar(), start, end)
    except ValueError as e:
        raise LiveError("BAD_ARGS", f"Can't export those bars of '{info.get('name')}': {e}.") from e
    src = info.get("file_path") or ""
    out = audio_io.cut(src, Path(file).expanduser(), span.secs[0], span.seconds, bit_depth)
    return dict(out, source=src, start_bar=L.to_bar(span.start), end_bar=L.to_bar(span.end),
                bpm=round(span.bpm, 3), seconds_in_file=[round(span.secs[0], 4), round(span.secs[1], 4)])


def _brief(L, info: dict | None) -> dict | None:
    if not info:
        return info
    keys = ("name", "start_time", "end_time", "length", "warping", "file_path", "marker_units", "end_marker")
    out = {k: info[k] for k in keys if k in info}
    if "start_time" in out:
        out["bar"] = L.to_bar(out["start_time"])
    return out


def _export_targets(file: str, names: list[str]) -> list[Path]:
    p = Path(file).expanduser()
    if not p.is_absolute():
        raise LiveError("BAD_ARGS", "file must be an absolute path")
    if len(names) == 1:
        if p.suffix.lower() not in (".wav", ".aif", ".aiff", ".flac"):
            p = p.with_suffix(".wav") if not p.suffix else p
        return [p]
    if p.suffix.lower() in (".wav", ".aif", ".aiff", ".flac"):
        return [p.with_name(f"{p.stem} - {n}{p.suffix}") for n in names]
    return [p / f"{n}.wav" for n in names]


def _export_prepare(L, file, tracks, start_bar, end_bar, start_beat, end_beat, tail_seconds, tap) -> dict:
    snap = L.call("set.snapshot", scenes=False)
    song = snap["song"]
    if song.get("is_playing"):
        L.call("lom.call", target="song", method="stop_playing")
    tempo = float(song["tempo"])
    start = L.to_beats(start_bar, start_beat, 0.0)
    default_end = max(float(song.get("song_length") or 0.0), float(song.get("last_event_time") or 0.0))
    end = L.to_beats(end_bar, end_beat, default_end)
    if end <= start:
        raise LiveError("BAD_ARGS", "nothing to export: the end is not after the start (is the arrangement empty?)")
    rec_end = end + tail_seconds * tempo / 60.0
    sources: list[dict] = []
    if tracks:
        rows = {t["i"]: t for t in snap["tracks"]}
        for t in tracks:
            info = L.call("find", target={"track": t}, props=["name", "solo"])
            idx = next((i for i, r in rows.items() if r["ref"] == info["$obj"]), None)
            sources.append({"name": info["name"], "index": idx, "ref": info["$obj"], "solo": info.get("solo")})
    names = [s["name"] for s in sources] or ["Master"]
    targets = _export_targets(file, [_safe_file(n) for n in names])
    saved = {k: song.get(k) for k in ("loop", "loop_start", "loop_length", "punch_in", "punch_out", "metronome",
                                      "arrangement_overdub", "current_song_time", "record_mode")}
    saved_arms = {t["i"]: t["arm"] for t in snap["tracks"] if "arm" in t}
    # Live records silence from a track input while the recorder is muted by someone else's solo, so when anything
    # is soloed the recorders and their sources join the solo for the length of the export.
    solo_in = bool(sources) and any(t.get("solo") for t in snap["tracks"] + snap.get("returns", []))
    saved_solos = {s["ref"]: bool(s["solo"]) for s in sources if solo_in and not s["solo"]}
    steps: list[dict] = [{"op": "track.set", "args": {"track": {"$obj": r}, "props": {"solo": True}}}
                         for r in saved_solos]
    # Recording in the arrangement also records into every armed track — and into the selected MIDI track when
    # Live's auto-arm is on — overwriting its clips over the range. So disarm everything and select a recorder.
    steps += [{"op": "track.set", "args": {"track": i, "props": {"arm": False}}} for i, a in saved_arms.items() if a]
    try:
        selected = L.call("find", target="song_view.selected_track")["$obj"]
    except LiveError:
        selected = None
    # 1) the recorders, so whatever happens next they can be removed again
    srcs = sources or [{"name": None}]
    made = L.batch([{"id": f"x{k}", "op": "track.create", "args": {"kind": "audio", "index": -1,
                                                                   "name": f"{EXPORT_PREFIX} {k + 1}"}}
                    for k in range(len(srcs))])["steps"]
    refs = [made[f"x{k}"]["ref"] for k in range(len(srcs))]
    # 2) everything else in one round trip
    for r, src in zip(refs, srcs):
        props: dict[str, Any] = {"monitoring": "off", "arm": True}
        if src["name"] is None:
            props["input"] = "Resampling"
        else:
            props["input"] = src["name"]
            props["input_channel"] = "Post Mixer" if tap == "post_mixer" else "Post FX"
            if solo_in:
                props["solo"] = True
        steps.append({"op": "track.set", "args": {"track": {"$obj": r}, "props": props}})
    steps.append({"op": "lom.set", "args": {"target": "song_view", "props": {"selected_track": {"$obj": refs[0]}}}})
    steps.append({"op": "lom.set", "args": {"target": "song", "props": {
        "loop": False, "loop_start": start, "loop_length": rec_end - start, "punch_in": True, "punch_out": True,
        "metronome": False, "arrangement_overdub": False}}})
    try:
        L.batch(steps)
    except LiveError:
        _cleanup_export(L, saved, saved_arms, refs, saved_solos=saved_solos, selected=selected)
        raise
    preroll = min(start, L.beats_per_bar())
    return {"start": start, "end": end, "rec_end": rec_end, "tempo": tempo, "refs": refs, "targets": targets,
            "names": names, "saved": saved, "saved_arms": saved_arms, "saved_solos": saved_solos, "selected": selected,
            "preroll": preroll,
            "seconds": (rec_end - start + preroll) * 60.0 / tempo}


def _safe_file(name: str) -> str:
    return "".join(c if c.isalnum() or c in " -_.()" else "_" for c in name).strip() or "track"


def _cleanup_export(L, saved: dict, saved_arms: dict, refs: list | None = None, saved_solos: dict | None = None,
                    selected: int | None = None) -> None:
    steps: list[dict] = []
    if selected is not None:
        steps.append({"op": "lom.set", "args": {"target": "song_view", "props": {"selected_track": {"$obj": selected}}},
                      "optional": True})
    for r in refs or []:
        steps.append({"op": "track.set", "args": {"track": {"$obj": r}, "props": {"arm": False}}, "optional": True})
    for r in refs or []:
        steps.append({"op": "track.delete", "args": {"track": {"$obj": r}}, "optional": True})
    for r, solo in (saved_solos or {}).items():
        steps.append({"op": "track.set", "args": {"track": {"$obj": r}, "props": {"solo": solo}}, "optional": True})
    # one step per setting, so one Live refuses (say, a loop range) can't stop the others being restored
    for k in ("punch_in", "punch_out", "metronome", "arrangement_overdub", "loop", "loop_start", "loop_length",
              "current_song_time"):
        if saved.get(k) is not None:
            steps.append({"op": "lom.set", "args": {"target": "song", "props": {k: saved[k]}}, "optional": True})
    for i, armed in saved_arms.items():
        steps.append({"op": "track.set", "args": {"track": i, "props": {"arm": armed}}, "optional": True})
    try:
        L.batch(steps, stop_on_error=False)
    except LiveError:
        pass
    # make sure no temporary track survives (a failed step above is optional and silent)
    if refs:
        try:
            left = [t["i"] for t in L.call("set.snapshot", scenes=False, returns=False)["tracks"] if t["ref"] in refs]
            for i in sorted(left, reverse=True):
                L.call("track.delete", track=i)
        except LiveError:
            pass


def _export_finish(L, plan: dict, bit_depth: str, error: Exception | None) -> dict:
    files = []
    try:
        if error is not None:
            raise error
        try:
            waited = L.call("takes.wait", _timeout=30, tracks=[{"$obj": r} for r in plan["refs"]], settle_s=TAKE_SETTLE_S)
        except LiveError as e:
            if e.code != "TIMEOUT":
                raise
            raise LiveError("LIVE_ERROR", "Live recorded nothing (is the audio engine on and the range inside the "
                                          "song?)") from e
        for takes, target, name in zip(waited["takes"], plan["targets"], plan["names"]):
            take = takes[0]
            src = L.call("audio.clip_source", clip={"$obj": take["ref"]}, sample_times=True)
            sr = src.get("sample_rate") or 44100
            if src.get("warping"):
                offset = (src.get("start_sample") or 0) / sr
            else:
                offset = src.get("start_marker", 0.0)
            seconds = (plan["rec_end"] - plan["start"]) * 60.0 / plan["tempo"]
            out = audio_io.cut(src["file_path"], target, offset, seconds, bit_depth)
            out.update(source=name, take=src["file_path"], recorded_from_bar=L.to_bar(take["start_time"]))
            files.append(out)
    finally:
        _cleanup_export(L, plan["saved"], plan["saved_arms"], plan["refs"], plan.get("saved_solos"), plan.get("selected"))
    return {"files": files, "start_bar": L.to_bar(plan["start"]), "end_bar": L.to_bar(plan["end"]),
            "seconds": (plan["end"] - plan["start"]) * 60.0 / plan["tempo"]}


_ = drop_none
