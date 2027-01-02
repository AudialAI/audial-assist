"""Import and export: audio files onto tracks, MIDI files in and out, audio export (real-time bounce) and clip export."""
from __future__ import annotations

import math
import time
from pathlib import Path
from typing import Annotated, Any, Literal

import anyio
from mcp.server.mcpserver import Context
from pydantic import Field

from audial_live import audio_io, placement, undo_store
from audial_live.client import LiveError
from audial_live.midi_io import MidiTrack, read_midi, write_midi
from audial_live.tools._common import WRITE, Bar, Beat, ClipRef, TrackRef, drop_none, guarded, then
from audial_live.tools.content import for_live, gapless_note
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
        files: Annotated[list[str] | None, Field(description="Absolute paths (wav, aif, flac, mp3, ogg, m4a)")] = None,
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
        project: Annotated[str | None, Field(description=(
            "A Live project's .als (e.g. an Audial mashup): its audio tracks (clips, warping), tempo and locators go "
            "onto new tracks from bar. Only bar, beat and set_tempo apply"))] = None,
        set_tempo: Annotated[bool, Field(description="project: set Live's tempo to the project's")] = True,
    ) -> dict:
        """Put audio files onto tracks — new tracks (named after the files) or one existing track — in the
        arrangement at a bar, or into a session slot. Unwarped by default: the clips span the whole file. An MP3
        whose timing in Live isn't verified (one-shots, short loops) goes in as a gapless WAV beside it, on time.

        With end_bar, like_clip or from_seconds: places just that part of one file (cut to a WAV beside it) into
        empty bars, then reads it and the track's other clips back. If it can't land exactly, it fails and
        changes nothing."""
        L = live()
        if project is not None:
            if files or any(v is not None for v in (track, slot, group, end_bar, end_beat, like_clip, from_seconds)):
                raise LiveError("BAD_ARGS", "project brings in a whole Live project: leave out files, track, slot, "
                                            "group, end_bar, end_beat, like_clip and from_seconds")
            from audial_live.tools.project import import_project
            return import_project(L, project, bar, beat, set_tempo)
        if not files:
            raise LiveError("BAD_ARGS", "give files, or a project")
        paths = _check_files(files)
        if like_clip is not None or end_bar is not None or end_beat is not None or from_seconds is not None:
            if len(paths) != 1 or slot is not None or group:
                raise LiveError("BAD_ARGS", "end_bar, like_clip and from_seconds place one file in the arrangement "
                                            "(no slot or group)")
            return _place_span(L, paths[0], track, bar, beat, end_bar, end_beat, like_clip, from_seconds, warp)
        start = L.to_beats(bar, beat, 0.0)
        tempo = L.song()["tempo"]
        bpb = L.beats_per_bar()
        note = gapless_note(paths)
        if track is not None:
            steps, pos = [], start
            for i, p in enumerate(paths):
                file, keep_name = for_live(p)
                args = {"track": track, "file": file, "warp": warp, **({"name": keep_name} if keep_name else {})}
                if slot is not None:
                    args["slot"] = slot + i
                else:
                    args["position"] = pos
                steps.append({"id": f"a{i}", "op": "audio.import", "args": args})
                secs = audio_io.info(p)["seconds"] or 0.0
                pos += math.ceil(secs * tempo / 60.0 / bpb) * bpb + gap_bars * bpb
            res = L.batch(steps, timeout_s=120)["steps"]
            return drop_none({"clips": [_brief(L, res[f"a{i}"]) for i in range(len(paths))], "note": note})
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
            return drop_none({"group": out["group"], "tracks": out["tracks"], "note": note})
        steps = []
        for i, s in enumerate(specs):
            steps += track_steps(L, s, f"t{i}")
        res = L.batch(steps, timeout_s=120)["steps"]
        return drop_none({"tracks": [res[f"t{i}"] for i in range(len(specs))],
                          "clips": [_brief(L, res[f"a:t{i}:0"]) for i in range(len(specs))], "note": note})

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
        target = Path(file).expanduser()
        existed = target.exists()
        path = write_midi(target, out_tracks, bpm=song["tempo"],
                          time_signature=(song["signature_numerator"], song["signature_denominator"]))
        return _replacing({"file": str(path), "tracks": [{"name": t.name, "notes": len(t.notes)} for t in out_tracks],
                           "tempo": song["tempo"]}, [path] if existed else [])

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
        target = Path(file).expanduser()
        existed = target.exists()
        out = audio_io.cut(src["file_path"], target, start_s, secs, bit_depth)
        return _replacing(dict(out, source=src["file_path"]), [target] if existed else [])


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
    """Where a placed part of `path` is written: beside it, named after the bars it covers (never over a file that is
    already there: a clip may be playing it)."""
    a, b = L.to_bar(span.start), L.to_bar(span.end)
    p = path.with_name(f"{path.stem} bar {a:g} to {b:g}.wav")
    k = 2
    while p.exists():
        p = path.with_name(f"{path.stem} bar {a:g} to {b:g} ({k}).wav")
        k += 1
    return p


