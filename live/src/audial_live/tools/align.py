"""align_midi_to_audio: move and stretch a MIDI clip's notes onto the recording it was made from (audial_live.align;
the design's steps 1, 8 and 9).

The order suits the app's turns (a turn closes after 30 s without a write): every read first, then the analysis in this
process, then a backup .mid, then all note changes in one round trip (one notes.modify per clip, in one batch), then
one read back to check that Live kept every note."""
from __future__ import annotations

import datetime
import os
import statistics as stt
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any, Literal

import anyio
from mcp.server.mcpserver import Context
from pydantic import Field

from audial_live.align import livepad, pipeline, validate
from audial_live.align.timemap import ClipTime
from audial_live.align.types import Note
from audial_live.client import LiveError
from audial_live.midi_io import MidiTrack, write_midi
from audial_live.tools._common import WRITE, guarded
from audial_live.tools.media import _safe_file

BACKUP_HOME = Path.home() / "Documents" / "Audial" / "MIDI backups"  # when the working folder has no ./exports
EDGE_BEATS = 1 / 960  # a note held at the clip's end starts one tick inside it (Live doesn't play a note at the end)
SAME = 1e-9  # beats: closer than this to the old value is unchanged
SESSION = ("Align MIDI to audio works on arrangement clips, and this is a Session View clip. Put it in the arrangement, "
           "over its audio, and align it there.")
TEMPO_AUTOMATED = ("This song's tempo is automated. Align MIDI to audio needs one tempo: Live says only that the tempo "
                   "is automated, not where, so the notes can't be placed reliably. Remove the tempo automation (or "
                   "align in a copy of the set without it).")
UNVERIFIED_MP3 = "this MP3's timing in Live isn't verified; check it by ear"
TEMPO_UNKNOWN = ("I couldn't check whether the tempo is automated (Live didn't answer for the song tempo), so nothing "
                 "was changed. Try again; if it keeps happening, restart Live.")
CHANGED = "The clip changed while I was analysing it; run the alignment again."
GAP_S, MIN_LEN_S = 0.005, 0.020  # a held note ends 5 ms before the next note on its key, and lasts at least 20 ms
STACK = 1e-6  # beats: two notes on one key starting closer than this would stack
START_TOL = 5e-4 + 1e-9  # beats: a clip named by its start beat, written to 3 decimals
CLIP_KEYS = ("start_time", "end_time", "start_marker", "loop_start", "loop_end", "looping")
MOVED_S, LENGTH_S = 1e-4, 1e-3  # s: as the pipeline counts (a start moved by 0.1 ms, a length changed by 1 ms)
BIG_MOVE = validate.BIG_MOVE_BEATS  # beats: a part whose result moves any note further is refused (move the clip)
PUSHED_MIN, PUSHED_FRAC = 2, 0.01  # … or that pushes more than max(2, 1 % of its notes) past one edge (extend it)
_WOULD = (("were left unchanged", "would be left unchanged"), ("was left unchanged", "would be left unchanged"),
          ("nothing was changed", "nothing would be changed"), ("nothing was moved", "nothing would be moved"),
          ("the timing was kept", "the timing would be kept"), ("was not kept", "would not be kept"),
          ("it was left as it was", "it would be left as it was"))

MidiClip = Annotated[dict[str, Any], Field(description='The arrangement MIDI clip: {"track": t, "beat": b} (starting '
                                                         'at b, else playing there), {"track": t, "arrangement": i} or '
                                                         '{"track": t, "bar": n}')]
AudioTrack = Annotated[int | str, Field(description="The audio track it was made from: id '#12', index or name")]


@dataclass(eq=False)
class _Read:
    """One pair as read from Live."""
    ref: int  # the MIDI clip
    info: dict  # its clip.info
    track: str  # the MIDI track's name
    has_rack: bool
    pad_names: dict[int, str]
    notes: list[dict]  # notes.get: every note of the clip
    inside: list[dict]  # the notes in the part of the clip that plays
    audio_track: str
    audio_info: dict
    clip: ClipTime
    path: str
    mp3_unverified: bool
    kind: str | None


