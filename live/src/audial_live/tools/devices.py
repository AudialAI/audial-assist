"""Devices, parameters, racks / chains / drum pads, device-specific properties, the browser."""
from __future__ import annotations

from typing import Annotated, Any

from pydantic import Field

from audial_live.client import LiveError
from audial_live.tools._common import DESTRUCTIVE, READ, WRITE, TrackRef, drop_none, guarded
from audial_live.tools.content import device_args

DEVICE = Annotated[dict[str, Any], Field(description='{"track": t, "index": 0} or {"track": t, "name": "EQ Eight"}; inside '
                                                        'a rack: {"device": {...rack}, "chain": 1, "index": 0}; drum pad: '
                                                        '{"device": {...}, "pad": 36, "index": 0}')]

# action → (sub-path on the device or None, method, how args are built)
_ACTIONS = {
    "store_variation": ("store_variation", []), "recall_variation": ("recall_selected_variation", []),
    "recall_last_variation": ("recall_last_used_variation", []), "delete_variation": ("delete_selected_variation", []),
    "randomize_macros": ("randomize_macros", []), "add_macro": ("add_macro", []), "remove_macro": ("remove_macro", []),
    "save_compare_ab": ("save_preset_to_compare_ab_slot", []),
    "looper_record": ("record", []), "looper_overdub": ("overdub", []), "looper_play": ("play", []),
    "looper_stop": ("stop", []), "looper_clear": ("clear", []), "looper_undo": ("undo", []),
    "looper_double_speed": ("double_speed", []), "looper_half_speed": ("half_speed", []),
    "looper_double_length": ("double_length", []), "looper_half_length": ("half_length", []),
    "simpler_reverse": ("reverse", []), "simpler_crop": ("crop", []), "simpler_warp_double": ("warp_double", []),
    "simpler_warp_half": ("warp_half", []),
}


