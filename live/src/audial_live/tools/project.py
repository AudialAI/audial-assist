"""A Live project (an .als: gzipped XML, Live 11 or 12) brought into the open set: its audio tracks as new tracks, with
their arrangement clips, warping and warp markers, and the project's first tempo and named locators.

Everything is checked before anything changes. Samples are copied into the open set's own folder (Samples/Imported,
as Live does; for a set never saved, Imported in its work folder), so the set keeps working when the project's folder
goes. Each clip is made in a Session slot of its new
track and copied into the arrangement, as import_audio places a span (media._land), so Live's own warping of a new
file never decides its length. If anything fails part-way, what was made is taken away again.
"""
from __future__ import annotations

import gzip
import math
import os
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from xml.etree import ElementTree as ET

from audial_live import audio_io, placement, undo_store
from audial_live.client import LiveError
from audial_live.tools._common import then

CLIPS = "DeviceChain/MainSequencer/Sample/ArrangerAutomation/Events/AudioClip"
SKIPPED_KINDS = ("MidiTrack", "GroupTrack", "ReturnTrack")
SAVE_NOTE = "Save the set with File › Collect All and Save to keep these files with it."
NOTHING_CHANGED = "Nothing was changed."
OLD_SURFACE = "Restart Live so Audial's control surface is up to date, then try again."  # as server.py says
EPS = 1e-6
TEMPOS = (20.0, 999.0)  # Live's tempo range


@dataclass
class Clip:
    file: Path
    start: float  # song beats in the project
    end: float
    name: str
    warped: bool
    warp_mode: int
    muted: bool
    looping: bool
    start_marker: float  # clip beats (seconds in the file when not warped)
    end_marker: float
    loop_start: float
    loop_end: float
    markers: list[tuple[float, float]]  # warp markers: (clip beat, seconds in the file)
    pitch_coarse: int
    pitch_fine: float


@dataclass
class Track:
    name: str
    clips: list[Clip] = field(default_factory=list)


@dataclass
class Project:
    path: Path
    tracks: list[Track]
    tempo: float | None
    locators: list[tuple[str, float]]  # (name, song beat)
    skipped: list[str]  # MIDI, group and return tracks, by name


def _value(el, path: str, default: str = "") -> str:
    x = el.find(path) if el is not None else None
    return default if x is None else x.get("Value", default)


def _finite(v) -> float:
    """A number as the project writes it. Raises ValueError for one that isn't (text, NaN, infinity)."""
    x = float(v)
    if not math.isfinite(x):
        raise ValueError(f"not a finite number: {v!r}")
    return x


def _num(el, path: str, default: float = 0.0) -> float:
    x = el.find(path) if el is not None else None
    v = None if x is None else x.get("Value")
    return default if v is None else _finite(v)


def _track_name(el) -> str:
    return _value(el, "Name/UserName") or _value(el, "Name/EffectiveName") or _value(el, "Name") or el.tag


def _sample(el, folder: Path) -> tuple[Path | None, str]:
    """The clip's file: its path relative to the project's folder, else the path it names. (None, a name) when missing."""
    ref = el.find("SampleRef/FileRef")
    rel, given = _value(ref, "RelativePath"), _value(ref, "Path")
    tries = [folder / rel] if rel else []
    if given:
        tries.append(Path(given) if os.path.isabs(given) else folder / given)
    for p in tries:
        if p.is_file():
            return Path(os.path.normpath(p)), p.name
    return None, Path(rel or given).name or "a sample with no path"


def _clip(el, file: Path) -> Clip:
    # Live keeps the start marker as LoopStart + StartRelative. A looping clip's loop is LoopStart..LoopEnd and its
    # end marker OutMarker; one that doesn't loop ends at LoopEnd.
    looping = _value(el, "Loop/LoopOn") == "true"
    ls, le = _num(el, "Loop/LoopStart"), _num(el, "Loop/LoopEnd")
    markers = sorted((_finite(m.get("BeatTime", 0)), _finite(m.get("SecTime", 0)))
                     for m in el.findall("WarpMarkers/WarpMarker"))
    return Clip(file=file, start=_num(el, "CurrentStart"), end=_num(el, "CurrentEnd"), name=_value(el, "Name"),
                warped=_value(el, "IsWarped") == "true", warp_mode=int(_num(el, "WarpMode")),
                muted=_value(el, "Disabled") == "true", looping=looping,
                start_marker=ls + _num(el, "Loop/StartRelative"), end_marker=_num(el, "Loop/OutMarker", le) if looping else le,
                loop_start=ls, loop_end=le, markers=markers, pitch_coarse=int(_num(el, "PitchCoarse")),
                pitch_fine=_num(el, "PitchFine"))