def _rack(devices: list[dict]) -> tuple[bool, dict[int, str]]:
    """A Drum Rack (DrumGroupDevice) on the track, also inside a rack's chains; its pads' names by note."""
    for d in devices or []:
        if d.get("class_name") == "DrumGroupDevice" or d.get("can_have_drum_pads"):
            return True, {int(p["note"]): str(p.get("name") or "") for p in d.get("pads") or []}
        for ch in d.get("chains") or []:
            found, pads = _rack(ch.get("devices") or [])
            if found:
                return found, pads
    return False, {}


def _bars(L, a: float, b: float) -> str:
    return f"bars {L.to_bar(a):g}–{L.to_bar(b):g}"


def _starting_at(L, spec: dict) -> dict | None:
    """{"track", "at"} (a beat or a bar): the arrangement clip on that track that starts there, to the 3 decimals a
    request writes a start with (the clip "under" a beat rounded down would be the one before it); None when no clip
    starts there (then the clip playing there, as Live's lookup finds it)."""
    if "at" not in spec or "track" not in spec:
        return None
    at = float(spec["at"])
    clips = L.call("track.info", track=spec["track"], include=["clips"]).get("arrangement_clips") or []
    near = [c for c in clips if abs(float(c["start"]) - at) <= START_TOL]
    return {"$obj": min(near, key=lambda c: abs(float(c["start"]) - at))["ref"]} if near else None


def _read_pair(L, midi_clip: dict, audio_track: int | str, kind: str | None, tempo: float) -> _Read:
    spec = L.clip_spec(midi_clip)
    if "slot" in spec:
        raise LiveError("BAD_ARGS", SESSION)
    info = L.call("clip.info", clip=_starting_at(L, spec) or spec)
    name = info.get("name") or "that clip"
    if not info.get("is_midi_clip"):
        raise LiveError("BAD_ARGS", f"'{name}' is an audio clip, not a MIDI clip: choose the MIDI clip to align.")
    if not info.get("is_arrangement_clip"):
        raise LiveError("BAD_ARGS", SESSION)
    start, end, sm = float(info["start_time"]), float(info["end_time"]), float(info.get("start_marker", 0.0))
    if info.get("looping") and end - start > float(info["loop_end"]) - sm + 1e-6:
        raise LiveError("BAD_ARGS", f"The MIDI clip '{name}' loops, so its notes repeat in the arrangement and a note "
                                    "would belong in several places. Turn its loop off (or consolidate it) first.")
    own = {"$obj": info["ref"]}
    if "track" in spec:
        tspec = spec["track"]
    else:
        tspec = {"$obj": L.call("lom.get", target=own, props=["canonical_parent"])["canonical_parent"]["$obj"]}
    ti = L.call("track.info", track=tspec, include=["devices"])
    has_rack, pads = _rack(ti.get("devices") or [])
    notes = L.call("notes.get", clip=own)["notes"]
    ids = [int(n["id"]) for n in notes]
    if len(set(ids)) != len(ids):
        raise LiveError("LIVE_ERROR", f"Live reported the same note id twice in '{name}', so its notes can't be "
                                      "changed safely by id. Nothing was changed.")
    hi = sm + (end - start)
    inside = [n for n in notes if sm - SAME <= float(n["start"]) < hi - SAME]

    at = L.call("track.info", track=audio_track, include=["clips"])
    aname = at.get("name") or str(audio_track)
    if at.get("kind") != "audio":
        raise LiveError("BAD_ARGS", f"'{aname}' isn't an audio track: choose the track that holds the recording.")
    best, most = None, 0.0
    for c in at.get("arrangement_clips") or []:
        o = min(float(c["end"]), end) - max(float(c["start"]), start)
        if o > most + 1e-9:
            best, most = c, o
    if best is None:
        raise LiveError("NOT_FOUND", f"There's no audio clip on '{aname}' under the MIDI clip '{name}' "
                                     f"({_bars(L, start, end)}). Choose the audio track that plays under it.")
    ainfo = L.call("clip.info", clip={"$obj": best["ref"]}, warp_markers=True)
    path = ainfo.get("file_path") or best.get("file") or ""
    if not path or not os.path.isfile(path):
        raise LiveError("NOT_FOUND", f"Can't find the audio file of '{ainfo.get('name') or aname}' ({path or 'no file'}).")
    pad, verified = livepad.pad_for(path)
    try:
        ct = ClipTime.from_info(ainfo, tempo, pad)
    except ValueError as e:
        raise LiveError("LIVE_ERROR", f"Can't read the timing of the audio clip on '{aname}': {e}.")
    if ct.repeats:
        raise LiveError("BAD_ARGS", f"The audio clip on '{aname}' loops, so the same audio repeats under the MIDI and "
                                    "a note can't be matched to one place in the recording. Turn its loop off first.")
    return _Read(info["ref"], info, ti.get("name") or "", has_rack, pads, notes, inside, aname, ainfo, ct, path,
                 not verified, kind)


