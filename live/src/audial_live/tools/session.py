"""Status, whole-set reads, transport and song settings, the view, and the raw escape hatches."""
from __future__ import annotations

import json
import time
from typing import Annotated, Any, Literal

from pydantic import Field

from audial_live.client import NOT_RUNNING_MSG, LiveError
from audial_live.tools._common import DESTRUCTIVE, READ, WRITE, Bar, Beat, TrackRef, drop_none, guarded

LAUNCH_Q = {"none": 0, "8 bars": 1, "4 bars": 2, "2 bars": 3, "1 bar": 4, "1/2": 5, "1/2t": 6, "1/4": 7, "1/4t": 8,
            "1/8": 9, "1/8t": 10, "1/16": 11, "1/16t": 12, "1/32": 13}
RECORD_Q = {"none": 0, "1/4": 1, "1/8": 2, "1/8t": 3, "1/8+1/8t": 4, "1/16": 5, "1/16t": 6, "1/16+1/16t": 7, "1/32": 8}
NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
ACTIONS = {
    "play": ("song", "start_playing", []), "continue": ("song", "continue_playing", []),
    "stop": ("song", "stop_playing", []), "stop_all_clips": ("song", "stop_all_clips", [0]),
    "tap_tempo": ("song", "tap_tempo", []), "undo": ("song", "undo", []), "redo": ("song", "redo", []),
    "capture_midi": ("song", "capture_midi", [0]), "next_cue": ("song", "jump_to_next_cue", []),
    "prev_cue": ("song", "jump_to_prev_cue", []), "toggle_cue": ("song", "set_or_delete_cue", []),
    "re_enable_automation": ("song", "re_enable_automation", []), "play_selection": ("song", "play_selection", []),
    "capture_scene": ("song", "capture_and_insert_scene", []),
    "begin_undo_step": ("song", "begin_undo_step", []), "end_undo_step": ("song", "end_undo_step", []),
}
# The most get_set answers with, in characters of indented JSON (as the assistant receives it). Claude Code refuses an
# answer over about 25,000 tokens and leaves it in a file the assistant has to dig through, one command at a time.
GET_SET_BUDGET = 60_000
IDS_NOTE = ("While Live stays open, a track's #id stays the same when tracks are added, deleted or moved (its index "
            "doesn't): address tracks by id, e.g. track=\"#12\".")
OUTLINE_NOTE = ("This set is too big to list in full, so tracks are an outline: index, #id, name, [kind], indented "
                "under their group. For volume, pan, colour, devices or clips, call get_set again with group=<a "
                "group's index> or name=<part of track names> (both can be combined). " + IDS_NOTE)
GROUPS_NOTE = ("This set is too big to list even as an outline, so only groups are shown, with how many tracks each "
               "holds. Call get_set again with group=<a group's index> or name=<part of track names> for its tracks. "
               + IDS_NOTE)


def _size(d: dict) -> int:
    return len(json.dumps(d, indent=2, default=str, ensure_ascii=False))


def _subtree(tracks: list[dict], root: int) -> set[int]:
    """The group's index and every track inside it, at any depth (a group always comes before its tracks)."""
    keep = {root}
    for t in tracks:
        if t.get("group") in keep:
            keep.add(t["i"])
    return keep


def _outline(tracks: list[dict], groups_only: bool) -> str:
    depth: dict[int, int] = {}
    lines = []
    for t in tracks:
        d = depth[t["group"]] + 1 if t.get("group") in depth else 0
        depth[t["i"]] = d
        if groups_only and t.get("kind") != "group":
            continue
        ident = f' #{t["ref"]}' if t.get("ref") is not None else ""
        line = f'{"  " * d}{t["i"]}{ident} {t.get("name", "")} [{t.get("kind", "?")}]'
        if groups_only:
            line += f" · {len(_subtree(tracks, t['i'])) - 1} tracks"
        else:
            line += "".join(f" {f}d" if f != "solo" else " soloed" for f in ("mute", "solo") if t.get(f))
            if t.get("devices"):
                line += " · " + ", ".join(str(x) for x in t["devices"])
        lines.append(line)
    return "\n".join(lines)