SPAN_TAIL_S = 0.5  # audio kept past a warped part's end, so its last warp marker lies inside the file (P04)
SETTLE_S = 3.0  # how long Live gets to report a clip's final length (P06a: it can report the old one at first)
SETTLE_POLL_S = 0.05
# Live has a copy of audio it hasn't analysed yet (no .asd) switched off until it has: about 5 s for a 4-minute file
ANALYSE_S = 60.0
ANALYSE_POLL_S = 0.1
FIT_TOL = 1e-3  # beats: how close a placed clip's start, end and length must be to the ones asked for
ROOM_TOL = 1e-6  # beats: the overlap that counts as touching, not overlapping (Live overwrites any real overlap)
KEPT_FILE = "Its audio file stays at"
SCRATCH_TRACK = "Audial scratch (safe to delete)"
# what a placement must leave alone about every other clip on the track, and must copy exactly from its prepared clip
_KEPT = ("name", "start_time", "end_time", "muted", "looping", "loop_start", "loop_end", "start_marker", "end_marker",
         "warping", "warp_mode", "file_path", "gain", "pitch_coarse", "pitch_fine", "color")
_COPIED = ("looping", "loop_start", "loop_end", "start_marker", "end_marker", "warping", "file_path", "muted")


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
    dest = None if track is None else _audio_track(L, track)
    if dest is not None:
        _check_room(L, dest, span)  # before anything is made: Live overwrites what a new clip lands on
    file = _span_file(path, L, span)
    tail = SPAN_TAIL_S if warped and span.markers else 0.0
    try:
        audio_io.cut(path, file, span.secs[0], span.seconds + tail, at_most=True)  # never past the next clip
    except Exception as e:  # noqa: BLE001
        raise LiveError("LIVE_ERROR", f"Can't write {file}: {e}") from e
    try:
        out = _land(L, file, dest, span, warped, path.stem)
    except BaseException as e:
        # a clip left behind, or one Undo would bring back, still needs its audio
        if isinstance(e, LiveError) and ("Couldn't take away" in e.message or "Live changed" in e.message):
            e.message = then(e.message, f"{KEPT_FILE} {file}.")
        else:
            undo_store.keep_before_write(file)
            file.unlink(missing_ok=True)
        raise
    out["file"] = str(file)
    out["seconds_in_file"] = [round(span.secs[0], 4), round(span.secs[1], 4)]
    if notes:
        out["warning"] = " ".join(notes)
    return out


def _audio_track(L, track) -> dict:
    info = L.call("track.info", track=track, include=["clips"])
    if info.get("kind") != "audio":
        raise LiveError("BAD_ARGS", f"'{info.get('name')}' is not an audio track. Nothing was placed.")
    return info


def _in_range(rows: list[dict], span) -> list[dict]:
    return [r for r in rows if r["start"] < span.end - ROOM_TOL and r["end"] > span.start + ROOM_TOL]


def _check_room(L, dest: dict, span) -> None:
    hit = _in_range(dest.get("arrangement_clips") or [], span)
    if hit:
        names = ", ".join(f"'{r['name']}' (bar {L.to_bar(r['start']):g} to {L.to_bar(r['end']):g})" for r in hit)
        raise LiveError("BAD_ARGS", f"Bars {L.to_bar(span.start):g} to {L.to_bar(span.end):g} on '{dest['name']}' "
                                    f"already have {names}, which Live would overwrite. Delete what should go first, "
                                    "or leave out track to put it on a new track. Nothing was placed.")