def _inputs(reads: list[_Read], tempo: float, sig: tuple[int, int]) -> list[pipeline.PairInput]:
    """PairInputs in song beats; notes in his midi_notes order (start, length, pitch, velocity) so same-key ties
    resolve as in his scripts; one decoded Audio per file."""
    audio: dict[str, pipeline.Audio] = {}
    out = []
    for r in reads:
        if r.path not in audio:
            audio[r.path] = pipeline.Audio.load(r.path)
        start, sm = float(r.info["start_time"]), float(r.info.get("start_marker", 0.0))
        notes = sorted((Note(int(n["id"]), int(n["pitch"]), float(n["velocity"]), start + float(n["start"]) - sm,
                             float(n["duration"])) for n in r.inside),
                       key=lambda n: (n.beat, n.dur_beats, n.pitch, n.velocity))
        out.append(pipeline.PairInput(notes=notes, clip=r.clip, audio=audio[r.path], tempo=tempo, time_sig=sig,
                                      midi_clip_name=r.info.get("name") or "", midi_track_name=r.track,
                                      audio_track_name=r.audio_track, audio_clip_name=r.audio_info.get("name") or "",
                                      file_name=os.path.basename(r.path), has_drum_rack=r.has_rack,
                                      pad_names=r.pad_names, kind=r.kind))
    return out


@dataclass
class _Plan:
    """What the tool does to one clip: the notes.modify changes, and what the report counts."""
    changes: list[dict]
    final: dict[int, tuple[float, float, int]]  # every note it played with: id -> (song beat, length beats, pitch)
    held: dict[int, str]  # id -> "start" | "end": held at that edge of the clip
    stacked: int  # held notes that would have stacked on a same-key note, kept as they were
    moved_ms: list[float]
    lengths_changed: int
    refused: str | None = None  # why nothing is written for this clip (a big move, or many notes past an edge)


