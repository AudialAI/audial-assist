"""Pattern generators, scale tools, grid notation, copying notes, and analysis of notes and the arrangement."""
from __future__ import annotations

import random
from typing import Annotated, Literal

from pydantic import Field

from audial_live import theory as T
from audial_live.client import LiveError
from audial_live.tools._common import READ, WRITE, Bar, Beat, ClipRef, TrackRef, drop_none, guarded


def _target_clip(L, clip, track, slot, bar, beat, length):
    """An existing clip spec, or a new clip made on `track` (slot or bar) with `length` beats."""
    if clip:
        return L.clip_spec(clip)
    if track is None:
        raise LiveError("BAD_ARGS", "give clip, or track (+ slot or bar) to make a new clip")
    args = {"track": track, "length": length}
    if slot is not None:
        args.update(slot=slot, replace=True)
    else:
        args["start"] = L.to_beats(bar, beat)
    info = L.call("clip.create", **args)
    return {"$obj": info["ref"]}


def _song_scale(L, scale: str | None, root: int | str | None) -> tuple[list[int], int]:
    s = L.song()
    name = scale or s.get("scale_name") or "major"
    r = T.note_number(root) if root is not None else 60 + int(s.get("root_note") or 0)
    return T.scale_of(name), r


def register(mcp, live):
    @mcp.tool(title="Generate notes", annotations=WRITE)
    @guarded
    def generate_notes(
        kind: Literal["drums", "euclidean", "chords", "arpeggio", "bass", "scale", "polyrhythm", "stutter", "random"],
        clip: Annotated[ClipRef | None, Field(description="Write into this clip, or give track (+ slot/bar)")] = None,
        track: TrackRef | None = None,
        slot: int | None = None,
        bar: Bar = None,
        beat: Beat = None,
        length: Annotated[float, Field(gt=0, description="Beats to fill")] = 4.0,
        mode: Literal["add", "replace"] = "replace",
        style: Annotated[str, Field(description="drums: basic_rock, house, hiphop, trap, dnb, reggaeton, funk, techno")] = "basic_rock",
        root: Annotated[int | str | None, Field(description="MIDI note or name (C3, F#2); default the song's scale root")] = None,
        scale: Annotated[str | None, Field(description="major, minor, dorian, … major_pentatonic, minor_pentatonic, "
                                                         "blues, harmonic_minor (default: the song's scale)")] = None,
        progression: Annotated[str, Field(description='chords: e.g. "I, V, vi, IV" or "ii7 V7 Imaj7"')] = "I, V, vi, IV",
        beats_per_chord: float = 4.0,
        voicing: Literal["close", "open", "drop2", "spread"] = "close",
        chord: Annotated[str, Field(description="arpeggio: major, minor, dim, aug, sus2, sus4, 7, maj7, m7, dim7, m7b5")] = "minor",
        pattern: Annotated[str, Field(description="arpeggio: up/down/up_down/down_up/random; bass: root_fifth/"
                                                   "octave/walking/arpeggiated; scale: up/down/pendulum/random")] = "up",
        rate: Annotated[float, Field(gt=0, description="Beats per step (0.25 = 1/16)")] = 0.25,
        octaves: int = 1,
        hits: int = 5,
        steps: int = 16,
        rotation: int = 0,
        pitch: Annotated[int | str, Field(description="euclidean / stutter pitch")] = 36,
        divisions: Annotated[list[int] | None, Field(description="polyrhythm: e.g. [3, 4, 5]")] = None,
        pitches: Annotated[list[int] | None, Field(description="polyrhythm pitches")] = None,
        count: int = 16,
        velocity: int = 100,
        swing: Annotated[float, Field(ge=0, le=0.75)] = 0.0,
        density: Annotated[float, Field(ge=0, le=1)] = 0.7,
        low: int = 48,
        high: int = 84,
        seed: int | None = None,
    ) -> dict:
        """Write a drum pattern, euclidean rhythm, chord progression, arpeggio, bass line, scale run, polyrhythm,
        stutter or random melody into a clip — or into a new clip on a track — in one call."""
        L = live()
        bpb = L.beats_per_bar()
        if kind == "drums":
            notes = T.drum_pattern(style, length, velocity, swing, bpb)
        elif kind == "euclidean":
            notes = T.euclid_notes(hits, steps, T.note_number(pitch), length, rate, rotation, velocity)
        elif kind == "chords":
            sc, r = _song_scale(L, scale, root)
            notes = T.progression(progression, r, sc, beats_per_chord, velocity, voicing)
            length = max(length, max(n["start"] + n["duration"] for n in notes))
        elif kind == "arpeggio":
            _sc, r = _song_scale(L, scale, root)
            notes = T.arpeggio(r, chord, length, rate, octaves, pattern, velocity, seed)
        elif kind == "bass":
            sc, r = _song_scale(L, scale, root if root is not None else 36)
            notes = T.bassline(r, sc, length, pattern if pattern != "up" else "root_fifth", rate if rate != 0.25 else 1.0, velocity)
        elif kind == "scale":
            sc, r = _song_scale(L, scale, root)
            notes = T.scale_run(r, sc, count, rate, octaves, pattern, (velocity - 20, velocity), seed)
            length = max(length, count * rate)
        elif kind == "polyrhythm":
            notes = T.polyrhythm(divisions or [3, 4], pitches or [36, 38, 42], length, velocity)
        elif kind == "stutter":
            notes = T.stutter(T.note_number(pitch), rate, count, velocity)
            length = max(length, count * rate)
        else:
            sc = T.scale_of(scale) if scale else None
            r = T.note_number(root) if root is not None else 60
            notes = T.random_notes(low, high, length, rate, density, sc, r, seed)
        spec = _target_clip(L, clip, track, slot, bar, beat, length)
        L._retry(lambda: L.client.add_notes(spec, notes, replace=(mode == "replace")))
        return {"notes": len(notes), "length": length, "clip": spec}

    @mcp.tool(title="Scale tools", annotations=WRITE)
    @guarded
    def scale_notes(
        clip: ClipRef,
        action: Literal["quantize_to_scale", "harmonize", "invert"],
        root: int | str | None = None,
        scale: str | None = None,
        interval: Annotated[Literal["3rd", "4th", "5th", "6th", "octave"], Field(description="harmonize")] = "3rd",
        below: bool = False,
    ) -> dict:
        """Snap a clip's notes to a scale, add a diatonic harmony line above/below, or invert pitches."""
        L = live()
        spec = L.clip_spec(clip)
        notes = L.call("notes.get", clip=spec)["notes"]
        if not notes:
            return {"changed": 0}
        sc, r = _song_scale(L, scale, root)
        if action == "quantize_to_scale":
            changes = [{"id": n["id"], "pitch": T.snap_to_scale(n["pitch"], r, sc)} for n in notes]
            L.call("notes.modify", clip=spec, notes=changes)
            return {"changed": sum(1 for n, c in zip(notes, changes) if n["pitch"] != c["pitch"])}
        if action == "invert":
            lo, hi = min(n["pitch"] for n in notes), max(n["pitch"] for n in notes)
            L.call("notes.modify", clip=spec, notes=[{"id": n["id"], "pitch": lo + hi - n["pitch"]} for n in notes])
            return {"changed": len(notes)}
        deg = {"3rd": 2, "4th": 3, "5th": 4, "6th": 5, "octave": 7}[interval]
        extra = T.harmonize(notes, r, sc, deg, below)
        L.call("notes.add", clip=spec, notes=[{k: n[k] for k in ("pitch", "start", "duration", "velocity")} for n in extra])
        return {"added": len(extra)}

    @mcp.tool(title="Copy notes between clips", annotations=WRITE)
    @guarded
    def copy_notes(
        source: ClipRef,
        dest: Annotated[ClipRef | None, Field(description="Existing clip; or give dest_track (+ slot / bar)")] = None,
        dest_track: TrackRef | None = None,
        dest_slot: int | None = None,
        dest_bar: Bar = None,
        transpose: int = 0,
        offset: Annotated[float, Field(description="Beats added to every start")] = 0.0,
        timing_variation: Annotated[float, Field(ge=0, description="Random ± beats")] = 0.0,
        velocity_variation: Annotated[int, Field(ge=0)] = 0,
        mode: Literal["add", "replace"] = "add",
        seed: int | None = None,
    ) -> dict:
        """Copy notes from one clip to another (optionally transposed, shifted, varied)."""
        L = live()
        src = L.clip_spec(source)
        info = L.call("clip.info", clip=src)
        notes = L.call("notes.get", clip=src)["notes"]
        rng = random.Random(seed)
        out = []
        for n in notes:
            out.append({"pitch": min(127, max(0, n["pitch"] + transpose)),
                        "start": max(0.0, n["start"] + offset + (rng.uniform(-timing_variation, timing_variation)
                                                                 if timing_variation else 0.0)),
                        "duration": n["duration"],
                        "velocity": min(127, max(1, n["velocity"] + (rng.randint(-velocity_variation, velocity_variation)
                                                                     if velocity_variation else 0))),
                        "mute": n["mute"], "probability": n["probability"]})
        spec = _target_clip(L, dest, dest_track, dest_slot, dest_bar, None, info["length"])
        L._retry(lambda: L.client.add_notes(spec, out, replace=(mode == "replace")))
        return {"copied": len(out), "dest": spec}

    @mcp.tool(title="Grid notation", annotations=WRITE)
    @guarded
    def grid_notation(
        clip: Annotated[ClipRef | None, Field(description="read: the clip; write: target clip (or track + slot/bar)")] = None,
        action: Literal["read", "write"] = "read",
        grid: Annotated[str | None, Field(description="write: rows such as 'KK|o-------o-------|' / "
                                                       "'SN|----o-------o---|' / 'HC|x-x-x-x-x-x-x-x-|' (drums) or "
                                                       "'E4|oooo----oooo----|' (melodic, runs = held notes); 4 cells "
                                                       "per beat, O/X = accent")] = None,
        track: TrackRef | None = None,
        slot: int | None = None,
        bar: Bar = None,
        length: Annotated[float | None, Field(description="Beats; default from the grid")] = None,
        mode: Literal["add", "replace"] = "replace",
    ) -> dict:
        """Read a MIDI clip as a text grid, or write a text grid into a clip — compact for drums and riffs."""
        L = live()
        if action == "read":
            spec = L.clip_spec(clip)
            info = L.call("clip.info", clip=spec)
            notes = L.call("notes.get", clip=spec)["notes"]
            return {"grid": T.to_grid(notes, info["length"], L.beats_per_bar()), "length": info["length"]}
        if not grid:
            raise LiveError("BAD_ARGS", "write needs a grid")
        notes = T.parse_grid(grid)
        if not notes:
            raise LiveError("BAD_ARGS", "no notes in the grid")
        cells = max(len(line.partition("|")[2].replace("|", "")) for line in grid.splitlines() if "|" in line)
        ln = length or cells / T.CELLS_PER_BEAT
        spec = _target_clip(L, clip, track, slot, bar, None, ln)
        L._retry(lambda: L.client.add_notes(spec, notes, replace=(mode == "replace")))
        return {"notes": len(notes), "length": ln}

    @mcp.tool(title="Analyse notes or the arrangement", annotations=READ)
    @guarded
    def analyze(
        kind: Literal["notes", "arrangement", "density", "sections", "compare"],
        clip: Annotated[ClipRef | None, Field(description="notes: one clip (or give track for all its clips)")] = None,
        track: TrackRef | None = None,
        region_bars: Annotated[float, Field(description="density / sections: size of each region")] = 8.0,
        a: Annotated[list[float] | None, Field(description="compare: [start_bar, end_bar]")] = None,
        b: Annotated[list[float] | None, Field(description="compare: [start_bar, end_bar]")] = None,
    ) -> dict:
        """notes: pitch range, velocity stats, durations, pitch classes and the likely key. arrangement: length,
        clips per track. density: active tracks per region. sections: split at cue points or density changes.
        compare: how similar two bar ranges are."""
        L = live()
        if kind == "notes":
            notes: list[dict] = []
            if clip:
                notes = L.call("notes.get", clip=L.clip_spec(clip))["notes"]
            elif track is not None:
                ti = L.call("track.info", track=track, include=["clips"])
                refs = [c["ref"] for c in ti["session_clips"]] + [c["ref"] for c in ti["arrangement_clips"]]
                res = L.many([("notes.get", {"clip": {"$obj": r}}) for r in refs], raise_errors=False)
                for r in res:
                    if isinstance(r, dict):
                        notes += r["notes"]
            else:
                raise LiveError("BAD_ARGS", "give clip or track")
            if not notes:
                return {"notes": 0}
            vel = [n["velocity"] for n in notes]
            pcs = [0] * 12
            for n in notes:
                pcs[n["pitch"] % 12] += 1
            return {"notes": len(notes), "lowest": min(n["pitch"] for n in notes),
                    "highest": max(n["pitch"] for n in notes),
                    "velocity": {"min": min(vel), "max": max(vel), "mean": round(sum(vel) / len(vel), 1)},
                    "mean_duration": round(sum(n["duration"] for n in notes) / len(notes), 4),
                    "pitch_classes": {T.NOTE_NAMES[i]: c for i, c in enumerate(pcs) if c}, **T.estimate_key(notes)}
        snap = L.call("set.snapshot", include=["clips"], scenes=False)
        bpb = L.beats_per_bar()
        tracks = [t for t in snap["tracks"] if t["kind"] != "group" and not t.get("kept")]
        song_end = max([c[1] for t in tracks for c in t.get("arrangement", [])] + [0.0])
        if kind == "arrangement":
            return {"tempo": snap["song"]["tempo"], "length_beats": song_end, "length_bars": round(song_end / bpb, 2),
                    "tracks": [{"name": t["name"], "clips": len(t.get("arrangement", [])),
                                "busy_beats": round(sum(c[1] - c[0] for c in t.get("arrangement", [])), 3)} for t in tracks],
                    "cues": snap.get("cues", [])}

        def active(lo, hi):
            return {t["name"] for t in tracks if any(c[0] < hi and c[1] > lo for c in t.get("arrangement", []))}

        if kind == "compare":
            if not a or not b:
                raise LiveError("BAD_ARGS", "compare needs a and b as [start_bar, end_bar]")
            sa = active(L.to_beats(a[0]), L.to_beats(a[1]))
            sb = active(L.to_beats(b[0]), L.to_beats(b[1]))
            j = len(sa & sb) / len(sa | sb) if sa | sb else 1.0
            return {"similarity": round(j, 3), "only_in_a": sorted(sa - sb), "only_in_b": sorted(sb - sa),
                    "both": sorted(sa & sb)}
        size = region_bars * bpb
        regions, t = [], 0.0
        while t < song_end:
            act = active(t, t + size)
            regions.append({"bar": L.to_bar(t), "active": len(act), "tracks": sorted(act)})
            t += size
        if kind == "density":
            return {"regions": regions}
        cues = sorted(snap.get("cues", []), key=lambda c: c["time"])
        sections = []
        if cues:
            for i, c in enumerate(cues):
                end = cues[i + 1]["time"] if i + 1 < len(cues) else song_end
                sections.append({"name": c["name"], "start_bar": L.to_bar(c["time"]), "end_bar": L.to_bar(end),
                                 "active": len(active(c["time"], end))})
        else:
            for r in regions:
                if not sections or sections[-1]["active"] != r["active"]:
                    sections.append({"start_bar": r["bar"], "active": r["active"]})
            for i, s in enumerate(sections):
                s["end_bar"] = sections[i + 1]["start_bar"] if i + 1 < len(sections) else L.to_bar(song_end)
        return {"sections": sections}


_ = drop_none