class _Cleanup:
    """Things a placement made, taken away again (newest first)."""

    def __init__(self, L):
        self.L, self.steps = L, []

    def add(self, what: str, op: str, **args) -> None:
        self.steps.append((what, op, args))

    def run(self) -> list[str]:
        left = []
        for what, op, args in reversed(self.steps):
            try:
                self.L.call(op, **args)
            except Exception as e:  # noqa: BLE001
                left.append(f"{what} ({e})")
        self.steps = []
        return left


def _land(L, file: Path, dest: dict | None, span, warped: bool, name: str) -> dict:
    """Fit the clip in an empty Session slot, copy it into the arrangement and check it, so the arrangement is only
    ever written by a copy of the exact length (Live's own insert overwrites its auto-warp footprint at once, and a
    looped arrangement clip keeps that length: P04).

    On any failure everything made is taken away again and the error says so; a failure that changed other music is
    reported as such."""
    temp, made = _Cleanup(L), _Cleanup(L)
    out: dict[str, Any] = {}
    try:
        if dest is None:
            created = L.call("track.create", kind="audio", name=name)
            made.add(f"the new track '{name}'", "track.delete", track={"$obj": created["ref"]})
            dest = _audio_track(L, {"$obj": created["ref"]})
            out["track"] = created
        dest_ref = {"$obj": dest["ref"]}
        host, slot = dest_ref, _free_slot(dest)
        if slot is None:  # no empty slot on it: fit it on a scratch track
            scratch = L.call("track.create", kind="audio", name=SCRATCH_TRACK)
            host, slot = {"$obj": scratch["ref"]}, 0
            temp.add(f"the track '{SCRATCH_TRACK}'", "track.delete", track=host)
        prep = _prepare(L, file, host, slot, span, warped, name, temp)
        out.update(_copy_in(L, prep, dest, span, made))
    except BaseException as e:
        left = temp.run() + made.run()
        if isinstance(e, LiveError) and not left:
            if "Nothing was placed" not in e.message and "Live changed" not in e.message:
                e.message = then(e.message, "Nothing was placed and nothing else changed.")
        elif isinstance(e, LiveError):
            e.message = then(e.message, "Couldn't take away " + "; ".join(left) + ": delete them by hand.")
        raise
    left = temp.run()
    if left:
        out["warning"] = "Placed, but couldn't take away " + "; ".join(left) + ": delete them by hand."
    return out


def _free_slot(info: dict) -> int | None:
    taken = {s["slot"] for s in info.get("session_clips") or []}
    return next((i for i in range(int(info.get("slot_count") or 0)) if i not in taken), None)


def _prepare(L, file: Path, host: dict, slot: int, span, warped: bool, name: str, temp: _Cleanup) -> dict:
    """The clip in Session slot `slot` of `host`, fitted to the span and read back once Live has settled."""
    info = L.call("audio.import", track=host, file=str(file), slot=slot, warp=warped, name=name)
    clip = {"$obj": info["ref"]}
    temp.add("the prepared clip in the Session view", "clip.delete", clip=clip)
    # one pass (a looped clip keeps its length), and on: Live brings a file it hasn't analysed yet in as off
    L.call("clip.set", clip=clip, props={"looping": False, "muted": False})
    length = span.end - span.start
    if warped and span.markers:
        fit = L.call("clip.warp_to", clip=clip, markers=span.markers, end=length)
        if not fit["matched"]:
            secs = audio_io.info(file)["seconds"]
            why = fit.get("why_missing") or []
            miss = "; ".join(f"beat {b:g} at {t:.6f} s" + (f" ({why[i]})" if i < len(why) else "")
                             for i, (b, t) in enumerate(fit.get("missing") or []))
            many = len(fit.get("missing") or []) > 1
            raise LiveError("LIVE_ERROR", f"Live didn't take the warp marker{'s' if many else ''} at {miss}; "
                                          f"the prepared file is {secs:.6f} s long. So it can't play the right "
                                          "moment at every beat.")
    end_why = fit.get("end_why") if warped and span.markers else None
    got = _settle(L, clip, length, hint=end_why and f"setting the end, {end_why}")
    return dict(got, ref=info["ref"])


