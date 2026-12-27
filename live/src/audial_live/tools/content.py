"""Batch steps that put content on a track: devices / presets, audio files, MIDI clips (notes or .mid files)."""
from __future__ import annotations

import math
import shutil
from pathlib import Path
from typing import Any

from audial_live import audio_io, install, undo_store
from audial_live.align import livepad
from audial_live.client import LiveError
from audial_live.midi_io import read_midi

PRESET_EXTS = (".vstpreset", ".adv", ".adg", ".fxp", ".fxb", ".aupreset", ".alc", ".ams", ".amxd")
STAGE_DIR = ("Presets", "Audial")


def stage_preset(path: str) -> tuple[str, str]:
    """Make a preset file visible to Live's browser: files outside the User Library are copied into
    <User Library>/Presets/Audial/. Returns (browser name, extension)."""
    p = Path(path).expanduser()
    if not p.is_absolute() or not p.is_file():
        raise LiveError("NOT_FOUND", f"no preset file at {path}")
    ext = p.suffix.lower()
    if ext in (".vital", ".serumpreset"):
        raise LiveError("BAD_ARGS", f"Live can't load {ext} files directly; save the preset from the synth as a "
                                    ".vstpreset (or use an Audial Resynth result, which comes as .vstpreset)")
    if ext in audio_io.IMPORTABLE:
        raise LiveError("BAD_ARGS", f"unsupported preset type {ext}: it is a sample, not a preset. To play it from "
                                    "a Simpler, find it with browse and load it with load_browser_item; to place it "
                                    "as a clip, use import_audio")
    if ext not in PRESET_EXTS:
        raise LiveError("BAD_ARGS", f"unsupported preset type {ext}; use one of {', '.join(PRESET_EXTS)}")
    ul = install.find_user_library()
    try:
        p.relative_to(ul)
        return p.name, ext
    except ValueError:
        pass
    dest_dir = ul.joinpath(*STAGE_DIR)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / p.name
    if not dest.exists() or dest.read_bytes() != p.read_bytes():
        undo_store.keep_before_write(dest)
        shutil.copy2(p, dest)
    return p.name, ext


def device_args(track: Any, d: str | dict) -> dict:
    if isinstance(d, str):
        return {"track": track, "name": d}
    if not isinstance(d, dict):
        raise LiveError("BAD_ARGS", "a device is a name, {\"preset\": path}, {\"uri\": ...} or {\"name\": ...}")
    if d.get("uri"):
        return {"track": track, "uri": d["uri"]}
    if d.get("preset"):
        name, ext = stage_preset(d["preset"])
        return {"track": track, "query": name, "roots": ["user_library"], "extensions": [ext], "refresh": True,
                "wait_s": 20, "timeout_s": 40}
    if d.get("name"):
        out = {"track": track, "name": d["name"]}
        for k in ("browser_only", "index", "roots"):
            if d.get(k) is not None:
                out[k] = d[k]
        return out
    raise LiveError("BAD_ARGS", "a device needs a name, preset or uri")


def midi_notes_from(spec: dict, L) -> tuple[list[dict], float]:
    """Notes (beats) and a clip length for a midi content spec: inline notes or a .mid file (all tracks merged)."""
    if spec.get("file"):
        timing = spec.get("timing", "beats")
        mf = read_midi(spec["file"], timing=timing, live_tempo=L.song().get("tempo") if timing == "seconds" else None,
                       split_channels=False)
        notes = [n for t in mf.tracks for n in t.notes]
    else:
        notes = list(spec.get("notes") or [])
    end = 0.0
    for n in notes:
        if isinstance(n, dict):
            end = max(end, float(n.get("start", 0)) + float(n.get("duration", 0)))
        elif isinstance(n, (list, tuple)) and len(n) >= 3:
            end = max(end, float(n[1]) + float(n[2]))
    bpb = L.beats_per_bar()
    length = float(spec.get("length") or max(bpb, math.ceil(end / bpb) * bpb if end else bpb))
    return notes, length


def _listify(v) -> list:
    if v is None:
        return []
    return v if isinstance(v, list) else [v]


GAPLESS_NOTE = ("MP3s whose timing in Live isn't verified were placed as gapless WAVs decoded beside them, so each "
                "plays from exactly where it was placed; don't shift their start markers.")


def for_live(path: str | Path) -> tuple[str, str | None]:
    """(the file to give Live, the clip name to keep): an MP3 whose pad in Live isn't verified becomes its gapless WAV
    (audio_io.gapless_wav), named after the MP3; any other file goes as it is."""
    p = Path(path).expanduser()
    if not p.is_file() or not livepad.needs_gapless(str(p)):
        return str(p), None
    try:
        return str(audio_io.gapless_wav(p)), p.stem
    except ValueError as e:
        raise LiveError("BAD_ARGS", f"{e}. Convert {p.name} to WAV first. Nothing was placed.") from None
    except (OSError, RuntimeError) as e:  # soundfile's LibsndfileError is a RuntimeError
        why = getattr(e, "strerror", None) or str(e)
        raise LiveError("BAD_ARGS", f"Couldn't write the WAV to place {p.name} exactly beside it ({why}). "
                                    "Move it to a folder you can write to. Nothing was placed.") from None


def gapless_note(files) -> str | None:
    """GAPLESS_NOTE when any of these files would be placed as its gapless WAV."""
    return GAPLESS_NOTE if any(livepad.needs_gapless(str(Path(f).expanduser())) for f in files) else None


def audio_files(specs) -> list[str]:
    """The audio files named in track specs (create_tracks' "audio")."""
    out = []
    for spec in specs or []:
        for a in _listify(spec.get("audio")):
            f = a if isinstance(a, str) else a.get("file")
            if f:
                out.append(f)
    return out


def content_steps(L, track: Any, spec: dict, sid: str) -> list[dict]:
    steps: list[dict] = []
    for j, d in enumerate(_listify(spec.get("devices"))):
        steps.append({"id": f"d:{sid}:{j}", "op": "device.load", "args": device_args(track, d)})
    for j, a in enumerate(_listify(spec.get("audio"))):
        if isinstance(a, str):
            a = {"file": a}
        file, keep_name = for_live(a["file"])
        args = {"track": track, "file": file,
                "position": L.to_beats(a.get("bar"), a.get("beat")), "warp": a.get("warp", False)}
        if a.get("name") or keep_name:
            args["name"] = a.get("name") or keep_name
        if a.get("slot") is not None:
            args = {"track": track, "file": args["file"], "slot": a["slot"], "warp": a.get("warp", False),
                    **({"name": args["name"]} if "name" in args else {})}
        steps.append({"id": f"a:{sid}:{j}", "op": "audio.import", "args": args})
    for j, m in enumerate(_listify(spec.get("midi"))):
        notes, length = midi_notes_from(m, L)
        args = {"track": track, "length": length, "notes": notes}
        if m.get("slot") is not None:
            args["slot"] = m["slot"]
        else:
            args["start"] = L.to_beats(m.get("bar"), m.get("beat"))
        if m.get("name"):
            args["name"] = m["name"]
        steps.append({"id": f"m:{sid}:{j}", "op": "clip.create", "args": args})
    return steps
