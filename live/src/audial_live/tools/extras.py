"""Set data, groove pool, property watches, arrangement time edits, clip actions, conversions, send/return setup,
take lanes and session recording."""
from __future__ import annotations

from typing import Annotated, Any, Literal

from mcp.server.mcpserver.exceptions import ToolError
from pydantic import Field

from audial_live.client import LiveError
from audial_live.tools._common import DESTRUCTIVE, READ, WRITE, Bar, Beat, ClipRef, TrackRef, drop_none, guarded, obj
from audial_live.tools.content import device_args


def register(mcp, live):
    @mcp.tool(title="Data stored in the set", annotations=WRITE)
    @guarded
    def set_data(
        key: str,
        value: Annotated[str | None, Field(description="Omit to read")] = None,
        track: Annotated[TrackRef | None, Field(description="Store on a track instead of the song")] = None,
    ) -> dict:
        """Read or store a text value inside the Live Set (saved with the .als), on the song or on a track."""
        L = live()
        target = {"track": track} if track is not None else "song"
        if value is not None and key.startswith("audial."):
            raise ToolError("keys starting with audial. are reserved for the Audial Assist app")
        if value is None:
            return {"key": key, "value": L.call("lom.call", target=target, method="get_data", args=[key, None])}
        L.call("lom.call", target=target, method="set_data", args=[key, value])
        return {"key": key, "stored": True}

    @mcp.tool(title="Groove pool", annotations=WRITE)
    @guarded
    def groove_pool(
        action: Literal["list", "set"] = "list",
        groove: Annotated[int | None, Field(description="Groove index (set)")] = None,
        base: Annotated[int | None, Field(description="Base grid enum")] = None,
        timing: Annotated[float | None, Field(ge=0, le=1)] = None,
        velocity: Annotated[float | None, Field(ge=-1, le=1)] = None,
        random: Annotated[float | None, Field(ge=0, le=1)] = None,
        quantize: Annotated[float | None, Field(ge=0, le=1)] = None,
    ) -> Any:
        """List the grooves in the groove pool or change one (timing, velocity, random, quantise amounts)."""
        L = live()
        if action == "list":
            return L.call("lom.list", target="song", attr="groove_pool.grooves",
                          props=["name", "base", "timing_amount", "velocity_amount", "random_amount",
                                 "quantization_amount"])
        if groove is None:
            raise LiveError("BAD_ARGS", "which groove?")
        props = drop_none({"base": base, "timing_amount": timing, "velocity_amount": velocity, "random_amount": random,
                           "quantization_amount": quantize})
        L.call("lom.set", target=f"song.groove_pool.grooves[{int(groove)}]", props=props)
        return {"updated": groove}

    @mcp.tool(title="Watch for changes", annotations=READ)
    @guarded
    def watch(
        action: Literal["add", "remove", "changes"],
        target: Annotated[str | dict[str, Any] | None, Field(description='What to watch: "song", {"track": t}, '
                                                                            '{"param": {...}}, a path …')] = None,
        prop: Annotated[str | None, Field(description="e.g. tempo, is_playing, current_song_time, name, mute, value, "
                                                       "playing_slot_index, output_meter_level")] = None,
        id: str | None = None,
    ) -> dict:
        """Watch any property in Live: changes are recorded inside Live as they happen (no polling of Live)
        and returned, with timestamps, by action=changes."""
        L = live()
        if action == "add":
            return L.call("observe.add", **drop_none({"target": target, "prop": prop, "id": id}))
        if action == "remove":
            return L.call("observe.remove", **drop_none({"id": id}))
        return L.call("observe.changes")

    @mcp.tool(title="Edit arrangement time", annotations=DESTRUCTIVE)
    @guarded
    def arrangement_time(
        action: Literal["delete", "duplicate", "insert_silence"],
        start_bar: Bar = None,
        end_bar: Bar = None,
        start_beat: Beat = None,
        end_beat: Beat = None,
    ) -> dict:
        """Delete a span of arrangement time (later clips move earlier), duplicate a span right after itself
        (later clips move later), or insert silence (clips from the start move later), on every track, as one undo
        step. Clips move; track automation and locators stay put. Edit points must fall between clips (Live's API
        can't split a clip) — the error lists any clip that crosses one."""
        L = live()
        a = L.to_beats(start_bar, start_beat)
        b = L.to_beats(end_bar, end_beat)
        if b <= a:
            raise LiveError("BAD_ARGS", "the end must be after the start")
        out = L.call("arrangement.time", action=action, start=a, length=b - a)
        return dict(out, start_bar=L.to_bar(a), end_bar=L.to_bar(b))

    @mcp.tool(title="Clip actions", annotations=WRITE)
    @guarded
    def clip_action(
        clip: ClipRef,
        action: Literal["fire", "stop", "crop", "duplicate_loop", "duplicate_region", "select_all_notes",
                        "deselect_all_notes", "selected_notes", "move", "move_playing_position", "scrub", "stop_scrub",
                        "press_launch", "release_launch", "quantize", "beat_to_sample", "sample_to_beat"],
        to_bar: Annotated[Bar, Field(description="move: new arrangement position")] = None,
        to_beat: Beat = None,
        position: Annotated[float | None, Field(description="scrub / move_playing_position / conversions (beats or "
                                                             "samples); duplicate_region: destination beat")] = None,
        region: Annotated[list[float] | None, Field(description="duplicate_region: [start, length] in beats")] = None,
        transpose: Annotated[int, Field(description="duplicate_region: semitones")] = 0,
        grid: Annotated[int, Field(description="quantize: Live's grid enum (1 = 1/4, 2 = 1/8, 5 = 1/16, 8 = 1/32)")] = 5,
        amount: Annotated[float, Field(ge=0, le=1)] = 1.0,
    ) -> Any:
        """Launch/stop, crop to the loop, double the loop, duplicate a region, select notes, read the selection,
        move an arrangement clip, scrub, press the launch button, Live's own quantise, beat↔sample conversion."""
        L = live()
        spec = L.clip_spec(clip)
        target = {"clip": spec}

        def call(method, args=None):
            return L.call("lom.call", target=target, method=method, args=args or [])

        if action == "move":
            new = L.to_beats(to_bar, to_beat)
            info = L.call("clip.move", clip=spec, to=new)
            return {"moved_to_bar": L.to_bar(new), "clip": info and {k: info.get(k) for k in ("ref", "name", "start_time")}}
        simple = {"fire": "fire", "stop": "stop", "crop": "crop", "duplicate_loop": "duplicate_loop",
                  "select_all_notes": "select_all_notes", "deselect_all_notes": "deselect_all_notes",
                  "stop_scrub": "stop_scrub"}
        if action in simple:
            return {"done": action, "result": call(simple[action])}
        if action == "selected_notes":
            res = L.call("lom.call", target=target, method="get_selected_notes_extended")
            return {"notes": res}
        if action == "duplicate_region":
            if not region:
                raise LiveError("BAD_ARGS", "duplicate_region needs region [start, length]")
            return {"done": action, "result": call("duplicate_region", [region[0], region[1], position or 0.0, -1, transpose])}
        if action == "move_playing_position":
            return {"result": call("move_playing_pos", [position or 0.0])}
        if action == "scrub":
            return {"result": call("scrub", [position or 0.0])}
        if action in ("press_launch", "release_launch"):
            return {"result": call("set_fire_button_state", [action == "press_launch"])}
        if action == "quantize":
            return {"result": call("quantize", [grid, amount])}
        if action == "beat_to_sample":
            return {"sample_time": call("beat_to_sample_time", [position or 0.0])}
        return {"beat_time": call("sample_to_beat_time", [position or 0.0])}

    @mcp.tool(title="Convert audio / Simpler", annotations=WRITE)
    @guarded
    def convert(
        kind: Literal["audio_to_midi_drums", "audio_to_midi_harmony", "audio_to_midi_melody", "simpler_track",
                      "slices_to_drum_rack"],
        clip: Annotated[ClipRef | None, Field(description="An audio clip (audio_to_midi_*, simpler_track)")] = None,
        device: Annotated[dict[str, Any] | None, Field(description="A Simpler in slicing mode (slices_to_drum_rack)")] = None,
    ) -> dict:
        """Live's own conversions (not Audial's): audio → new MIDI track (drums / harmony / melody), audio clip →
        MIDI track with Simpler, sliced Simpler → Drum Rack. Converts the whole clip: for some bars, or when the user
        names Audial, use Audial's generate_midi on an export_clip_audio excerpt. Waits for Live; `created` is the
        new track (disarmed), playing the whole clip's notes."""
        L = live()
        args = drop_none({"kind": kind, "clip": L.clip_spec(clip) if clip else None, "device": device})
        return L.call("convert", _timeout=180, **args)

    @mcp.tool(title="Send / return setup", annotations=WRITE)
    @guarded
    def send_return(
        effect: Annotated[str, Field(description="Effect (or preset) for the new return, e.g. 'Reverb'")],
        name: str | None = None,
        sources: Annotated[list[int | str] | None, Field(description="Tracks that send to it")] = None,
        level: Annotated[float | str, Field(description="Send level 0..1 or '-12 dB'")] = "-12 dB",
    ) -> dict:
        """Create a return track with an effect on it, name it, and set sends from the listed tracks — the effect
        goes on the new return track itself."""
        L = live()
        steps = [{"id": "r", "op": "track.create", "args": drop_none({"kind": "return", "name": name})}]
        steps.append({"id": "d", "op": "device.load", "args": device_args(obj("r/ref"), effect)})
        res = L.batch(steps, timeout_s=60)["steps"]
        letter = chr(65 + res["r"]["return_index"])
        if sources:
            L.batch([{"op": "track.set", "args": {"track": t, "props": {"sends": {letter: level}}}} for t in sources])
        return {"return": letter, "name": res["r"]["name"], "devices": res["d"].get("devices"),
                "sends_from": sources or []}

    @mcp.tool(title="Take lanes", annotations=WRITE)
    @guarded
    def take_lanes(track: TrackRef, action: Literal["list", "create"] = "list") -> Any:
        """List a track's take lanes (comping) or add one."""
        L = live()
        if action == "create":
            L.call("lom.call", target={"track": track}, method="create_take_lane")
        return L.call("lom.list", target={"track": track}, attr="take_lanes", props=["name"])

    @mcp.tool(title="Session recording", annotations=WRITE)
    @guarded
    def session_record(
        length_bars: Annotated[float | None, Field(description="Stop automatically after this many bars")] = None,
    ) -> dict:
        """Start a new session recording in the selected scene (Live's Session Record), optionally a fixed length."""
        L = live()
        args = [L.beats_per_bar() * length_bars] if length_bars else []
        L.call("lom.call", target="song", method="trigger_session_record", args=args)
        return {"recording": True, "length_beats": args[0] if args else None}