def register(mcp, live):
    @mcp.tool(title="Load a device or preset", annotations=WRITE)
    @guarded
    def load_device(
        track: TrackRef,
        name: Annotated[str | None, Field(description="Device / plug-in name: 'EQ Eight', 'Operator', 'Vital', "
                                                       "'Serum 2', a rack or preset name")] = None,
        preset: Annotated[str | None, Field(description="Absolute path to a .vstpreset / .adv / .adg / .fxp / "
                                                         ".aupreset / .amxd file (copied into the User Library if "
                                                         "needed)")] = None,
        uri: Annotated[str | None, Field(description="A browser uri from browse()")] = None,
        index: Annotated[int | None, Field(description="Position in the chain (native devices)")] = None,
        browser_only: Annotated[bool, Field(description="Skip Live 12.3's insert-by-name and use the browser")] = False,
        chain: Annotated[list[Any] | None, Field(description="Several devices in order, e.g. ['EQ Eight', 'Compressor', "
                                                              "{'preset': '/abs.adv'}] (one round trip)")] = None,
    ) -> dict:
        """Add an instrument, effect, plug-in, rack or preset to a track (also return and master tracks), or a
        whole effect chain. Native devices go in instantly by name; plug-ins and presets load through the browser."""
        spec: dict[str, Any]
        if chain:
            steps = [{"id": f"d{i}", "op": "device.load", "args": device_args(track, d)} for i, d in enumerate(chain)]
            res = live().batch(steps, timeout_s=120)["steps"]
            return {"devices": res[f"d{len(chain) - 1}"]["devices"]}
        if preset:
            spec = {"preset": preset}
        elif uri:
            spec = {"uri": uri}
        elif name:
            spec = drop_none({"name": name, "index": index, "browser_only": browser_only or None})
        else:
            raise LiveError("BAD_ARGS", "give name, preset or uri")
        return live().call("device.load", _timeout=60, **device_args(track, spec))

    @mcp.tool(title="Read a device", annotations=READ)
    @guarded
    def get_device(device: DEVICE, params: bool = True) -> dict:
        """A device: class, type, on/off, every parameter (value, range, display text, quantised choices,
        automation state), rack chains with their devices, drum pads, variations, plug-in presets."""
        return live().call("device.info", device=device, params=params)

    @mcp.tool(title="Set device parameters", annotations=WRITE)
    @guarded
    def set_device_params(
        device: DEVICE,
        values: Annotated[dict[str, Any], Field(description='{"Filter Freq": "1.2 kHz", "Dry/Wet": 0.5, "Shape": "Saw", '
                                                            '"3": 0.7} — by name or index; numbers are raw values in the '
                                                            "parameter's range, text is matched against Live's display")],
        normalized: Annotated[bool, Field(description="Treat numbers as 0..1 of each range (macros run 0..127 raw)")] = False,
    ) -> dict:
        """Set any number of parameters on one device in one call; returns each parameter's new display value."""
        res = live().call("params.set", device=device, values=values, normalized=normalized)
        return {k: v.get("display") for k, v in res.items()}

    @mcp.tool(title="Device actions", annotations=DESTRUCTIVE)
    @guarded
    def device_action(
        device: DEVICE,
        action: Annotated[str, Field(description="delete, on, off, toggle, move, select, show, collapse, expand, "
                                                  "select_preset, insert_chain, copy_pad, chain_insert_device, "
                                                  "chain_delete_device, set_chain, store_variation, recall_variation "
                                                  "(index), recall_last_variation, delete_variation, randomize_macros, "
                                                  "add_macro, remove_macro, save_compare_ab, looper_record/overdub/play/"
                                                  "stop/clear/undo/double_speed/half_speed/double_length/half_length/"
                                                  "export (slot), simpler_reverse/crop/warp_double/warp_half/warp_as "
                                                  "(beats), slice_insert/slice_move/slice_remove/slice_clear/slice_reset")],
        index: Annotated[int | None, Field(description="Variation / preset / chain / slot index, or target position")] = None,
        to_track: Annotated[TrackRef | None, Field(description="move: destination track")] = None,
        chain: Annotated[int | None, Field(description="Chain index for chain actions")] = None,
        value: Annotated[Any, Field(description="copy_pad: [source note, dest note]; chain_insert_device: device "
                                                "name; set_chain: {name, mute, solo, color, volume, pan}; warp_as: "
                                                "beats; slice_*: sample time(s)")] = None,
    ) -> dict:
        """Delete, switch on/off, move, select or collapse a device; rack variations, chains and drum pads;
        Looper and Simpler actions."""
        L = live()
        dev = {"device": device}
        steps: list[dict] = []
        if action == "delete":
            steps.append({"op": "device.delete", "args": {"device": device}})
        elif action in ("on", "off", "toggle"):
            steps.append({"op": "device.toggle", "args": {"device": device, "state": action}})
        elif action == "move":
            if to_track is None:
                raise LiveError("BAD_ARGS", "move needs to_track")
            steps.append({"op": "lom.call", "args": {"target": "song", "method": "move_device", "args": [
                dev, {"track": to_track}, index if index is not None else 0]}})
        elif action in ("select", "show"):
            steps.append({"op": "lom.call", "args": {"target": "song_view", "method": "select_device", "args": [dev]}})
            if action == "show":
                steps.append({"op": "lom.call", "args": {"target": "app_view", "method": "show_view",
                                                           "args": ["Detail/DeviceChain"]}})
        elif action in ("collapse", "expand"):
            steps.append({"op": "lom.set", "args": {"target": {"device": device, "path": "view"},
                                                      "props": {"is_collapsed": action == "collapse"}}})
        elif action == "select_preset":
            steps.append({"op": "lom.set", "args": {"target": dev, "props": {"selected_preset_index": int(index or 0)}}})
        elif action == "recall_variation":
            if index is not None:
                steps.append({"op": "lom.set", "args": {"target": dev, "props": {"selected_variation_index": int(index)}}})
            steps.append({"op": "lom.call", "args": {"target": dev, "method": "recall_selected_variation"}})
        elif action == "delete_variation" and index is not None:
            steps.append({"op": "lom.set", "args": {"target": dev, "props": {"selected_variation_index": int(index)}}})
            steps.append({"op": "lom.call", "args": {"target": dev, "method": "delete_selected_variation"}})
        elif action == "insert_chain":
            steps.append({"op": "lom.call", "args": {"target": dev, "method": "insert_chain",
                                                       "args": [int(index if index is not None else 0)]}})
        elif action == "copy_pad":
            src, dst = value
            steps.append({"op": "lom.call", "args": {"target": dev, "method": "copy_pad", "args": [int(src), int(dst)]}})
        elif action == "chain_insert_device":
            steps.append({"op": "lom.call", "args": {"target": {"device": device, "path": f"chains[{int(chain or 0)}]"},
                                                       "method": "insert_device",
                                                       "args": [str(value), int(index if index is not None else 0)]}})
        elif action == "chain_delete_device":
            steps.append({"op": "lom.call", "args": {"target": {"device": device, "path": f"chains[{int(chain or 0)}]"},
                                                       "method": "delete_device", "args": [int(index or 0)]}})
        elif action == "set_chain":
            steps.append({"op": "chain.set", "args": {"device": device, "chain": int(chain or 0), "props": value or {}}})
        elif action == "looper_export":
            steps.append({"op": "lom.call", "args": {"target": dev, "method": "export_to_clip_slot",
                                                       "args": [{"slot": {"track": device.get("track"), "index": int(index or 0)}}]}})
        elif action == "simpler_warp_as":
            steps.append({"op": "lom.call", "args": {"target": dev, "method": "warp_as", "args": [float(value)]}})
        elif action.startswith("slice_"):
            m = {"slice_insert": "insert_slice", "slice_move": "move_slice", "slice_remove": "remove_slice",
                 "slice_clear": "clear_slices", "slice_reset": "reset_slices"}.get(action)
            if m is None:
                raise LiveError("BAD_ARGS", f"unknown action {action}")
            args = [] if value is None else (list(value) if isinstance(value, (list, tuple)) else [value])
            steps.append({"op": "lom.call", "args": {"target": {"device": device, "path": "sample"}, "method": m,
                                                       "args": [int(x) for x in args]}})
        elif action in _ACTIONS:
            method, args = _ACTIONS[action]
            steps.append({"op": "lom.call", "args": {"target": dev, "method": method, "args": args}})
        else:
            raise LiveError("BAD_ARGS", f"unknown device action {action!r}")
        L.batch(steps)
        return {"done": action}

    @mcp.tool(title="Device properties", annotations=WRITE)
    @guarded
    def device_properties(
        device: DEVICE,
        path: Annotated[str | None, Field(description="A sub-object: sample (Simpler), view, chains[0], "
                                                       "chains[0].mixer_device, drum_pads[36] …")] = None,
        get: Annotated[list[str] | None, Field(description="Property names to read (omit both get and set to list "
                                                            "what the object has)")] = None,
        set: Annotated[dict[str, Any] | None, Field(description="{property: value} to write")] = None,
    ) -> dict:
        """Read or write properties of a device object itself — beyond its parameters: EQ Eight modes, Simpler
        playback mode / voices / sample markers / slices, Hybrid Reverb IRs, Compressor sidechain routing,
        Transmute modes, Wavetable/Drift settings, drum chain notes, chain mute/solo …"""
        L = live()
        target = drop_none({"device": device, "path": path})
        if set:
            L.call("lom.set", target=target, props=set)
        if get:
            return L.call("lom.get", target=target, props=get, lenient=True)
        if set:
            return {"set": list(set)}
        return L.call("lom.dir", target=target)

    @mcp.tool(title="Browse Live's library", annotations=READ)
    @guarded
    def browse(
        query: Annotated[str | None, Field(description="Search words (all must match the item name)")] = None,
        root: Annotated[str | None, Field(description="user_library, current_project, sounds, drums, instruments, "
                                                       "audio_effects, midi_effects, plugins, max_for_live, samples, "
                                                       "clips, packs, user_folders")] = None,
        path: Annotated[list[str] | None, Field(description="List this folder (with root)")] = None,
        limit: int = 50,
        refresh: Annotated[bool, Field(description="Re-index (after adding files)")] = False,
        extensions: Annotated[list[str] | None, Field(description='e.g. [".wav", ".adg"]')] = None,
        preview: Annotated[str | None, Field(description="Audition this uri (from an earlier result); 'stop' stops")] = None,
    ) -> dict:
        """Search Live's browser or list a folder. Results carry the uri to load with load_device or
        load_browser_item. The first search indexes the library (a few seconds), later ones are instant."""
        L = live()
        if preview:
            L.call("browser.preview", **({"stop": True} if preview == "stop" else {"item": preview}))
            return {"preview": preview}
        if query:
            args = drop_none({"query": query, "roots": [root] if root else None, "limit": limit, "refresh": refresh,
                              "extensions": extensions})
            return L.call("browser.search", _timeout=120, **args)
        if not root:
            return {"roots": L.call("browser.roots")}
        return {"items": L.call("browser.list", root=root, path=path or [], limit=limit)}

    @mcp.tool(title="Load a browser item", annotations=WRITE)
    @guarded
    def load_browser_item(
        uri: str,
        track: TrackRef,
        slot: Annotated[int | None, Field(description="Session slot for samples and clips (Live briefly focuses "
                                                       "Session view, then returns)")] = None,
    ) -> dict:
        """Load any browser item (device, preset, rack, sample, clip, drum kit) onto a track or into a slot."""
        return live().call("browser.load", _timeout=60, **drop_none({"track": track, "item": uri, "slot": slot}))