def _tempo(live_set) -> float | None:
    """The project's first tempo: its tempo automation's first value, else the tempo knob."""
    main = live_set.find("MainTrack")  # Live 12
    if main is None:
        main = live_set.find("MasterTrack")  # Live 11
    tempo = main.find("DeviceChain/Mixer/Tempo") if main is not None else None
    if tempo is None:
        return None
    target = tempo.find("AutomationTarget")
    tid = target.get("Id") if target is not None else None
    for env in main.findall("AutomationEnvelopes/Envelopes/AutomationEnvelope"):
        if tid is not None and _value(env, "EnvelopeTarget/PointeeId") == tid:
            events = [(_finite(e.get("Time", 0)), _finite(e.get("Value"))) for e in env.findall("Automation/Events/*")
                      if e.get("Value") is not None]
            if events:
                return min(events)[1]
    return _num(tempo, "Manual", 0.0) or None


def read_project(path) -> Project:
    """Read a Live project. Raises LiveError, naming what's wrong, for a file that isn't one (or holds a number that
    isn't one, or a tempo Live can't have), a sample that isn't there or one Live can't import, a project with no
    audio tracks, and a clip Assist can't place exactly (zeroed)."""
    p = Path(path).expanduser()
    if not p.is_absolute():
        raise LiveError("BAD_ARGS", f"use an absolute path ({path})")
    bad = f"{p.name} isn't a Live project (.als) Assist can read. {NOTHING_CHANGED}"
    if not p.is_file():
        raise LiveError("NOT_FOUND", f"no file at {p}")
    try:
        root = ET.fromstring(gzip.decompress(p.read_bytes()))
    except (OSError, EOFError, zlib.error, ET.ParseError):
        raise LiveError("BAD_ARGS", bad) from None
    live_set = root.find("LiveSet") if root.tag == "Ableton" else None
    if live_set is None:
        raise LiveError("BAD_ARGS", bad)
    try:
        return _read(p, live_set)
    except (ValueError, TypeError, OverflowError):  # a number that isn't one, a path Python can't take
        raise LiveError("BAD_ARGS", bad) from None


def _read(p: Path, live_set) -> Project:
    folder = p.parent
    tracks, skipped, missing, unplayable = [], [], [], []
    for el in live_set.findall("Tracks/*"):
        if el.tag != "AudioTrack":
            if el.tag in SKIPPED_KINDS:
                skipped.append(_track_name(el))
            continue
        t = Track(_track_name(el))
        for c in el.findall(CLIPS):
            file, name = _sample(c, folder)
            if file is None:
                missing.append(name)
            elif file.suffix.lower() not in audio_io.IMPORTABLE:
                unplayable.append(name)
            else:
                t.clips.append(_clip(c, file))
        tracks.append(t)
    if missing:
        raise LiveError("NOT_FOUND", f"{p.name} uses samples that aren't there: {', '.join(sorted(set(missing)))}. "
                                     f"{NOTHING_CHANGED}")
    if unplayable:
        raise LiveError("BAD_ARGS", f"Live can't import {', '.join(sorted(set(unplayable)))}. {NOTHING_CHANGED}")
    if not tracks:
        only = f" (only {', '.join(skipped)})" if skipped else ""
        raise LiveError("BAD_ARGS", f"{p.name} has no audio tracks to bring in{only}. {NOTHING_CHANGED}")
    for c in (c for t in tracks for c in t.clips if c.warped):
        zeroed(c)  # refuses a clip it can't place exactly
    locators = sorted(((_value(x, "Name"), _num(x, "Time")) for x in live_set.findall("Locators/Locators/Locator")),
                      key=lambda x: x[1])
    tempo = _tempo(live_set)
    if tempo is not None and not TEMPOS[0] <= tempo <= TEMPOS[1]:
        raise ValueError(f"tempo {tempo}")
    return Project(p, tracks, tempo, locators, skipped)


