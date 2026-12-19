"""Clips, notes, note transforms, clip automation and warp markers."""
from __future__ import annotations

import random
from typing import Annotated, Any, Literal

from pydantic import Field

from audial_live.client import LiveError
from audial_live.tools._common import DESTRUCTIVE, READ, WRITE, Bar, Beat, ClipRef, TrackRef, drop_none, guarded

NOTE_LIST = Annotated[list[Any], Field(description='[{"pitch": 60, "start": 0.0, "duration": 1.0, "velocity": 100, '
                                                      '"mute": false, "probability": 1.0}] (beats, relative to the clip '
                                                      'start) or compact [pitch, start, duration, velocity]')]
CLIP_PROPS = ("name", "color", "looping", "loop_start", "loop_end", "start_marker", "end_marker", "warping",
              "warp_mode", "gain", "pitch", "pitch_fine", "muted", "launch_mode", "launch_quantization", "legato",
              "velocity_amount", "signature_numerator", "signature_denominator", "ram_mode", "position")


def curve_points(c: dict) -> list[list[float]]:
    import math
    shape = c.get("shape", "linear")
    a, b = float(c.get("from", 0.0)), float(c.get("to", 1.0))
    t0, t1 = float(c.get("start", 0.0)), float(c.get("end", 4.0))
    n = max(2, int(c.get("steps", 32)))
    cycles = float(c.get("cycles", 1.0))
    out = []
    for i in range(n):
        x = i / (n - 1)
        ph = (x * cycles) % 1.0
        y = {"linear": x, "exp": x * x, "log": math.sqrt(x), "s_curve": x * x * (3 - 2 * x),
             "ease_in": x ** 3, "ease_out": 1 - (1 - x) ** 3,
             "sine": 0.5 - 0.5 * math.cos(2 * math.pi * x * cycles), "triangle": 1 - abs(2 * ph - 1),
             "saw": ph, "square": 1.0 if ph < 0.5 else 0.0}.get(shape)
        if y is None:
            raise ValueError(f"unknown curve shape {shape!r}")
        out.append([t0 + (t1 - t0) * x, a + (b - a) * y])
    return out


