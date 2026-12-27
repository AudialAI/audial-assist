"""Standard MIDI File import / export for Live clips (via mido).

Timing modes for import:
  beats   — the file's beat grid becomes Live's beat grid (tempo-independent; what a DAW does on drag-and-drop)
  seconds — keep the notes' real time positions, converted to beats at Live's tempo
"""
from __future__ import annotations

import bisect
from dataclasses import dataclass, field
from pathlib import Path

import mido

from audial_live import undo_store

GM_DRUM_CHANNEL = 9


@dataclass
class MidiTrack:
    name: str
    notes: list[dict] = field(default_factory=list)  # pitch, start, duration (beats or seconds), velocity
    channel: int | None = None
    program: int | None = None

    @property
    def is_drums(self) -> bool:
        return self.channel == GM_DRUM_CHANNEL

    @property
    def end(self) -> float:
        return max((n["start"] + n["duration"] for n in self.notes), default=0.0)


@dataclass
class MidiFile:
    ticks_per_beat: int
    tempos: list[tuple[int, int]]  # (tick, microseconds per beat)
    time_signature: tuple[int, int] | None
    tracks: list[MidiTrack]
    timing: str

    @property
    def first_bpm(self) -> float:
        return mido.tempo2bpm(self.tempos[0][1]) if self.tempos else 120.0


class _TempoMap:
    def __init__(self, tempos: list[tuple[int, int]], tpb: int):
        tempos = sorted(tempos) or [(0, 500000)]
        if tempos[0][0] != 0:
            tempos.insert(0, (0, 500000))
        self.ticks = [t for t, _ in tempos]
        self.us = [u for _, u in tempos]
        self.tpb = tpb
        self.secs = [0.0]
        for i in range(1, len(tempos)):
            self.secs.append(self.secs[-1] + (self.ticks[i] - self.ticks[i - 1]) * self.us[i - 1] / 1e6 / tpb)

    def seconds(self, tick: int) -> float:
        i = bisect.bisect_right(self.ticks, tick) - 1
        return self.secs[i] + (tick - self.ticks[i]) * self.us[i] / 1e6 / self.tpb


def read_midi(path: str | Path, timing: str = "beats", live_tempo: float | None = None,
              split_channels: bool = True) -> MidiFile:
    """Notes per track (and per channel inside a track when split_channels), positions in beats.

    timing="seconds" needs live_tempo: positions become seconds × live_tempo / 60.
    """
    if timing not in ("beats", "seconds"):
        raise ValueError("timing must be beats or seconds")
    if timing == "seconds" and not live_tempo:
        raise ValueError("timing=seconds needs Live's tempo")
    mf = mido.MidiFile(str(path))
    tpb = mf.ticks_per_beat
    tempos, sig = [], None
    raw_tracks = []
    for tr in mf.tracks:
        tick = 0
        name = tr.name or ""
        open_notes: dict[tuple[int, int], list[tuple[int, int]]] = {}
        by_channel: dict[int, list[tuple[int, int, int, int]]] = {}
        programs: dict[int, int] = {}
        for msg in tr:
            tick += msg.time
            if msg.type == "set_tempo":
                tempos.append((tick, msg.tempo))
            elif msg.type == "time_signature" and sig is None:
                sig = (msg.numerator, msg.denominator)
            elif msg.type == "track_name" and not name:
                name = msg.name
            elif msg.type == "program_change":
                programs.setdefault(msg.channel, msg.program)
            elif msg.type == "note_on" and msg.velocity > 0:
                open_notes.setdefault((msg.channel, msg.note), []).append((tick, msg.velocity))
            elif msg.type in ("note_off", "note_on"):
                stack = open_notes.get((msg.channel, msg.note))
                if stack:
                    t0, vel = stack.pop(0)  # first in, first out for overlapping same-pitch notes
                    by_channel.setdefault(msg.channel, []).append((t0, tick, msg.note, vel))
        for (ch, note), stack in open_notes.items():  # unterminated notes end at the track's last tick
            for t0, vel in stack:
                by_channel.setdefault(ch, []).append((t0, max(tick, t0 + 1), note, vel))
        raw_tracks.append((name, by_channel, programs))
    tmap = _TempoMap(tempos, tpb)

    def conv(tick: int) -> float:
        if timing == "beats":
            return tick / tpb
        return tmap.seconds(tick) * live_tempo / 60.0

    tracks: list[MidiTrack] = []
    for i, (name, by_channel, programs) in enumerate(raw_tracks):
        groups = sorted(by_channel.items()) if split_channels else [(None, [n for v in by_channel.values() for n in v])]
        for ch, notes in groups:
            if not notes:
                continue
            label = name or f"Track {i + 1}"
            if split_channels and len(by_channel) > 1:
                label = f"{label} ch{ch + 1}"
            out = []
            for t0, t1, pitch, vel in sorted(notes, key=lambda n: (n[0], n[2])):
                s, e = conv(t0), conv(t1)
                out.append({"pitch": pitch, "start": round(s, 6), "duration": round(max(e - s, 1e-4), 6), "velocity": vel})
            first_ch = ch if ch is not None else (next(iter(by_channel)) if by_channel else None)
            tracks.append(MidiTrack(label, out, first_ch, programs.get(first_ch)))
    return MidiFile(tpb, sorted(tempos), sig, tracks, timing)


def write_midi(path: str | Path, tracks: list[MidiTrack], bpm: float, time_signature: tuple[int, int] = (4, 4),
               ticks_per_beat: int = 960, muted: bool = False) -> Path:
    """A type-1 file: a tempo track, then one track per MidiTrack. Note positions are in beats. Muted notes are left
    out (as Live plays the clip) unless muted=True, which writes them as plain notes (a .mid can't mark a note muted)."""
    mf = mido.MidiFile(type=1, ticks_per_beat=ticks_per_beat)
    meta = mido.MidiTrack()
    meta.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(bpm), time=0))
    meta.append(mido.MetaMessage("time_signature", numerator=time_signature[0], denominator=time_signature[1], time=0))
    meta.append(mido.MetaMessage("end_of_track", time=0))
    mf.tracks.append(meta)
    for i, t in enumerate(tracks):
        ch = t.channel if t.channel is not None else (i % 16 if i % 16 != GM_DRUM_CHANNEL else (i + 1) % 16)
        tr = mido.MidiTrack()
        tr.append(mido.MetaMessage("track_name", name=t.name, time=0))
        if t.program is not None:
            tr.append(mido.Message("program_change", channel=ch, program=t.program, time=0))
        events = []
        for n in t.notes:
            if n.get("mute") and not muted:
                continue
            on = int(round(float(n["start"]) * ticks_per_beat))
            off = max(on + 1, int(round((float(n["start"]) + float(n["duration"])) * ticks_per_beat)))
            vel = max(1, min(127, int(round(float(n.get("velocity", 100))))))
            events.append((on, 1, mido.Message("note_on", channel=ch, note=int(n["pitch"]), velocity=vel)))
            events.append((off, 0, mido.Message("note_off", channel=ch, note=int(n["pitch"]), velocity=0)))
        events.sort(key=lambda e: (e[0], e[1]))  # offs before ons at the same tick
        last = 0
        for tick, _k, msg in events:
            tr.append(msg.copy(time=max(0, tick - last)))
            last = tick
        tr.append(mido.MetaMessage("end_of_track", time=0))
        mf.tracks.append(tr)
    path = Path(path)
    undo_store.keep_before_write(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    mf.save(str(path))
    return path
