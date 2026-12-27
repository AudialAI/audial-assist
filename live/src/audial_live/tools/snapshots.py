"""Snapshots of device and mixer states (save / restore / compare / morph / variations), virtual macros,
parameter maps and effect-chain templates — stored in ~/.audial/live/store.json so they survive restarts."""
from __future__ import annotations

import json
import os
import random
import time
import uuid
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import Field

from audial_live import undo_store
from audial_live.client import LiveError
from audial_live.tools._common import DESTRUCTIVE, WRITE, TrackRef, guarded

STORE = Path(os.environ.get("AUDIAL_LIVE_STORE", str(Path.home() / ".audial" / "live" / "store.json")))


def _load() -> dict:
    try:
        return json.loads(STORE.read_text())
    except (OSError, ValueError):
        return {"snapshots": {}, "macros": {}, "maps": {}, "chains": {}}


def _save(data: dict) -> None:
    undo_store.keep_before_write(STORE)
    STORE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STORE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1))
    os.replace(tmp, STORE)


def _device_state(L, device: dict) -> dict:
    info = L.call("device.info", device=device, params=True)
    return {"device": info["name"], "class_name": info.get("class_name"),
            "display": info.get("class_display_name") or info["name"],
            "params": {p["name"]: p["value"] for p in info.get("parameters", [])}}


PLUGIN_CLASSES = ("PluginDevice", "AuPluginDevice", "MxDeviceAudioEffect", "MxDeviceInstrument", "MxDeviceMidiEffect")


def _apply(L, device: dict, params: dict[str, float]) -> int:
    info = L.call("device.info", device=device, params=True)
    have = {p["name"]: p for p in info.get("parameters", [])}
    values = {}
    for k, v in params.items():
        p = have.get(k)
        if p is None or not p.get("is_enabled", True) or k == "Device On":
            continue
        values[k] = min(p["max"], max(p["min"], v))
    if values:
        L.call("params.set", device=device, values=values)
    return len(values)