def zeroed(c: Clip) -> tuple[list[list[float]], float]:
    """A warped clip's warp markers from [0, 0] (as clip.warp_to takes them), and the clip beat d at the file's start
    that every clip beat is moved by: moved alike, the clip plays the same. Live writes a clip whose downbeat isn't
    the file's start with its first marker at second 0 and beat d; before a first marker later in the file, Live plays
    at the first stretch's tempo, and one stretch from before second 0 to after it holds second 0 at its own tempo.
    With no such stretch (a lone first marker later in the file, or a first stretch with no time in it) nothing says
    where the file's start goes, so it raises LiveError instead of moving the audio."""
    ms = c.markers
    if not ms:
        return [[0.0, 0.0]], 0.0
    at0 = [m for m in ms if abs(m[1]) <= EPS]
    later = [m for m in ms if m[1] > EPS]
    earlier = [m for m in ms if m[1] < -EPS]
    if at0:
        d = at0[0][0]
    else:
        if earlier and later:
            stretch = (earlier[-1], later[0])  # the one that holds second 0
        elif len(later) > 1:
            stretch = (later[0], later[1])  # the first, carried back to second 0
        else:
            stretch = None
        if stretch is None or stretch[1][1] - stretch[0][1] <= EPS:
            raise LiveError("BAD_ARGS", f"Assist can't place '{c.name or c.file.name}' exactly: its first warp marker "
                                        f"is part-way into its file, and nothing gives the tempo before it. "
                                        f"{NOTHING_CHANGED}")
        (b0, s0), (b1, s1) = stretch
        d = b0 - s0 * (b1 - b0) / (s1 - s0)
    return [[0.0, 0.0]] + [[round(b - d, 9), round(s, 9)] for b, s in later], d


def _samples_folder(set_file: str) -> Path | None:
    """Where the samples are copied: a saved set's own Samples/Imported, as Live does. A set never saved has no folder:
    Imported in its work folder (AUDIAL_WORK_DIR, from the app), so what its clips play never stays in a folder an undo
    may take away (the Audial run's that made the project). With neither, None: they are used where they are."""
    if set_file:
        return Path(set_file).parent / "Samples" / "Imported"
    work = os.environ.get("AUDIAL_WORK_DIR")
    return Path(work) / "Imported" if work and os.path.isabs(work) else None


def _copy_samples(files: list[Path], set_file: str) -> tuple[dict[Path, Path], list[Path]]:
    """{project file: the file its clips use}, and what was made: the copies, then the folders made for them (inner
    first). The copies go in _samples_folder (a name taken there gets " (2)", " (3)"...: nothing is written over);
    without one the files are used where they are. Each copy is kept in History as a new file, so undoing the import
    removes it. The folders aren't: the user may save more into them later (Live's Collect All and Save does), and
    undoing the import must never take those away; a folder left empty by an Undo stays."""
    folder = _samples_folder(set_file)
    if folder is None:
        return {f: f for f in files}, []
    uses: dict[Path, Path] = {}
    new_dirs = [d for d in (folder, folder.parent) if not os.path.lexists(d)]  # a rollback removes them if empty
    made: list[Path] = []
    try:
        for f in files:
            if f in uses:
                continue
            dest, k = folder / f.name, 2
            while os.path.lexists(dest):
                dest = folder / f"{f.stem} ({k}){f.suffix}"
                k += 1
            undo_store.keep_before_write(dest)
            undo_store.clone(f, dest)
            made.append(dest)
            uses[f] = dest
    except OSError as e:
        _remove(made + new_dirs)
        where = "the set's folder" if set_file else "the set's work folder"
        raise LiveError("LIVE_ERROR", f"Couldn't copy {f.name} into {where} ({e.strerror or e}). "
                                      f"{NOTHING_CHANGED}") from None
    except BaseException:
        _remove(made + new_dirs)
        raise
    return uses, made + new_dirs


def _remove(made: list[Path]) -> None:
    """Take away the copies, and the folders made for them while nothing else is in them."""
    for p in made:
        if p.is_dir() and not p.is_symlink():
            try:
                p.rmdir()  # only when empty
            except OSError:
                pass
        else:
            undo_store.keep_before_write(p)
            p.unlink(missing_ok=True)