def _settle(L, clip: dict, length: float, start: float | None = None, hint: str | None = None) -> dict:
    """clip.info once Live reports `length` (and `start`) twice running; an error naming what Live reported if it
    doesn't within SETTLE_S, and `hint` (what Live said when the end was set) when there is one. A late but right
    length (P06a) passes: an end that read wrong when it was set only fails once it never settles."""
    until = time.monotonic() + SETTLE_S
    seen: list[float] = []
    good = 0
    while True:
        got = L.call("clip.info", clip=clip, warp_markers=True)
        n = float(got["length"]) if start is None else float(got["end_time"]) - float(got["start_time"])
        ok = abs(n - length) <= FIT_TOL and (start is None or abs(float(got["start_time"]) - start) <= FIT_TOL)
        good = good + 1 if ok else 0
        if good >= 2:
            return got
        if not seen or abs(seen[-1] - n) > 1e-9:
            seen.append(n)
        if time.monotonic() > until:
            break
        time.sleep(SETTLE_POLL_S)
    where = "" if start is None else f" from beat {float(got['start_time']):g}"
    trail = " → ".join(f"{x:g}" for x in seen)
    how = f"it went {trail}" if len(seen) > 1 else "it stayed there"
    raise LiveError("LIVE_ERROR", f"Live still reports the clip as {n:g} beats long{where} after {SETTLE_S:g} s "
                                  f"(it should be {length:g}): {how}" + (f"; {hint}" if hint else "") + ".")


def _states(L, refs: list) -> dict:
    """ref → what a placement must leave alone about each clip, warp markers included."""
    if not refs:
        return {}
    steps = [{"id": f"c{i}", "op": "clip.info", "args": {"clip": {"$obj": r}, "warp_markers": True}}
             for i, r in enumerate(refs)]
    res = L.batch(steps, timeout_s=60)["steps"]
    return {r: dict({k: res[f"c{i}"].get(k) for k in _KEPT},
                    warp_markers=[(m["beat"], m["sample"]) for m in res[f"c{i}"].get("warp_markers") or []])
            for i, r in enumerate(refs)}


def _same(a, b) -> bool:
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool):
        return abs(float(a) - float(b)) <= 1e-6
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    if isinstance(a, tuple) and isinstance(b, tuple):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


def _differs(got: dict, prep: dict) -> list[str]:
    """What a copy in the arrangement has that its prepared clip doesn't."""
    off = [k for k in _COPIED if not _same(got.get(k), prep.get(k))]
    marks = [(m["beat"], m["sample"]) for m in got.get("warp_markers") or []]
    if not _same(marks, [(m["beat"], m["sample"]) for m in prep.get("warp_markers") or []]):
        off.append("warp markers")
    return off


def _copy_in(L, prep: dict, dest: dict, span, made: _Cleanup) -> dict:
    """Copy the prepared clip to the span on `dest` and prove it: the copy matches it, and every other clip on the
    track is exactly as it was."""
    dest_ref = {"$obj": dest["ref"]}
    now = L.call("track.info", track=dest_ref, include=["clips"])
    _check_room(L, now, span)  # again: someone may have put something there meanwhile
    rows = now.get("arrangement_clips") or []
    before = _states(L, [r["ref"] for r in rows])
    L.call("clip.duplicate", clip={"$obj": prep["ref"]}, to={"arrangement": span.start, "track": dest_ref})
    after_rows = L.call("track.info", track=dest_ref, include=["clips"]).get("arrangement_clips") or []
    new = [r for r in after_rows if r["ref"] not in before]
    for r in new:
        made.add(f"the clip at bar {L.to_bar(r['start']):g}", "clip.delete", clip={"$obj": r["ref"]})
    after = _states(L, [r["ref"] for r in after_rows if r["ref"] in before])
    changed = []
    for ref, b in before.items():
        a = after.get(ref)
        if a is None:
            changed.append(f"'{b['name']}' (bar {L.to_bar(b['start_time']):g}) is gone")
            continue
        diff = [k for k in b if not _same(b[k], a[k])]
        if diff:
            what = ", ".join(f"{k} {b[k]} → {a[k]}" for k in diff if k != "warp_markers")
            if "warp_markers" in diff:
                what = (what + ", " if what else "") + "its warp markers"
            changed.append(f"'{b['name']}' (bar {L.to_bar(b['start_time']):g}): {what}")
    if not changed and not new:
        raise LiveError("LIVE_ERROR", "Live didn't copy the clip into the arrangement (no copy appeared).")
    if changed or len(new) != 1:
        extra = [f"a clip appeared at bar {L.to_bar(r['start']):g}" for r in new[1:]] if len(new) > 1 else []
        if not new:
            extra.append("no copy appeared")
        raise LiveError("LIVE_ERROR", "Live changed music next to it while copying it in: "
                                      + "; ".join(changed + extra) + ". The copy was taken away. To put the rest back, "
                                      "use Live's Undo until those clips are as they were (it brings the copy back "
                                      "too: delete it after), and check the track.")
    copy = {"$obj": new[0]["ref"]}
    got = _settle(L, copy, span.end - span.start, span.start)
    until = time.monotonic() + ANALYSE_S
    while True:
        off = _differs(got, prep)
        # Live reports a copy of audio it is still analysing (a file with no .asd yet) as off until it's done
        if off != ["muted"] or prep.get("muted") or time.monotonic() > until:
            break
        time.sleep(ANALYSE_POLL_S)
        got = L.call("clip.info", clip=copy, warp_markers=True)
    if off == ["muted"] and not prep.get("muted"):
        raise LiveError("LIVE_ERROR", f"Live still has the copy switched off after {ANALYSE_S:g} s: it may still be "
                                      "analysing the file.")
    if off:
        raise LiveError("LIVE_ERROR", f"Live's copy differs from the prepared clip ({', '.join(off)}).")
    n = len(before)
    return {"clip": _brief(L, got),
            "checked": f"read back: it runs from bar {L.to_bar(span.start):g} to {L.to_bar(span.end):g} as asked, "
                       f"and the {n} other clip{'' if n == 1 else 's'} on the track {'is' if n == 1 else 'are'} "
                       "unchanged"}


