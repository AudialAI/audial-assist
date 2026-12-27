"""Tracks, groups, mixer settings, scenes and launching — each tool is one round trip to Live where possible."""
from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import Field

from audial_live.client import LiveError
from audial_live.tools._common import DESTRUCTIVE, READ, WRITE, TrackRef, drop_none, guarded, obj
from audial_live.tools.content import audio_files, content_steps, gapless_note

MIX_KEYS = ("name", "color", "mute", "solo", "arm", "fold", "monitoring", "volume", "pan", "sends", "active",
            "crossfade", "input", "input_channel", "output", "output_channel", "back_to_arranger", "collapsed",
            "implicit_arm", "panning_mode", "split_left", "split_right", "crossfader", "cue_volume", "delay")

TRACK_SPEC = (
    'Each track: {"kind": "audio"|"midi"|"return", "name": str, "index": int (default end), "group": existing group '
    'track, "color": "#RRGGBB", "volume": "-6 dB" or 0..1, "pan": "25L"/"C"/-1..1, "mute", "solo", "arm", '
    '"monitoring": "in"|"auto"|"off", "input"/"output": routing name, "sends": {"A": "-12 dB"}, '
    '"devices": ["EQ Eight", {"preset": "/abs/file.vstpreset"}, {"uri": "..."}], '
    '"audio": {"file": "/abs.wav", "bar"|"beat": pos, "warp": false} (or a list of them), '
    '"midi": {"bar"|"beat": pos, "length": beats, "notes": [{"pitch","start","duration","velocity"}] | '
    '"file": "/abs.mid", "name": str} (or a list)}'
)


def track_steps(L, spec: dict, sid: str) -> list[dict]:
    """Batch steps that create one track and fill it. The new track is {"$obj": {"$ref": sid + "/ref"}}."""
    kind = spec.get("kind", "midi")
    create = drop_none({"kind": kind, "index": spec.get("index"), "group": spec.get("group"),
                        "name": spec.get("name"), "color": spec.get("color"), "position": spec.get("position")})
    steps = [{"id": sid, "op": "track.create", "args": create}]
    t = obj(f"{sid}/ref")
    mix = {k: spec[k] for k in MIX_KEYS if k in spec and k not in ("name", "color")}
    if mix:
        steps.append({"op": "track.set", "args": {"track": t, "props": mix}})
    steps += content_steps(L, t, spec, sid)
    return steps