def _plan(r: _Read, res: pipeline.PairResult, tempo: float) -> _Plan:
    """The changes for one pair (clip time). A note that would leave the clip is held at its edge (an arrangement
    clip can't grow there in place); a held note that would start where a same-key note starts keeps its timing
    (Live would stack or drop them); a held note ends 5 ms before the next note on its key (at least 20 ms long).

    The whole clip is refused (`refused`; _write writes nothing for it) when the result moves any note by more than
    half a beat, or pushes more than max(2, 1 % of its notes) past one edge (not counting a note already on that edge,
    which is held where it is). In place, a move that large piles notes up at the clip's edges (they can't leave it)
    and lands same-key notes on each other; the producer moves or extends the clip instead."""
    start, end, sm = float(r.info["start_time"]), float(r.info["end_time"]), float(r.info.get("start_marker", 0.0))
    spb = 60.0 / tempo
    old = {int(n["id"]): (start + float(n["start"]) - sm, float(n["duration"]), int(n["pitch"])) for n in r.inside}
    new: dict[int, list] = {}
    held: dict[int, str] = {}
    pushed = {"start": 0, "end": 0}
    biggest = 0.0
    for q in res.placed:
        b0, d0, p = old[q.id]
        if q.how == "kept" or (q.beat == b0 and q.dur_beats == d0):
            new[q.id] = [b0, d0, p]
            continue
        beat, dur = q.beat, q.dur_beats if q.dur_beats > 0 else d0
        biggest = max(biggest, abs(beat - b0))
        if beat < start - SAME:
            pushed["start"] += b0 > start + SAME
            beat, held[q.id] = start, "start"
        elif beat > end - EDGE_BEATS + SAME:
            pushed["end"] += b0 < end - EDGE_BEATS - SAME
            beat, held[q.id] = end - EDGE_BEATS, "end"
        new[q.id] = [beat, dur, p]
    refused = None
    edge = max(pushed, key=lambda e: pushed[e])
    if biggest > BIG_MOVE + SAME:
        refused = (f"it would move notes by up to {biggest:.3g} beats ({biggest * spb * 1000:,.0f} ms), more than half "
                   "a beat")
    elif pushed[edge] > max(PUSHED_MIN, PUSHED_FRAC * len(res.placed)):
        refused = f"it would push {pushed[edge]} notes past the clip's {edge}, where they'd be held at its edge"
    by_key: dict[int, list[int]] = {}
    for i, (_b, _d, p) in new.items():
        by_key.setdefault(p, []).append(i)
    stacked = [i for i in held if any(j != i and abs(new[j][0] - new[i][0]) < STACK for j in by_key[new[i][2]])]
    for i in stacked:
        new[i] = list(old[i])
        del held[i]
    for ids in by_key.values():
        order = sorted(ids, key=lambda i: new[i][0])
        for a, b in zip(order, order[1:]):
            room = new[b][0] - new[a][0] - GAP_S / spb
            if a in held and new[a][1] > room:
                new[a][1] = max(room, MIN_LEN_S / spb)
    changes, moved, lengths = [], [], 0
    for i, (beat, dur, _p) in new.items():
        b0, d0, _ = old[i]
        ch: dict[str, Any] = {}
        if abs(beat - b0) > SAME:
            ch["start"] = beat - start + sm
        if abs(dur - d0) > SAME:
            ch["duration"] = dur
        if ch:
            changes.append(dict(id=i, **ch))
        if abs(beat - b0) * spb >= MOVED_S:
            moved.append(abs(beat - b0) * spb * 1000)
        lengths += abs(dur - d0) * spb >= LENGTH_S
    return _Plan(changes, {i: tuple(v) for i, v in new.items()}, held, len(stacked), moved, lengths, refused)


def _would(text: str, dry_run: bool) -> str:
    """A dry run reports what would happen."""
    if dry_run:
        for a, b in _WOULD:
            text = text.replace(a, b)
    return text


def _backup_path(name: str, when: datetime.datetime, taken: set[Path]) -> Path:
    exports = Path.cwd() / "exports"
    folder = exports / "backups" if exports.is_dir() else BACKUP_HOME
    base = f"{_safe_file(name or 'MIDI clip')} {when:%Y-%m-%d %H%M%S}"
    p, k = folder / f"{base}.mid", 2
    while p in taken or p.exists():
        p, k = folder / f"{base} ({k}).mid", k + 1
    taken.add(p)
    return p


def _backup(r: _Read, path: Path, tempo: float, sig: tuple[int, int]) -> Path:
    """The clip as export_midi writes it, muted notes included (the tool can move them too), from the earliest point
    the tool can change: the start marker, or the loop start when a looping clip's loop starts earlier (a looping clip
    that doesn't wrap plays from the start marker)."""
    info = r.info
    sm = float(info.get("start_marker", 0.0))
    base = min(sm, float(info["loop_start"])) if info.get("looping") else sm
    ns = [dict(n, start=float(n["start"]) - base) for n in r.notes if float(n["start"]) >= base]
    return write_midi(path, [MidiTrack(info.get("name") or "MIDI clip", ns)], bpm=tempo, time_signature=sig, muted=True)