def _replacing(result: dict, replaced: list[Path]) -> dict:
    """An export's result, with the files it wrote over (their old versions are kept, so Undo can bring them back)."""
    if replaced:
        result["replaced"] = [str(p) for p in replaced]
    return result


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
    target = Path(file).expanduser()
    existed = target.exists()
    out = audio_io.cut(src, target, span.secs[0], span.seconds, bit_depth)
    return _replacing(dict(out, source=src, start_bar=L.to_bar(span.start), end_bar=L.to_bar(span.end),
                           bpm=round(span.bpm, 3), seconds_in_file=[round(span.secs[0], 4), round(span.secs[1], 4)]),
                      [target] if existed else [])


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
    saved_arms = {t["ref"]: t["arm"] for t in snap["tracks"] if "arm" in t}  # by identity: tracks may move
    # Live records silence from a track input while the recorder is muted by someone else's solo, so when anything
    # is soloed the recorders and their sources join the solo for the length of the export.
    solo_in = bool(sources) and any(t.get("solo") for t in snap["tracks"] + snap.get("returns", []))
    saved_solos = {s["ref"]: bool(s["solo"]) for s in sources if solo_in and not s["solo"]}
    steps: list[dict] = [{"op": "track.set", "args": {"track": {"$obj": r}, "props": {"solo": True}}}
                         for r in saved_solos]
    # Recording in the arrangement also records into every armed track — and into the selected MIDI track when
    # Live's auto-arm is on — overwriting its clips over the range. So disarm everything and select a recorder.
    steps += [{"op": "track.set", "args": {"track": {"$obj": r}, "props": {"arm": False}}}
              for r, a in saved_arms.items() if a]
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
    for r, armed in saved_arms.items():
        steps.append({"op": "track.set", "args": {"track": {"$obj": r}, "props": {"arm": armed}}, "optional": True})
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
    replaced: list[Path] = []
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
            if target.exists():
                replaced.append(target)
            out = audio_io.cut(src["file_path"], target, offset, seconds, bit_depth)
            out.update(source=name, take=src["file_path"], recorded_from_bar=L.to_bar(take["start_time"]))
            files.append(out)
    finally:
        _cleanup_export(L, plan["saved"], plan["saved_arms"], plan["refs"], plan.get("saved_solos"), plan.get("selected"))
    return _replacing({"files": files, "start_bar": L.to_bar(plan["start"]), "end_bar": L.to_bar(plan["end"]),
                       "seconds": (plan["end"] - plan["start"]) * 60.0 / plan["tempo"]}, replaced)


_ = drop_none