def import_project(L, path, bar, beat, set_tempo: bool) -> dict:
    from audial_live.tools.media import _Cleanup

    proj = read_project(path)
    undo_store.retitle(f"Bring {proj.path.stem} into the set")
    snap = L.call("set.snapshot", scenes=False, returns=False)
    song = snap.get("song") or {}
    offset = L.to_beats(bar, beat, 0.0)
    before = float(song.get("tempo") or L.song(True)["tempo"])
    names = {c.get("name") for c in snap.get("cues") or []}
    cues = [(n, t + offset) for n, t in proj.locators if n not in names]
    if cues and song.get("is_playing"):
        raise LiveError("BAD_ARGS", "Live is playing: stop it, then try again (Live adds a locator where the playhead "
                                    f"is). {NOTHING_CHANGED}")
    if cues and not (L.call("hello").get("features") or {}).get("locators"):  # a control surface from before
        raise LiveError("UNKNOWN_OP", f"{OLD_SURFACE} {NOTHING_CHANGED}")
    playhead = song.get("current_song_time")  # where the playhead goes back to after each locator
    back = {"back_to": float(playhead)} if isinstance(playhead, (int, float)) and playhead >= 0 else {}
    uses, copies = _copy_samples([c.file for t in proj.tracks for c in t.clips], song.get("file_path") or "")
    made = _Cleanup(L)
    notes = [] if song.get("file_path") else [SAVE_NOTE]
    tracks: list[dict] = []
    try:
        if set_tempo and proj.tempo and abs(proj.tempo - before) > EPS:
            L.call("lom.set", target="song", props={"tempo": proj.tempo})
            made.add("the tempo change", "lom.set", target="song", props={"tempo": before})
        for t in proj.tracks:
            created = L.call("track.create", kind="audio", name=t.name)
            ref = {"$obj": created["ref"]}
            made.add(f"the new track '{t.name}'", "track.delete", track=ref)
            for c in t.clips:
                _place(L, c, uses[c.file], ref, c.start + offset, notes)
            tracks.append({"name": created.get("name", t.name), "clips": len(t.clips)})
        added = 0
        for name, at in cues:
            got = L.call("cue.add", time=at, name=name, **back)
            if got.get("added"):
                made.add(f"the locator '{name}'", "cue.delete", time=at, **back)
                added += 1
            else:
                notes.append(f"Bar {L.to_bar(at):g} already had the locator '{got.get('name')}', so '{name}' "
                             "wasn't added.")
    except BaseException as e:
        left = made.run()
        if not left:
            _remove(copies)
        if isinstance(e, LiveError):
            if e.code == "UNKNOWN_OP":  # an op the control surface from before doesn't have (checked for cue.add)
                e.message = OLD_SURFACE
            if left:
                e.message = then(e.message, "Couldn't take away " + "; ".join(left) + ": delete them by hand.")
            else:
                e.message = then(e.message, "Assist took away what it had brought in, so the set is as it was.")
        raise
    out = {"tracks": tracks, "tempo": {"before": before, "after": float(L.song(True)["tempo"])}, "locators": added,
           "skipped": proj.skipped}
    if notes:
        out["note"] = " ".join(notes)
    return out


def _place(L, c: Clip, file: Path, track: dict, at: float, notes: list[str]) -> None:
    """Clip `c` on the new track at song beat `at`: made in the track's first Session slot, set up, copied into the
    arrangement and checked (media._copy_in), and the slot cleared again."""
    from audial_live.tools.media import _Cleanup, _copy_in, _settle

    info = L.call("audio.import", track=track, file=str(file), slot=0, warp=c.warped, name=c.name)
    clip = {"$obj": info["ref"]}
    L.call("clip.set", clip=clip, props={"looping": False})  # one pass while its markers go in
    d, hint = 0.0, None
    if c.warped:
        markers, d = zeroed(c)
        fit = L.call("clip.warp_to", clip=clip, markers=markers, end=c.end_marker - d)
        if not fit["matched"]:
            why = "; ".join(fit.get("why_missing") or [])
            raise LiveError("LIVE_ERROR", f"Live didn't take all the warp markers of '{c.name or file.name}' ({why}).")
        hint = fit.get("end_why") and f"setting the end, {fit['end_why']}"
    if c.looping:  # first: looping changes what the loop and markers mean
        L.call("clip.set", clip=clip, props={"looping": True})
    a, b = (c.loop_start, c.loop_end) if c.looping else (c.start_marker, c.end_marker)
    props = {"loop_start": a - d, "loop_end": b - d, "start_marker": c.start_marker - d, "end_marker": c.end_marker - d,
             "pitch_coarse": c.pitch_coarse, "pitch_fine": c.pitch_fine, "muted": c.muted}
    if c.warped:
        props["warp_mode"] = c.warp_mode
    L.call("clip.set", clip=clip, props=props)
    length = (b - a) if c.warped else (b - a) * float(L.song(True)["tempo"]) / 60.0
    prep = dict(_settle(L, clip, length, hint=hint), ref=info["ref"])
    dest = L.call("track.info", track=track, include=["clips"])
    _copy_in(L, prep, dest, placement.Span(at, at + length, (0.0, 0.0), c.warped), _Cleanup(L))
    L.call("clip.delete", clip=clip)
    if c.looping and abs((c.end - c.start) - length) > 1e-3:
        notes.append(f"'{c.name or file.name}' loops, and Live places one pass of its loop: drag its end out to bar "
                     f"{L.to_bar(at + c.end - c.start):g} to play it as long as in the project.")