def _fit(snap: dict, tracks: list[dict]) -> dict:
    """The snapshot with these tracks in full when it fits; otherwise an outline, or only the groups."""
    full = {**snap, "tracks": tracks}
    if _size(full) <= GET_SET_BUDGET:
        return full
    rest = {k: v for k, v in snap.items() if k != "tracks"}
    for groups_only, note in ((False, OUTLINE_NOTE), (True, GROUPS_NOTE)):
        out = {**rest, "track_count": len(tracks), "outline": _outline(tracks, groups_only), "note": note}
        if _size(out) <= GET_SET_BUDGET or groups_only:
            return out
    return out  # unreachable


FILLER = frozenset(("my", "the", "track", "tracks", "on", "a", "an", "of", "in", "number", "#"))


def _search(tracks: list[dict], query: str) -> list[dict]:
    """Tracks whose name contains `query`; when none does, tracks where every word of it is in the name, is the
    track's index, or is in one of its clip names, each with `matched` saying how."""
    q = query.casefold().strip()
    hits = [t for t in tracks if q in str(t.get("name", "")).casefold()]
    if hits:
        return hits
    words = [w for w in q.replace("#", " ").split() if w not in FILLER]
    out = []
    for t in tracks:
        tname = str(t.get("name", "")).casefold()
        clips = [c.get("name") or "" for c in t.get("session") or []] + [c[2] for c in t.get("arrangement") or []
                                                                           if len(c) > 2]
        how = []
        for w in words:
            if w in tname:
                continue
            if w.isdigit() and int(w) == t.get("i"):
                how.append(f"index {w}")
                continue
            clip = next((c for c in clips if w in str(c).casefold()), None)
            if clip is None:
                break
            how.append(f"clip '{clip}'")
        else:
            if words:
                out.append(dict(t, matched=", ".join(how) or "name"))
    return out


VIEWS = {"arrangement": "Arranger", "session": "Session", "detail": "Detail", "clip": "Detail/Clip",
         "devices": "Detail/DeviceChain", "browser": "Browser"}