def _flag(code: str, message: str) -> dict:
    return {"code": code, "message": message}


def _part(r: _Read, res: pipeline.PairResult, plan: _Plan, dry_run: bool) -> dict:
    """The report for one pair; moved / median / max / lengths count the notes where they end up (held notes at
    their held positions). A dry run or a refused clip writes nothing, so it reports moved, lengths_changed = 0 and
    every note kept, with what it would do in would_move / would_keep / would_change_lengths (P10: a refusal that
    said "moved": 23 read like a write); a refused clip also has "refused" (why nothing was written, also a flag)."""
    refused = None
    if plan.refused:
        refused = (f"Nothing {'would be' if dry_run else 'was'} changed in this clip: {plan.refused}; move or extend "
                   "the clip first, then align again.")
        dry_run = True
    flags = [_flag(f["code"], _would(f["message"], dry_run)) for f in res.flags]
    if r.mp3_unverified:
        flags.append(_flag("mp3_unverified", UNVERIFIED_MP3))
    hidden = len(r.notes) - len(r.inside)
    if hidden:
        flags.append(_flag("outside_clip", _would(f"{hidden} note{'s' if hidden != 1 else ''} outside the part of "
                                                  "the clip that plays were left unchanged", dry_run)))
    for edge, where in (("start", "before the clip's start"), ("end", "after the clip's end")):
        n = sum(1 for v in plan.held.values() if v == edge)
        if n:
            s = "s" if n != 1 else ""
            flags.append(_flag("held_at_edge", f"{n} note{s} would move {where} and would be held at that edge (the "
                                               "clip can't grow there in place)" if dry_run else
                                               f"{n} note{s} would have moved {where} and {'were' if s else 'was'} "
                                               "held at that edge (the clip can't grow there in place)"))
    if plan.stacked:
        n, s = plan.stacked, "s" if plan.stacked != 1 else ""
        flags.append(_flag("held_kept", f"{n} note{s} would land on the clip's edge on top of another note on the "
                                        f"same key, so {'they' if s else 'it'} "
                                        f"{'would keep' if dry_run else 'kept'} the original timing"))
    if refused:
        flags.append(_flag("refused", refused))
    clip = r.info.get("name") or r.track or "MIDI clip"
    m = plan.moved_ms
    out = {"clip": clip, "audio": f"{r.audio_track}: {os.path.basename(r.path)}", "kind": res.kind,
           "kind_reason": res.kind_reason, "method": res.method, "why": _would(res.method_reason, dry_run),
           "moved": 0 if dry_run else len(m), "kept": len(r.inside) + hidden - (0 if dry_run else len(m)),
           "median_ms": round(stt.median(m), 1) if m else None,
           "max_ms": round(max(m), 1) if m else None, "lengths_changed": 0 if dry_run else plan.lengths_changed,
           "confidence": res.confidence, "flags": flags,
           # where the note-by-note pass started ("map" | "identity": the clip's own placement | "far" / "unsure" /
           # "none": nowhere, nothing moved), the share of its notes already on an attack (its position's check), and
           # whether the map was implausible (the placement z stays in the pipeline's stats: it gates nothing)
           "basis": res.stats.get("basis"), "placement_on_attack": res.stats.get("placement_on_attack"),
           "map_implausible": res.stats.get("map_implausible")}
    if dry_run:
        out.update(would_move=len(m), would_keep=len(r.inside) - len(m) + hidden,
                   would_change_lengths=plan.lengths_changed)
    if refused:
        out["refused"] = refused
    return out