def register(mcp, live):
    @mcp.tool(title="Read a clip", annotations=READ)
    @guarded
    def get_clip(clip: ClipRef, warp_markers: bool = False) -> dict:
        """A clip's settings: length, loop, markers (beats; seconds for unwarped audio), warp, gain, pitch,
        launch settings, file for audio clips."""
        L = live()
        return L.call("clip.info", clip=L.clip_spec(clip), warp_markers=warp_markers)

    @mcp.tool(title="Create a MIDI clip", annotations=WRITE)
    @guarded
    def create_clip(
        track: TrackRef,
        length: Annotated[float, Field(gt=0, description="Beats")] = 4.0,
        slot: Annotated[int | None, Field(description="Session slot (scene index); omit for the arrangement")] = None,
        bar: Bar = None,
        beat: Beat = None,
        notes: NOTE_LIST | None = None,
        name: str | None = None,
        color: str | None = None,
        looping: bool | None = None,
        replace: Annotated[bool, Field(description="Replace a clip already in the slot")] = False,
    ) -> dict:
        """An empty or filled MIDI clip in a session slot or on the arrangement at a bar — notes included in the
        same call."""
        L = live()
        args = drop_none({"track": track, "length": length, "slot": slot, "notes": notes, "name": name,
                          "color": color, "looping": looping, "replace": replace or None})
        if slot is None:
            args["start"] = L.to_beats(bar, beat)
        return L.call("clip.create", **args)

    @mcp.tool(title="Change clips", annotations=WRITE)
    @guarded
    def edit_clips(
        updates: Annotated[list[dict[str, Any]], Field(description='[{"clip": {...}, "name": .., "color": "#RRGGBB", '
                                                                      '"looping": bool, "loop_start": beats, "loop_end": beats, '
                                                                      '"start_marker", "end_marker", "warping": bool, '
                                                                      '"warp_mode": "beats|tones|texture|repitch|complex|'
                                                                      'complex_pro", "gain": 0..1 or "-3 dB", "pitch": '
                                                                      'semitones, "pitch_fine": cents, "muted": bool, '
                                                                      '"launch_mode": "trigger|gate|toggle|repeat", '
                                                                      '"launch_quantization": int, "legato": bool, '
                                                                      '"velocity_amount": 0..1, "grid_quantization", '
                                                                      '"grid_is_triplet", any other clip property such as '
                                                                      'follow actions}]')],
    ) -> dict:
        """Change settings of many clips in one call. Unwarped audio clips take markers in seconds."""
        L = live()
        steps = []
        for u in updates:
            props = {k: v for k, v in u.items() if k != "clip"}
            steps.append({"op": "clip.set", "args": {"clip": L.clip_spec(u["clip"]), "props": props}})
        L.batch(steps)
        return {"updated": len(steps)}

    @mcp.tool(title="Delete clips", annotations=DESTRUCTIVE)
    @guarded
    def delete_clips(clips: Annotated[list[dict[str, Any]], Field(description="Clip specs")]) -> dict:
        """Delete session or arrangement clips (resolved first, so positions refer to the set before deleting)."""
        L = live()
        steps = [{"id": f"c{i}", "op": "find", "args": {"target": {"clip": L.clip_spec(c)}}} for i, c in enumerate(clips)]
        steps += [{"op": "clip.delete", "args": {"clip": {"$obj": {"$ref": f"c{i}/$obj"}}}} for i in range(len(clips))]
        L.batch(steps)
        return {"deleted": len(clips)}

    @mcp.tool(title="Copy a clip", annotations=WRITE)
    @guarded
    def duplicate_clip(
        clip: ClipRef,
        to_track: Annotated[TrackRef | None, Field(description="Target track (default: same track)")] = None,
        to_slot: Annotated[int | None, Field(description="Session slot to copy into")] = None,
        to_bar: Bar = None,
        to_beat: Beat = None,
        times: Annotated[int, Field(ge=1, le=256, description="Arrangement: repeat this many times back to back")] = 1,
    ) -> dict:
        """Copy a clip to another session slot, or onto the arrangement at a bar (optionally repeated)."""
        L = live()
        spec = L.clip_spec(clip)
        if to_slot is not None:
            to = drop_none({"slot": to_slot, "track": to_track})
            return L.call("clip.duplicate", clip=spec, to=to)
        start = L.to_beats(to_bar, to_beat)
        length = L.call("clip.info", clip=spec)["length"]
        steps = [{"op": "clip.duplicate", "args": {"clip": spec, "to": drop_none(
            {"arrangement": start + k * length, "track": to_track})}} for k in range(times)]
        res = L.batch(steps)["steps"]
        return {"copies": [r.get("start_time") if r else None for r in res.values()], "length": length}

    @mcp.tool(title="Read notes", annotations=READ)
    @guarded
    def get_notes(
        clip: ClipRef,
        compact: Annotated[bool, Field(description="[pitch, start, duration, velocity, mute, id] rows (smaller)")] = False,
        from_beat: float | None = None,
        to_beat: float | None = None,
        pitches: Annotated[list[int] | None, Field(description="[low, high] inclusive")] = None,
    ) -> dict:
        """All notes of a MIDI clip (beats, relative to the clip), with ids for edit_notes."""
        L = live()
        args: dict[str, Any] = {"clip": L.clip_spec(clip), "compact": compact}
        if from_beat is not None or to_beat is not None:
            a = from_beat if from_beat is not None else -1e7
            args["from_time"], args["time_span"] = a, (to_beat if to_beat is not None else 1e7) - a
        if pitches:
            args["from_pitch"], args["pitch_span"] = pitches[0], pitches[1] - pitches[0] + 1
        return L.call("notes.get", **args)

    @mcp.tool(title="Write notes", annotations=WRITE)
    @guarded
    def write_notes(
        clip: ClipRef,
        notes: NOTE_LIST,
        mode: Annotated[Literal["add", "replace"], Field(description="replace clears the clip's notes first")] = "add",
    ) -> dict:
        """Add notes to a MIDI clip, or replace all its notes. Any number of notes (sent in chunks)."""
        L = live()
        n = L._retry(lambda: L.client.add_notes(L.clip_spec(clip), notes, replace=(mode == "replace")))
        return {"written": n, "mode": mode}

    @mcp.tool(title="Edit notes", annotations=WRITE)
    @guarded
    def edit_notes(
        clip: ClipRef,
        changes: Annotated[list[dict[str, Any]], Field(description='[{"id": 12, "pitch": 62, "start": 1.0, '
                                                                      '"duration": 0.5, "velocity": 90, "mute": false, '
                                                                      '"probability": 0.8}] — ids from get_notes')],
    ) -> dict:
        """Change existing notes by id (pitch, timing, velocity, mute, probability)."""
        L = live()
        return L.call("notes.modify", clip=L.clip_spec(clip), notes=changes)

    @mcp.tool(title="Remove notes", annotations=DESTRUCTIVE)
    @guarded
    def remove_notes(
        clip: ClipRef,
        ids: list[int] | None = None,
        from_beat: float | None = None,
        to_beat: float | None = None,
        pitches: Annotated[list[int] | None, Field(description="[low, high] inclusive")] = None,
    ) -> dict:
        """Remove notes by id, or every note in a time / pitch range (no range = all notes)."""
        L = live()
        args: dict[str, Any] = {"clip": L.clip_spec(clip)}
        if ids is not None:
            args["ids"] = ids
        else:
            if from_beat is not None or to_beat is not None:
                a = from_beat if from_beat is not None else -1e7
                args["from_time"], args["time_span"] = a, (to_beat if to_beat is not None else 1e7) - a
            if pitches:
                args["from_pitch"], args["pitch_span"] = pitches[0], pitches[1] - pitches[0] + 1
        return L.call("notes.remove", **args)

    @mcp.tool(title="Transform notes", annotations=WRITE)
    @guarded
    def transform_notes(
        clip: ClipRef,
        quantize: Annotated[float | None, Field(description="Grid in beats (0.25 = 1/16)")] = None,
        quantize_strength: Annotated[float, Field(ge=0, le=1)] = 1.0,
        quantize_ends: bool = False,
        swing: Annotated[float | None, Field(ge=0, le=1, description="Delay off-beat grid notes by this share of a grid step")] = None,
        transpose: Annotated[int | None, Field(description="Semitones")] = None,
        velocity: Annotated[int | None, Field(ge=1, le=127, description="Set every velocity")] = None,
        velocity_scale: float | None = None,
        velocity_offset: int | None = None,
        humanize_timing: Annotated[float | None, Field(description="Random ± beats")] = None,
        humanize_velocity: Annotated[int | None, Field(description="Random ± velocity")] = None,
        legato: Annotated[bool, Field(description="Extend each note to the next note's start")] = False,
        stretch: Annotated[float | None, Field(gt=0, description="Multiply starts and durations")] = None,
        reverse: Annotated[bool, Field(description="Mirror in time within the clip's notes span")] = False,
        pitches: Annotated[list[int] | None, Field(description="Only notes in [low, high]")] = None,
        seed: int | None = None,
    ) -> dict:
        """Quantise, swing, transpose, set/scale velocities, humanise, legato, stretch or reverse a MIDI clip's notes
        (all in one pass, in that order)."""
        L = live()
        spec = L.clip_spec(clip)
        notes = L.call("notes.get", clip=spec)["notes"]
        rng = random.Random(seed)
        sel = [n for n in notes if not pitches or pitches[0] <= n["pitch"] <= pitches[1]]
        if quantize:
            g = float(quantize)
            for n in sel:
                q = round(n["start"] / g) * g
                end = n["start"] + n["duration"]
                n["start"] += (q - n["start"]) * quantize_strength
                if quantize_ends:
                    qe = max(n["start"] + g * 0.25, round(end / g) * g)
                    n["duration"] = max(1e-3, end + (qe - end) * quantize_strength - n["start"])
        if swing and quantize:
            g = float(quantize)
            for n in sel:
                k = round(n["start"] / g)
                if k % 2 == 1 and abs(n["start"] - k * g) < 1e-6:
                    n["start"] += swing * g
        for n in sel:
            if transpose:
                n["pitch"] = min(127, max(0, n["pitch"] + transpose))
            if velocity is not None:
                n["velocity"] = velocity
            if velocity_scale is not None:
                n["velocity"] = n["velocity"] * velocity_scale
            if velocity_offset is not None:
                n["velocity"] = n["velocity"] + velocity_offset
            if humanize_timing:
                n["start"] = max(0.0, n["start"] + rng.uniform(-humanize_timing, humanize_timing))
            if humanize_velocity:
                n["velocity"] = n["velocity"] + rng.randint(-humanize_velocity, humanize_velocity)
            n["velocity"] = int(min(127, max(1, round(n["velocity"]))))
            if stretch:
                n["start"] *= stretch
                n["duration"] *= stretch
        if legato and sel:
            starts = sorted({n["start"] for n in sel})
            for n in sel:
                nxt = next((s for s in starts if s > n["start"] + 1e-9), None)
                if nxt is not None:
                    n["duration"] = nxt - n["start"]
        if reverse and sel:
            lo = min(n["start"] for n in sel)
            hi = max(n["start"] + n["duration"] for n in sel)
            for n in sel:
                n["start"] = lo + hi - (n["start"] + n["duration"])
        changes = [{k: n[k] for k in ("id", "pitch", "start", "duration", "velocity")} for n in sel]
        if changes:
            L.call("notes.modify", clip=spec, notes=changes)
        return {"changed": len(changes)}

    @mcp.tool(title="Clip automation", annotations=WRITE)
    @guarded
    def clip_automation(
        clip: ClipRef,
        action: Literal["get", "set", "clear", "clear_all", "list"],
        parameter: Annotated[dict[str, Any] | None, Field(description='{"device": {"track": t, "name": "Auto Filter"}, '
                                                                         '"name": "Frequency"} or {"track": t, "mixer": '
                                                                         '"volume"|"pan"|"send:A"}')] = None,
        points: Annotated[list[list[Any]] | None, Field(description='set: [[beat, value], …] value raw or display text; '
                                                                       'steps hold until the next point')] = None,
        ramp: Annotated[float | None, Field(description="set: draw ramps between points in steps of this many beats")] = None,
        sample_every: Annotated[float, Field(description="get: read the envelope every N beats")] = 0.25,
        curve: Annotated[dict[str, Any] | None, Field(description='set: a shape instead of points: {"shape": "linear|sine|'
                                                                     'triangle|saw|square|exp|log|s_curve|ease_in|ease_out", '
                                                                     '"from": value, "to": value, "start": beat, "end": beat, '
                                                                     '"cycles": 1, "steps": 32}')] = None,
    ) -> dict:
        """Read, draw or clear a clip's automation envelope (session or arrangement clip) for a device or mixer
        parameter; list which parameters have envelopes."""
        L = live()
        if action == "set" and curve:
            points = curve_points(curve)
        args = drop_none({"clip": L.clip_spec(clip), "action": "list" if action == "list" else action, "param": parameter,
                          "points": points, "ramp": ramp, "sample_every": sample_every})
        return L.call("envelope.edit", **args)

    @mcp.tool(title="Warp markers", annotations=WRITE)
    @guarded
    def warp_markers(
        clip: ClipRef,
        action: Literal["get", "add", "move", "remove"] = "get",
        beat: Annotated[float | None, Field(description="The marker's clip beat (needed for add / move / remove)")] = None,
        sample_time: Annotated[float | None, Field(description="add: seconds in the file (omit: keep the timing)")] = None,
        to_beat: Annotated[float | None, Field(description="move: new beat time")] = None,
    ) -> dict:
        """List, add, move or remove warp markers of a warped audio clip. Live's last marker, `shadow`, is a hidden
        one it can't delete. To line a stem up with its song, use import_audio's like_clip instead."""
        L = live()
        spec = {"clip": L.clip_spec(clip)}

        def markers():
            return L.call("clip.info", clip=spec["clip"], warp_markers=True).get("warp_markers", [])
        if action == "get":
            return {"markers": markers()}
        if beat is None:
            raise LiveError("BAD_ARGS", f"{action} needs beat: the marker's clip beat (see action='get')")
        if action == "add":
            return {"markers": L.call("clip.add_warp_marker", clip=spec["clip"], beat=beat,
                                      **({"seconds": sample_time} if sample_time is not None else {}))["warp_markers"]}
        hit = next((m for m in markers() if abs(m["beat"] - beat) < 1e-6), None)
        if hit is not None and hit.get("shadow"):
            raise LiveError("BAD_ARGS", "That's Live's hidden shadow marker, which can't be moved or deleted. Leave "
                                        "it: it only carries the tempo after the last marker.")
        if action == "move":
            L.call("lom.call", target=spec, method="move_warp_marker", args=[beat, (to_beat or 0) - (beat or 0)])
        else:
            L.call("lom.call", target=spec, method="remove_warp_marker", args=[beat])
        return {"markers": markers()}