def register(mcp, live):
    @mcp.tool(title="Live status", annotations=READ)
    @guarded
    def live_status() -> dict:
        """Is Live reachable? Versions, features, tempo, transport, focused view, and the round-trip time.

        Call this first if anything fails; it explains how to switch the Audial control surface on."""
        L = live()
        try:
            hello = L.client.connect()
        except LiveError as e:
            return {"connected": False, "problem": e.message, "fix": NOT_RUNNING_MSG}
        t0 = time.perf_counter()
        L.call("ping")
        rtt = (time.perf_counter() - t0) * 1000
        return {"connected": True, "round_trip_ms": round(rtt, 1), "script_version": hello.get("script_version"),
                "live_version": hello.get("live_version"), "features": hello.get("features"), "song": L.song(True)}

    @mcp.tool(title="What's selected in Live", annotations=READ)
    @guarded
    def live_context() -> dict:
        """Tempo, play state, the selected track and clip in Live right now. Call it before acting on 'this
        clip/track'. detail_clip is the clip shown in Live's clip view; clip_notes counts its notes.
        producer_changes: what the producer changed in Live by hand since your last reply (said once)."""
        L = live()
        out = L.call("context.get")
        try:
            ch = L.call("mirror.changes", mark=False)
        except LiveError:
            return out  # a control surface from before the mirror
        if ch.get("read_id") is not None:
            L.call("mirror.accept", read_id=ch["read_id"])
        if ch.get("during"):
            out["producer_changes_while_you_worked"] = ch["during"]
        if ch.get("baseline") and ch.get("lines"):
            out["producer_changes"] = ch["lines"]
        return out

    @mcp.tool(title="Read the whole set", annotations=READ)
    @guarded
    def get_set(
        include: Annotated[list[Literal["clips", "sends", "routing", "meters"]] | None,
                           Field(description="Extra detail per track")] = None,
        scenes: bool = True,
        group: Annotated[int | None, Field(description="Only this group track and every track inside it")] = None,
        name: Annotated[str | None, Field(description=(
            "Only tracks whose name contains this (any case); failing that, tracks matching every word by name, "
            "index or clip name (see `matched`)"))] = None,
    ) -> dict:
        """Every track (index, name, kind audio/midi/group, group parent, fold, mute/solo/arm, colour, volume,
        pan, device names), returns, master, scenes, cue points and song settings — in one call.

        include=["clips"] adds session clips and arrangement clips ([start_beat, end_beat, name], and "muted" when
        the clip is deactivated). A set too big to list in full comes back as an outline of its groups and tracks
        (index, name, kind); group= and name= then give full detail for part of it. Deleted tracks kept for undo
        are under `kept`."""
        inc = list(include or [])
        search = bool(name) and "clips" not in inc  # clip names are searched too
        snap = live().call("set.snapshot", include=inc + (["clips"] if search else []), scenes=scenes)
        tracks = [t for t in snap.get("tracks") or [] if not t.get("kept")]
        kept = [t for t in (snap.get("tracks") or []) + (snap.get("returns") or []) if t.get("kept")]
        if kept:  # deleted while Assist records, kept muted so it can undo that: not part of the set to work on
            snap = {**snap, "kept": kept}
            if "returns" in snap:
                snap["returns"] = [t for t in snap["returns"] if not t.get("kept")]
        if group is not None:
            g = next((t for t in tracks if t.get("i") == group), None)
            if g is None or g.get("kind") != "group":
                raise LiveError("BAD_ARGS", f"Track {group} isn't a group. The outline marks groups [group].")
            keep = _subtree(tracks, group)
            tracks = [t for t in tracks if t.get("i") in keep]
        if name:
            tracks = _search(tracks, name)
            if search:
                tracks = [{k: v for k, v in t.items() if k not in ("session", "arrangement")} for t in tracks]
        return _fit(snap, tracks)

    @mcp.tool(title="Transport and song settings", annotations=WRITE)
    @guarded
    def transport(
        action: Annotated[Literal[
            "play", "continue", "stop", "stop_all_clips", "tap_tempo", "undo", "redo", "capture_midi", "next_cue",
            "prev_cue", "toggle_cue", "re_enable_automation", "play_selection", "capture_scene", "record_on",
            "record_off", "session_record_on", "session_record_off", "back_to_arrangement", "begin_undo_step",
            "end_undo_step"] | None,
            Field(description="Done after the settings below")] = None,
        position_bar: Bar = None,
        position_beat: Beat = None,
        tempo: Annotated[float | None, Field(ge=20, le=999)] = None,
        time_signature: Annotated[str | None, Field(description='e.g. "3/4"')] = None,
        loop: bool | None = None,
        loop_start_bar: float | None = None,
        loop_end_bar: float | None = None,
        metronome: bool | None = None,
        overdub: Annotated[bool | None, Field(description="Arrangement overdub")] = None,
        punch_in: bool | None = None,
        punch_out: bool | None = None,
        launch_quantization: Annotated[str | None, Field(description="none, 8 bars, 4 bars, 2 bars, 1 bar, 1/2, "
                                                                        "1/2t, 1/4, 1/4t, 1/8, 1/8t, 1/16, 1/16t, 1/32")] = None,
        record_quantization: Annotated[str | None, Field(description="none, 1/4, 1/8, 1/8t, 1/8+1/8t, 1/16, 1/16t, "
                                                                        "1/16+1/16t, 1/32")] = None,
        swing: Annotated[float | None, Field(ge=0, le=1, description="Groove pool swing amount 0..1")] = None,
        groove_amount: Annotated[float | None, Field(ge=0, le=1.3)] = None,
        follow: Annotated[bool | None, Field(description="Arrangement follows playback")] = None,
        root_note: Annotated[str | int | None, Field(description="Scale root: C, C#, … or 0–11")] = None,
        scale: Annotated[str | None, Field(description="Scale name, e.g. Major, Minor, Dorian")] = None,
        session_automation_record: bool | None = None,
        nudge: Annotated[Literal["up", "down"] | None, Field(description="Tempo nudge (hold one tick)")] = None,
        link: Annotated[bool | None, Field(description="Ableton Link on/off")] = None,
        link_start_stop_sync: bool | None = None,
        count_in: Annotated[Literal["none", "1 bar", "2 bars", "4 bars"] | None, Field(description="Record count-in")] = None,
        jump_to_cue: Annotated[int | str | None, Field(description="Locator index or name")] = None,
        jump_by: Annotated[float | None, Field(description="Move the playhead by this many beats")] = None,
    ) -> dict:
        """Play / stop / record / undo and set tempo, time signature, loop, metronome, punch, quantisation,
        swing, scale and position — any combination in one call. Returns the song state afterwards."""
        L = live()
        props: dict[str, Any] = {}
        bpb = None  # bars in this call use the new time signature when it changes too
        if tempo is not None:
            props["tempo"] = float(tempo)
        if time_signature:
            try:
                num, den = (int(x) for x in time_signature.split("/"))
            except ValueError:
                raise LiveError("BAD_ARGS", 'time_signature looks like "3/4"')
            props["signature_numerator"], props["signature_denominator"] = num, den
            bpb = num * 4.0 / den
        for key, v in (("loop", loop), ("metronome", metronome), ("arrangement_overdub", overdub),
                       ("punch_in", punch_in), ("punch_out", punch_out), ("swing_amount", swing),
                       ("groove_amount", groove_amount), ("session_automation_record", session_automation_record),
                       ("scale_name", scale)):
            if v is not None:
                props[key] = v
        if launch_quantization is not None:
            props["clip_trigger_quantization"] = _choice(LAUNCH_Q, launch_quantization, "launch_quantization")
        if record_quantization is not None:
            props["midi_recording_quantization"] = _choice(RECORD_Q, record_quantization, "record_quantization")
        if root_note is not None:
            props["root_note"] = root_note if isinstance(root_note, int) else _note_index(root_note)
        if loop_start_bar is not None or loop_end_bar is not None:
            s = L.song()
            start = L.to_beats(loop_start_bar, beats_per_bar=bpb) if loop_start_bar is not None else s["loop_start"]
            end = (L.to_beats(loop_end_bar, beats_per_bar=bpb) if loop_end_bar is not None
                   else s["loop_start"] + s["loop_length"])
            if end <= start:
                raise LiveError("BAD_ARGS", "loop end must be after loop start")
            props["loop_start"], props["loop_length"] = start, end - start
        if position_bar is not None or position_beat is not None:
            props["current_song_time"] = L.to_beats(position_bar, position_beat, beats_per_bar=bpb)
        if link is not None:
            props["is_ableton_link_enabled"] = link
        if link_start_stop_sync is not None:
            props["is_ableton_link_start_stop_sync_enabled"] = link_start_stop_sync
        if count_in is not None:
            props["count_in_duration"] = ["none", "1 bar", "2 bars", "4 bars"].index(count_in)
        steps = []
        if props:
            steps.append({"op": "lom.set", "args": {"target": "song", "props": props}})
        if jump_to_cue is not None:
            steps.append({"op": "lom.call", "args": {"target": {"cue": jump_to_cue}, "method": "jump"}})
        if jump_by is not None:
            steps.append({"op": "lom.call", "args": {"target": "song", "method": "jump_by", "args": [float(jump_by)]}})
        if follow is not None:
            steps.append({"op": "lom.set", "args": {"target": "song_view", "props": {"follow_song": follow}}})
        if nudge:
            steps.append({"op": "lom.set", "args": {"target": "song", "props": {f"nudge_{nudge}": True}}})
        if action in ACTIONS:
            target, method, args = ACTIONS[action]
            steps.append({"op": "lom.call", "args": {"target": target, "method": method, "args": args}})
        elif action in ("record_on", "record_off"):
            steps.append({"op": "lom.set", "args": {"target": "song", "props": {"record_mode": action == "record_on"}}})
        elif action in ("session_record_on", "session_record_off"):
            steps.append({"op": "lom.set", "args": {"target": "song", "props": {
                "session_record": action == "session_record_on"}}})
        elif action == "back_to_arrangement":
            steps.append({"op": "lom.set", "args": {"target": "song", "props": {"back_to_arranger": False}}})
        steps.append({"id": "song", "op": "song.info"})
        return L.batch(steps, keep=["song"])["steps"]["song"]

    @mcp.tool(title="View and selection", annotations=WRITE)
    @guarded
    def view(
        focus: Annotated[Literal["arrangement", "session", "detail", "clip", "devices", "browser"] | None,
                         Field(description="Bring this view to the front")] = None,
        show: list[Literal["arrangement", "session", "detail", "clip", "devices", "browser"]] | None = None,
        hide: list[Literal["detail", "browser"]] | None = None,
        select_track: TrackRef | None = None,
        select_scene: int | str | None = None,
        select_clip: Annotated[dict[str, Any] | None, Field(description="A clip spec; shows it in the clip view")] = None,
        select_device: Annotated[dict[str, Any] | None, Field(description='{"track": t, "index": i} or name')] = None,
        draw_mode: bool | None = None,
        zoom: Annotated[Literal["in", "out"] | None, Field(description="Zoom the arrangement")] = None,
        scroll: Annotated[Literal["up", "down", "left", "right"] | None, Field(description="Scroll the focused view")] = None,
        select_instrument: Annotated[TrackRef | None, Field(description="Select and show this track's instrument")] = None,
        hotswap: Annotated[bool, Field(description="Toggle the browser's hot-swap mode")] = False,
    ) -> dict:
        """Switch or show views, select a track, scene, clip, device or instrument, draw mode, zoom, scroll,
        hot-swap. Returns which views are visible and focused."""
        L = live()
        steps = []
        for name in show or []:
            steps.append({"op": "lom.call", "args": {"target": "app_view", "method": "show_view", "args": [VIEWS[name]]}})
        for name in hide or []:
            steps.append({"op": "lom.call", "args": {"target": "app_view", "method": "hide_view", "args": [VIEWS[name]]}})
        if focus:
            steps.append({"op": "lom.call", "args": {"target": "app_view", "method": "focus_view", "args": [VIEWS[focus]]}})
        if select_track is not None:
            steps.append({"op": "lom.set", "args": {"target": "song_view", "props": {"selected_track": {"track": select_track}}}})
        if select_scene is not None:
            steps.append({"op": "lom.set", "args": {"target": "song_view", "props": {"selected_scene": {"scene": select_scene}}}})
        if select_clip is not None:
            spec = L.clip_spec(select_clip)
            steps.append({"op": "lom.set", "args": {"target": "song_view", "props": {"detail_clip": {"clip": spec}}}})
            if "slot" in spec:
                steps.append({"op": "lom.set", "args": {"target": "song_view", "props": {
                    "highlighted_clip_slot": {"slot": {"track": spec["track"], "index": spec["slot"]}}}}})
        if select_device is not None:
            steps.append({"op": "lom.call", "args": {"target": "song_view", "method": "select_device",
                                                       "args": [{"device": select_device}]}})
        if draw_mode is not None:
            steps.append({"op": "lom.set", "args": {"target": "song_view", "props": {"draw_mode": draw_mode}}})
        if zoom:
            steps.append({"op": "lom.call", "args": {"target": "app_view", "method": "zoom_view",
                                                       "args": [2 if zoom == "in" else 3, "Arranger", False]}})
        if scroll:
            d = {"up": 0, "down": 1, "left": 2, "right": 3}[scroll]
            steps.append({"op": "lom.call", "args": {"target": "app_view", "method": "scroll_view", "args": [d, "", False]}})
        if select_instrument is not None:
            steps.append({"op": "lom.call", "args": {"target": {"track": select_instrument, "path": "view"},
                                                       "method": "select_instrument"}})
        if hotswap:
            steps.append({"op": "lom.call", "args": {"target": "app_view", "method": "toggle_browse"}})
        steps.append({"id": "song", "op": "song.info"})
        for name, v in VIEWS.items():
            steps.append({"id": "v:" + name, "op": "lom.call", "optional": True,
                          "args": {"target": "app_view", "method": "is_view_visible", "args": [v]}})
        res = L.batch(steps)["steps"]
        s = res["song"]
        return {"focused_view": s.get("focused_view"), "selected_track": s.get("selected_track"),
                "selected_scene": s.get("selected_scene"), "detail_clip": s.get("detail_clip"),
                "visible": {k[2:]: v for k, v in res.items() if k.startswith("v:") and v is not None}}

    @mcp.tool(title="Run a batch of raw ops", annotations=DESTRUCTIVE)
    @guarded
    def run_batch(
        steps: Annotated[list[dict[str, Any]], Field(description='[{"id": "a", "op": "track.create", "args": {...}}, '
                                                                    '{"op": "track.set", "args": {"track": {"$obj": '
                                                                    '{"$ref": "a/ref"}}, ...}}]')],
        stop_on_error: bool = True,
    ) -> dict:
        """Many low-level ops in ONE round trip to Live (the fastest path for big jobs). Later steps use earlier
        results via {"$ref": "step_id/field/0"}. Ops: lom.get/set/call/list/dir, find, param.get/set, params.set,
        set.snapshot, song.info, track.info/create/delete/duplicate/set, clip.info/create/delete/duplicate/set,
        notes.add/get/remove/replace/modify, device.info, device.load, browser.roots/list/search/load/preview,
        audio.import, audio.clip_source, wait.until, transport.play_range, dev.stats."""
        return live().batch(steps, stop_on_error=stop_on_error, timeout_s=120)

    @mcp.tool(title="Live object model (generic)", annotations=DESTRUCTIVE)
    @guarded
    def live_api(
        action: Literal["get", "set", "call", "list", "dir"],
        target: Annotated[str | dict[str, Any], Field(description='Path like "song.tracks[0].mixer_device.volume" '
                                                                     '(roots: song, app, browser, song_view, app_view) '
                                                                     'or {"track": t} / {"clip": {...}} / {"device": {...}} '
                                                                     '/ {"$obj": n}, optionally with "path"')],
        props: Annotated[list[str] | dict[str, Any] | None, Field(description="get/list: names; set: {name: value}")] = None,
        method: str | None = None,
        args: list[Any] | None = None,
        attr: Annotated[str | None, Field(description="list: the list attribute, e.g. tracks")] = None,
    ) -> Any:
        """Read, set or call anything in Live's object model — for whatever the dedicated tools don't cover.
        dir lists an object's properties and methods."""
        L = live()
        if action == "get":
            return L.call("lom.get", target=target, props=props, lenient=True)
        if action == "set":
            if not isinstance(props, dict):
                raise LiveError("BAD_ARGS", "set needs props as {name: value}")
            return L.call("lom.set", target=target, props=props)
        if action == "call":
            return L.call("lom.call", target=target, method=method, args=args or [])
        if action == "list":
            return L.call("lom.list", **drop_none({"target": target, "attr": attr, "props": props}))
        return L.call("lom.dir", target=target)

    @mcp.tool(title="Speed and diagnostics", annotations=READ)
    @guarded
    def live_stats() -> dict:
        """Tick intervals, per-op timings and queue depth inside Live — for checking performance."""
        return live().call("dev.stats")


def _choice(table: dict, value: str, what: str) -> int:
    key = str(value).strip().lower()
    if key not in table:
        raise LiveError("BAD_ARGS", f"{what} must be one of: {', '.join(table)}")
    return table[key]


def _note_index(name: str) -> int:
    n = name.strip().upper().replace("♯", "#").replace("B♭", "A#")
    flats = {"DB": "C#", "EB": "D#", "GB": "F#", "AB": "G#", "BB": "A#"}
    n = flats.get(n, n)
    if n not in NOTE_NAMES:
        raise LiveError("BAD_ARGS", "root_note is a note name like C, F# or Bb")
    return NOTE_NAMES.index(n)