def _read_all(L, pairs: list[tuple[dict, int | str, str | None]]) -> tuple[list[_Read], float, tuple[int, int]]:
    song = L.song(True)
    tempo = float(song["tempo"])
    sig = (int(song.get("signature_numerator", 4)), int(song.get("signature_denominator", 4)))
    try:
        auto = L.call("lom.get", target="song.master_track.mixer_device.song_tempo",
                      props=["automation_state"]).get("automation_state")
    except LiveError as e:
        if e.code in ("NOT_RUNNING", "TIMEOUT"):
            raise
        raise LiveError("LIVE_ERROR", TEMPO_UNKNOWN)
    if auto is None:
        raise LiveError("LIVE_ERROR", TEMPO_UNKNOWN)
    if auto:
        raise LiveError("BAD_ARGS", TEMPO_AUTOMATED)
    reads = [_read_pair(L, m, a, k, tempo) for m, a, k in pairs]
    if len({r.ref for r in reads}) != len(reads):
        raise LiveError("BAD_ARGS", "the same MIDI clip is named twice: give each MIDI clip once")
    return reads, tempo, sig


def _unchanged(L, todo: list) -> None:
    """Every clip about to change is as it was read: its position, markers and loop, and its notes. Else refuse, so
    nothing the producer did meanwhile is overwritten."""
    reqs = []
    for r, *_x in todo:
        reqs += [("clip.info", {"clip": {"$obj": r.ref}}), ("notes.get", {"clip": {"$obj": r.ref}})]
    try:
        got = L.many(reqs)
    except LiveError as e:
        if e.code in ("NOT_RUNNING", "TIMEOUT"):
            raise
        raise LiveError("CHANGED", CHANGED)

    def notes(ns):
        return sorted((int(n["id"]), int(n["pitch"]), float(n["start"]), float(n["duration"])) for n in ns)

    for k, (r, *_x) in enumerate(todo):
        info, ns = got[2 * k], got[2 * k + 1]["notes"]
        if any(info.get(key) != r.info.get(key) for key in CLIP_KEYS) or notes(ns) != notes(r.notes):
            raise LiveError("CHANGED", CHANGED)


def _neighbours(plan: _Plan) -> set[int]:
    """Same-key neighbours of the notes Live might join: held notes, and notes that end after the next note on their
    key starts."""
    by_key: dict[int, list[int]] = {}
    for i, (_b, _d, p) in plan.final.items():
        by_key.setdefault(p, []).append(i)
    out: set[int] = set()
    for ids in by_key.values():
        order = sorted(ids, key=lambda i: plan.final[i][0])
        for a, b in zip(order, order[1:]):
            ba, da, _ = plan.final[a]
            if a in plan.held or b in plan.held or ba + da > plan.final[b][0] + SAME:
                out.update((a, b))
    return out


def _write(L, reads: list[_Read], results: list[pipeline.PairResult], tempo: float, sig: tuple[int, int],
           dry_run: bool) -> dict:
    parts, todo = [], []
    for r, res in zip(reads, results):
        plan = _plan(r, res, tempo)
        parts.append(_part(r, res, plan, dry_run))
        if plan.changes and not plan.refused:
            todo.append((r, plan, parts[-1]))
    out: dict[str, Any] = {"parts": parts, "backup": None, "changed": False}
    if dry_run or not todo:
        return out
    _unchanged(L, todo)
    when, taken = datetime.datetime.now(), set()
    for r, _pl, part in todo:  # every backup before any change
        part["backup"] = str(_backup(r, _backup_path(r.info.get("name") or r.track, when, taken), tempo, sig))
    out["backup"] = todo[0][2]["backup"]
    steps = [{"id": f"m{i}", "op": "notes.modify", "args": {"clip": {"$obj": r.ref}, "notes": plan.changes}}
             for i, (r, plan, _p) in enumerate(todo)]
    done = L.batch(steps, timeout_s=120)["steps"]
    out["changed"] = True
    after = L.many([("notes.get", {"clip": {"$obj": r.ref}, "compact": True}) for r, _pl, _p in todo])
    for i, ((r, plan, part), got) in enumerate(zip(todo, after)):
        ids = {int(n["id"]) for n in r.notes}
        now = {int(row[5]) for row in got["notes"]}
        missing = ids - now
        unmatched = int((done.get(f"m{i}") or {}).get("missing") or 0)
        before, count = len(r.notes), got["count"]
        if missing and missing <= _neighbours(plan):
            part["flags"].append(_flag("notes_merged", f"Live joined {len(missing)} note{'s' if len(missing) != 1 else ''} "
                                                       "into a neighbour on the same key that now overlapped it (the "
                                                       f"clip has {count} notes, it had {before}). The backup has the "
                                                       "original notes."))
        elif missing or unmatched or count != before:
            n = max(len(missing), unmatched)
            part["flags"].append(_flag("notes_missing", (f"{n} note{'s' if n != 1 else ''} of this clip "
                                                         f"{'are' if n != 1 else 'is'} missing after the change "
                                                         if n else "The clip's notes changed unexpectedly ") +
                                       f"(it has {count} notes, it had {before}). The backup has the original notes."))
    return out