def register(mcp, live):
    @mcp.tool(title="Snapshots", annotations=DESTRUCTIVE)
    @guarded
    def snapshots(
        action: Literal["save", "restore", "list", "show", "delete", "delete_all", "compare", "morph", "variations"],
        name: Annotated[str | None, Field(description="Snapshot name or id")] = None,
        device: Annotated[dict[str, Any] | None, Field(description='save/restore/morph/variations: {"track": t, "index": i}')] = None,
        tracks: Annotated[list[int | str] | None, Field(description="save: every device on these tracks, plus mixer")] = None,
        other: Annotated[str | None, Field(description="compare / morph: the second snapshot")] = None,
        position: Annotated[float, Field(ge=0, le=1, description="morph: 0 = name, 1 = other")] = 0.5,
        count: Annotated[int, Field(ge=1, le=16, description="variations: how many")] = 4,
        amount: Annotated[float, Field(ge=0, le=1, description="variations: how far from the current values")] = 0.2,
        seed: int | None = None,
    ) -> dict:
        """Save and restore device parameter states (one device, or every device + mixer on tracks), compare two
        snapshots, morph a device between two, or make random variations of a device's current sound."""
        L = live()
        data = _load()
        snaps = data.setdefault("snapshots", {})
        if action == "list":
            return {"snapshots": [{"id": k, "name": v["name"], "kind": v["kind"], "saved": v["saved"],
                                   "devices": len(v["items"])} for k, v in snaps.items()]}
        if action == "delete_all":
            data.update(snapshots={}, macros={}, maps={})
            _save(data)
            return {"deleted": "all"}

        def find(key):
            if key in snaps:
                return key, snaps[key]
            for k, v in snaps.items():
                if v["name"] == key:
                    return k, v
            raise LiveError("NOT_FOUND", f"no snapshot {key!r}")

        if action == "save":
            items = []
            if device is not None:
                items.append({"target": device, **_device_state(L, device)})
                kind = "device"
            elif tracks:
                kind = "tracks"
                for t in tracks:
                    ti = L.call("track.info", track=t, include=["devices", "mixer"])
                    for d in ti.get("devices", []):
                        tgt = {"track": ti["name"], "index": d["index"]}
                        items.append({"target": tgt, **_device_state(L, tgt)})
                    mix = ti.get("mixer") or {}
                    items.append({"target": {"track": ti["name"]}, "mixer": {
                        "volume": mix.get("volume", {}).get("value"), "pan": mix.get("pan", {}).get("value"),
                        "mute": ti.get("mute"), "solo": ti.get("solo")}})
            else:
                raise LiveError("BAD_ARGS", "save needs device or tracks")
            sid = uuid.uuid4().hex[:8]
            snaps[sid] = {"name": name or sid, "kind": kind, "saved": time.strftime("%Y-%m-%d %H:%M:%S"), "items": items}
            _save(data)
            return {"id": sid, "name": name or sid, "items": len(items)}
        if action in ("show", "delete", "restore", "compare", "morph"):
            if not name:
                raise LiveError("BAD_ARGS", "which snapshot? (name)")
            sid, snap = find(name)
        if action == "show":
            return {"id": sid, **snap}
        if action == "delete":
            snaps.pop(sid)
            _save(data)
            return {"deleted": sid}
        if action == "restore":
            n = 0
            for it in snap["items"]:
                if "params" in it:
                    n += _apply(L, device or it["target"], it["params"])
                elif "mixer" in it:
                    m = {k: v for k, v in it["mixer"].items() if v is not None}
                    L.call("track.set", track=it["target"]["track"], props=m)
                    n += len(m)
            return {"restored": n}
        if action == "variations":
            if device is None:
                raise LiveError("BAD_ARGS", "variations need a device")
            info = L.call("device.info", device=device, params=True)
            rng = random.Random(seed)
            out = []
            for k in range(count):
                params = {}
                for p in info.get("parameters", []):
                    if p["name"] == "Device On" or not p.get("is_enabled", True):
                        continue
                    span = p["max"] - p["min"]
                    v = p["value"] + rng.uniform(-amount, amount) * span
                    params[p["name"]] = round(v) if p.get("is_quantized") else min(p["max"], max(p["min"], v))
                sid = uuid.uuid4().hex[:8]
                snaps[sid] = {"name": f"{info['name']} variation {k + 1}", "kind": "device",
                              "saved": time.strftime("%Y-%m-%d %H:%M:%S"),
                              "items": [{"target": device, "device": info["name"], "params": params}]}
                out.append({"id": sid, "name": snaps[sid]["name"]})
            _save(data)
            return {"variations": out, "how": "restore one with action=restore"}
        if not other:
            raise LiveError("BAD_ARGS", f"{action} needs other")
        _oid, osnap = find(other)
        pa = snap["items"][0].get("params", {})
        pb = osnap["items"][0].get("params", {})
        if action == "compare":
            diff = {k: [pa.get(k), pb.get(k)] for k in sorted(set(pa) | set(pb)) if pa.get(k) != pb.get(k)}
            return {"differences": diff, "count": len(diff)}
        mixed = {k: pa[k] + (pb[k] - pa[k]) * position for k in pa if k in pb}
        return {"morphed": _apply(L, device or snap["items"][0]["target"], mixed), "position": position}

    @mcp.tool(title="Virtual macros and parameter maps", annotations=WRITE)
    @guarded
    def macros(
        action: Literal["create", "set", "list", "delete", "map_create", "map_get", "map_list", "map_delete"],
        name: str | None = None,
        mappings: Annotated[list[dict[str, Any]] | None, Field(description='create: [{"device": {...}, "parameter": '
                                                                             '"Filter Freq", "min": 0.2, "max": 0.9}]')] = None,
        value: Annotated[float | None, Field(ge=0, le=1, description="set: 0..1")] = None,
        device: Annotated[dict[str, Any] | None, Field(description="map_create: the device")] = None,
        friendly_names: Annotated[list[dict[str, Any]] | None, Field(description='map_create: [{"parameter": "Macro 1", '
                                                                                   '"name": "Brightness", "category": '
                                                                                   '"tone"}]')] = None,
    ) -> dict:
        """One 0..1 knob that moves many parameters across devices (each within its own min..max), and stored
        friendly names for a device's parameters."""
        L = live()
        data = _load()
        store = data.setdefault("macros", {})
        maps = data.setdefault("maps", {})
        if action == "list":
            return {"macros": [{"name": k, "mappings": len(v["mappings"]), "value": v.get("value")} for k, v in store.items()]}
        if action == "map_list":
            return {"maps": [{"name": k, "device": v["device"], "names": len(v["names"])} for k, v in maps.items()]}
        if not name:
            raise LiveError("BAD_ARGS", "name is required")
        if action == "create":
            if not mappings:
                raise LiveError("BAD_ARGS", "create needs mappings")
            store[name] = {"mappings": mappings, "value": None}
        elif action == "set":
            if name not in store or value is None:
                raise LiveError("BAD_ARGS", "set needs an existing macro and a value")
            m = store[name]
            for mp in m["mappings"]:
                lo, hi = float(mp.get("min", 0.0)), float(mp.get("max", 1.0))
                L.call("params.set", device=mp["device"], values={mp["parameter"]: lo + (hi - lo) * value},
                       normalized=bool(mp.get("normalized", True)))
            m["value"] = value
        elif action == "delete":
            store.pop(name, None)
        elif action == "map_create":
            if device is None or not friendly_names:
                raise LiveError("BAD_ARGS", "map_create needs device and friendly_names")
            maps[name] = {"device": device, "names": friendly_names}
        elif action == "map_get":
            if name not in maps:
                raise LiveError("NOT_FOUND", f"no parameter map {name!r}")
            return maps[name]
        elif action == "map_delete":
            maps.pop(name, None)
        _save(data)
        return {"done": action, "name": name}

    @mcp.tool(title="Effect-chain templates", annotations=WRITE)
    @guarded
    def chain_templates(
        action: Literal["save", "load", "list", "delete"],
        name: str | None = None,
        track: TrackRef | None = None,
        restore_params: Annotated[bool, Field(description="load: also restore every parameter value")] = True,
    ) -> dict:
        """Save a track's device chain (devices + parameter values) as a named template and load it onto any track
        — including return and master tracks."""
        L = live()
        data = _load()
        chains = data.setdefault("chains", {})
        if action == "list":
            return {"templates": [{"name": k, "devices": [d["device"] for d in v]} for k, v in chains.items()]}
        if not name:
            raise LiveError("BAD_ARGS", "name is required")
        if action == "delete":
            chains.pop(name, None)
            _save(data)
            return {"deleted": name}
        if track is None:
            raise LiveError("BAD_ARGS", f"{action} needs a track")
        if action == "save":
            ti = L.call("track.info", track=track, include=["devices"])
            items = []
            for d in ti.get("devices", []):
                st = _device_state(L, {"track": track, "index": d["index"]})
                items.append(st)
            chains[name] = items
            _save(data)
            return {"saved": name, "devices": [i["device"] for i in items]}
        if name not in chains:
            raise LiveError("NOT_FOUND", f"no template {name!r}")
        loaded = []
        for st in chains[name]:
            before = len(L.call("track.info", track=track, include=["devices"])["devices"])
            plugin = st.get("class_name") in PLUGIN_CLASSES
            L.call("device.load", _timeout=60, track=track, name=st["device"] if plugin else st.get("display", st["device"]),
                   browser_only=plugin or None)
            if restore_params:
                _apply(L, {"track": track, "index": before}, st["params"])
            loaded.append(st["device"])
        return {"loaded": loaded}