def register(mcp, live):
    @mcp.tool(title="Create tracks (with content)", annotations=WRITE)
    @guarded
    def create_tracks(
        tracks: Annotated[list[dict[str, Any]], Field(description=TRACK_SPEC)],
    ) -> dict:
        """Create one or many tracks — with mixer settings, devices/presets, audio files and MIDI clips — in a
        single round trip. Use group to put tracks inside an existing group (see make_group for new groups)."""
        L = live()
        steps: list[dict] = []
        for i, spec in enumerate(tracks):
            steps += track_steps(L, spec, f"t{i}")
        res = L.batch(steps, timeout_s=300)["steps"]
        return drop_none({"created": [res[f"t{i}"] for i in range(len(tracks))],
                          "loaded": [v for k, v in res.items() if k.startswith("d") and v],
                          "note": gapless_note(audio_files(tracks))})

    @mcp.tool(title="Make a group", annotations=WRITE)
    @guarded
    def make_group(
        name: str,
        tracks: Annotated[list[dict[str, Any]] | None, Field(description="New tracks to create inside it (" + TRACK_SPEC + ")")] = None,
        color: str | None = None,
        template_group: Annotated[TrackRef | None, Field(description="An existing group to copy the shape from "
                                                                      "(default: the last group in the set)")] = None,
        index: Annotated[int | None, Field(description="Where the new group goes (default: after the template)")] = None,
    ) -> dict:
        """Create a NEW group track containing new tracks. Live's API cannot group tracks directly, so this
        duplicates an existing (empty-able) group, fills the copy with your tracks and removes the copied ones.
        The set needs at least one group track; if it has none, press Cmd+G (Ctrl+G) on any track once."""
        from audial_live.tools.groups import make_group_impl

        return make_group_impl(live(), name, tracks or [], color, template_group, index)

    @mcp.tool(title="Change tracks", annotations=WRITE)
    @guarded
    def set_tracks(
        updates: Annotated[list[dict[str, Any]], Field(description='[{"track": t, "name": .., "volume": "-6 dB", '
                                                                      '"pan": "C", "mute": bool, "solo": bool, "arm": bool, '
                                                                      '"fold": bool, "color": "#RRGGBB", "monitoring": '
                                                                      '"in|auto|off", "sends": {"A": "-12 dB"}, "active": '
                                                                      'bool, "crossfade": "a|none|b", "input": .., '
                                                                      '"input_channel": .., "output": .., "output_channel": .., '
                                                                      '"collapsed", "implicit_arm", "panning_mode": "stereo|split", '
                                                                      '"split_left"/"split_right", "delay"; master: "crossfader", '
                                                                      '"cue_volume"}]. Works for "master" and "return:A" too.')],
    ) -> dict:
        """Mixer, routing, colour, name, mute/solo/arm/fold for many tracks in one call."""
        steps = []
        for u in updates:
            if "track" not in u:
                raise LiveError("BAD_ARGS", "each update needs a track")
            props = {k: v for k, v in u.items() if k != "track"}
            unknown = set(props) - set(MIX_KEYS)
            if unknown:
                raise LiveError("BAD_ARGS", f"unknown track settings: {', '.join(sorted(unknown))}")
            steps.append({"op": "track.set", "args": {"track": u["track"], "props": props}})
        live().batch(steps)
        return {"updated": len(steps)}

    @mcp.tool(title="Delete tracks", annotations=DESTRUCTIVE)
    @guarded
    def delete_tracks(tracks: Annotated[list[int | str], Field(description="Indexes or names; a group takes its "
                                                                         "tracks with it")]) -> dict:
        """Delete tracks (resolved first, so indexes refer to the set before any deletion)."""
        steps = [{"id": f"f{i}", "op": "find", "args": {"target": {"track": t}}} for i, t in enumerate(tracks)]
        steps += [{"id": f"d{i}", "op": "track.delete", "args": {"track": obj(f"f{i}/$obj")}}
                  for i in range(len(tracks))]
        done = live().batch(steps)["steps"]
        kept = [done.get(f"d{i}") for i in range(len(tracks)) if done.get(f"d{i}")]  # kept so Assist can undo it
        out: dict = {"deleted": len(tracks) - len(kept)}
        if kept:
            out["kept"] = [n for k in kept for n in k.get("kept") or []]
            out["note"] = kept[0].get("message")
        return out

    @mcp.tool(title="Duplicate a track", annotations=WRITE)
    @guarded
    def duplicate_track(
        track: TrackRef,
        name: str | None = None,
        clips: Annotated[bool, Field(description="false: the copy without the original's clips (to play new notes "
                                                 "with this track's sound)")] = True,
    ) -> dict:
        """Duplicate a track (a group comes with its tracks). Returns the copy's index, its clip count and how its
        devices compare with the original's: `devices.match`, and each difference (a device missing, parameters Live
        lists on only one of them, values that differ). A copy that doesn't match isn't an exact copy."""
        return live().call("track.duplicate", **drop_none({"track": track, "name": name,
                                                          "clips": None if clips else False}))

    @mcp.tool(title="Read a track", annotations=READ)
    @guarded
    def get_track(
        track: TrackRef,
        include: list[Literal["clips", "devices", "mixer", "routing", "meters"]] | None = None,
        params: Annotated[bool, Field(description="Include every device parameter")] = False,
        available_routings: bool = False,
    ) -> dict:
        """Everything about one track: clips (session + arrangement), devices (with racks' chains), mixer with
        sends, routing, group membership, meters."""
        return live().call("track.info", track=track, include=include, params=params,
                           available_routings=available_routings)

    @mcp.tool(title="Scenes", annotations=WRITE)
    @guarded
    def edit_scenes(
        action: Literal["create", "delete", "duplicate", "set", "fire", "fire_as_selected", "capture"],
        scene: Annotated[int | str | None, Field(description="Scene index or name (create: insert position)")] = None,
        name: str | None = None,
        tempo: Annotated[float | None, Field(description="Scene tempo; 0 turns it off")] = None,
        time_signature: Annotated[str | None, Field(description='e.g. "3/4"')] = None,
        color: str | None = None,
        props: Annotated[dict[str, Any] | None, Field(description="Any other scene property, e.g. follow actions")] = None,
    ) -> dict:
        """Create, delete, duplicate, rename/recolour/set tempo or follow actions, fire, or capture playing clips
        into a new scene."""
        L = live()
        steps = []
        if action == "create":
            idx = -1 if scene is None else int(scene)
            steps.append({"id": "s", "op": "lom.call", "args": {"target": "song", "method": "create_scene", "args": [idx]}})
            target: Any = {"$obj": {"$ref": "s/$obj"}}
        elif action == "capture":
            steps.append({"op": "lom.call", "args": {"target": "song", "method": "capture_and_insert_scene"}})
            target = None
        else:
            if scene is None:
                raise LiveError("BAD_ARGS", "which scene?")
            steps.append({"id": "s", "op": "find", "args": {"target": {"scene": scene}}})
            target = {"$obj": {"$ref": "s/$obj"}}
            if action in ("delete", "duplicate"):
                steps.append({"id": "i", "op": "lom.get", "args": {"target": "song", "props": ["scenes"]}})
        props = dict(props or {})
        if name is not None:
            props["name"] = name
        if tempo is not None:
            props["tempo"] = float(tempo) if tempo > 0 else -1.0
        if color is not None:
            from audial_live.remote_script.Audial.ops_set import parse_color
            props["color"] = parse_color(color)
        if time_signature:
            num, den = (int(x) for x in time_signature.split("/"))
            props["signature_numerator"], props["signature_denominator"] = num, den
        if props and target is not None and action in ("create", "set"):
            steps.append({"op": "lom.set", "args": {"target": target, "props": props}})
        if action in ("fire", "fire_as_selected"):
            steps.append({"op": "lom.call", "args": {"target": target, "method": action}})
        res = L.batch(steps)["steps"]
        if action in ("delete", "duplicate"):
            ref = res["s"]["$obj"]
            idx = next(i for i, s in enumerate(res["i"]["scenes"]) if s["$obj"] == ref)
            L.call("lom.call", target="song", method="delete_scene" if action == "delete" else "duplicate_scene",
                   args=[idx])
            return {action: idx}
        return {"done": action}

    @mcp.tool(title="Launch and stop clips", annotations=WRITE)
    @guarded
    def launch(
        clips: Annotated[list[dict[str, Any]] | None, Field(description='Session clips to fire: [{"track": t, "slot": i}]')] = None,
        scene: Annotated[int | str | None, Field(description="Fire this scene")] = None,
        stop_tracks: Annotated[list[int | str] | None, Field(description="Stop all clips on these tracks")] = None,
        stop_all: bool = False,
        start_transport: Annotated[bool, Field(description="Also press play if stopped")] = False,
        jump: Annotated[dict[str, float] | None, Field(description='Jump inside the playing clip: {"track": beats}')] = None,
    ) -> dict:
        """Fire session clips or a scene, stop tracks or everything."""
        steps = []
        for c in clips or []:
            if "slot" not in c:
                raise LiveError("BAD_ARGS", "launch fires session clips: give track and slot")
            steps.append({"op": "lom.call", "args": {"target": {"slot": {"track": c["track"], "index": c["slot"]}},
                                                       "method": "fire"}})
        if scene is not None:
            steps.append({"op": "lom.call", "args": {"target": {"scene": scene}, "method": "fire"}})
        for t in stop_tracks or []:
            steps.append({"op": "lom.call", "args": {"target": {"track": t}, "method": "stop_all_clips"}})
        if stop_all:
            steps.append({"op": "lom.call", "args": {"target": "song", "method": "stop_all_clips", "args": [0]}})
        if start_transport:
            steps.append({"op": "lom.call", "args": {"target": "song", "method": "continue_playing"}})
        for t, beats in (jump or {}).items():
            tk: Any = int(t) if str(t).lstrip("-").isdigit() else t
            steps.append({"op": "lom.call", "args": {"target": {"track": tk}, "method": "jump_in_running_session_clip",
                                                       "args": [float(beats)]}})
        if not steps:
            raise LiveError("BAD_ARGS", "nothing to launch or stop")
        live().batch(steps)
        return {"done": len(steps)}