async def _in_thread(ctx: Context | None, fn, step: str, k: int, total: int):
    """Run fn in a worker thread, telling the client every second how long this step has taken."""
    out: dict[str, Any] = {}
    done = anyio.Event()

    async def work():
        try:
            out["v"] = await anyio.to_thread.run_sync(fn)
        except Exception as e:  # re-raised below, outside the task group (which would wrap it)
            out["e"] = e
        finally:
            done.set()

    async with anyio.create_task_group() as tg:
        tg.start_soon(work)
        t0 = time.monotonic()
        while not done.is_set():
            if ctx is not None:
                try:
                    await ctx.report_progress(k, total, f"{step} ({time.monotonic() - t0:.0f} s)")
                except Exception:
                    pass
            with anyio.move_on_after(1.0):
                await done.wait()
    if "e" in out:
        raise out["e"]
    return out["v"]


def register(mcp, live):
    @mcp.tool(title="Align MIDI to audio", annotations=WRITE)
    @guarded
    async def align_midi_to_audio(
        ctx: Context,
        midi_clip: MidiClip,
        audio_track: AudioTrack,
        kind: Annotated[Literal["drums", "pitched"] | None, Field(description="Omit to decide from the Drum Rack, "
                                                                                  "names and notes")] = None,
        pairs: Annotated[list[dict[str, Any]] | None, Field(description='More pairs from the same song, fitted '
                                                                            'together: [{"midi_clip", "audio_track", '
                                                                            '"kind"}]')] = None,
        dry_run: Annotated[bool, Field(description="Report without changing anything")] = False,
    ) -> dict:
        """Move and stretch a MIDI clip's notes onto the audio it was made from (the clip on audio_track under it).
        Notes keep pitch, velocity and id; only starts and lengths change. Each part gets note-by-note placement, one
        uniform correction, or keeps its timing when neither is better, and says why. Backs the clip up to a .mid
        first. Local; can take tens of seconds."""
        L = live()
        todo = [(midi_clip, audio_track, kind)]
        for p in pairs or []:
            if not isinstance(p, dict) or "midi_clip" not in p or "audio_track" not in p:
                raise LiveError("BAD_ARGS", 'each pair needs "midi_clip" and "audio_track"')
            if p.get("kind") not in (None, "drums", "pitched"):
                raise LiveError("BAD_ARGS", 'a pair\'s kind is "drums" or "pitched"')
            todo.append((p["midi_clip"], p["audio_track"], p.get("kind")))
        reads, tempo, sig = await _in_thread(ctx, lambda: _read_all(L, todo), "reading Live", 0, 3)

        def analyse():
            results = pipeline.align_pairs(_inputs(reads, tempo, sig))
            for r, res in zip(reads, results):
                if len(res.placed) != len(r.inside) or {q.id for q in res.placed} != {int(n["id"]) for n in r.inside}:
                    raise LiveError("LIVE_ERROR", "the alignment lost track of a note; nothing was changed")
            return results

        results = await _in_thread(ctx, analyse, "analysing the audio", 1, 3)
        return await _in_thread(ctx, lambda: _write(L, reads, results, tempo, sig, dry_run), "writing", 2, 3)

