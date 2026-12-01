import mido
import numpy as np
import soundfile as sf

from audial_live import audio_io
from audial_live.midi_io import MidiTrack, read_midi, write_midi


def test_midi_roundtrip_beats(tmp_path):
    notes = [{"pitch": 60, "start": 0.0, "duration": 6.581, "velocity": 100},
             {"pitch": 64, "start": 1.5, "duration": 0.25, "velocity": 80}]
    p = write_midi(tmp_path / "a.mid", [MidiTrack("Lead", notes)], bpm=126)
    mf = read_midi(p)
    assert mf.first_bpm == 126.0 or abs(mf.first_bpm - 126.0) < 0.01
    assert mf.tracks[0].name == "Lead"
    got = [(n["pitch"], n["start"], n["duration"], n["velocity"]) for n in mf.tracks[0].notes]
    assert got[0][0] == 60 and abs(got[0][2] - 6.581) < 1 / 960
    assert got[1] == (64, 1.5, 0.25, 80)


def test_midi_seconds_mode_uses_tempo_map(tmp_path):
    mf = mido.MidiFile(ticks_per_beat=480)
    tr = mido.MidiTrack()
    tr.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(60), time=0))
    tr.append(mido.Message("note_on", note=60, velocity=100, time=0))
    tr.append(mido.Message("note_off", note=60, velocity=0, time=480))     # 1 beat at 60 bpm = 1 s
    tr.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(120), time=0))
    tr.append(mido.Message("note_on", note=62, velocity=100, time=480))    # starts 1 s + 0.5 s
    tr.append(mido.Message("note_off", note=62, velocity=0, time=480))
    mf.tracks.append(tr)
    mf.save(str(tmp_path / "t.mid"))
    beats = read_midi(tmp_path / "t.mid")
    assert [n["start"] for n in beats.tracks[0].notes] == [0.0, 2.0]
    secs = read_midi(tmp_path / "t.mid", timing="seconds", live_tempo=120)
    # 1.5 s at Live's 120 bpm = 3 beats; second note lasts 0.5 s = 1 beat
    assert [n["start"] for n in secs.tracks[0].notes] == [0.0, 3.0]
    assert secs.tracks[0].notes[1]["duration"] == 1.0


def test_midi_overlapping_same_pitch_and_channels(tmp_path):
    mf = mido.MidiFile(ticks_per_beat=96)
    tr = mido.MidiTrack()
    for ch in (0, 9):
        tr.append(mido.Message("note_on", channel=ch, note=36, velocity=90, time=0))
    tr.append(mido.Message("note_on", channel=0, note=36, velocity=50, time=48))
    tr.append(mido.Message("note_off", channel=0, note=36, velocity=0, time=48))
    tr.append(mido.Message("note_off", channel=0, note=36, velocity=0, time=48))
    tr.append(mido.Message("note_off", channel=9, note=36, velocity=0, time=0))
    mf.tracks.append(tr)
    mf.save(str(tmp_path / "o.mid"))
    m = read_midi(tmp_path / "o.mid")
    assert len(m.tracks) == 2 and m.tracks[1].is_drums
    assert [(n["start"], n["duration"]) for n in m.tracks[0].notes] == [(0.0, 1.0), (0.5, 1.0)]


def test_audio_cut_pads_and_reports(tmp_path):
    sr = 48000
    x = 0.5 * np.ones((sr, 2), dtype=np.float32)
    sf.write(str(tmp_path / "take.wav"), x, sr, subtype="FLOAT")
    r = audio_io.cut(tmp_path / "take.wav", tmp_path / "out.wav", 0.25, 1.0)
    assert abs(r["seconds"] - 1.0) < 1e-6 and r["channels"] == 2 and r["peak_dbfs"] == -6.02
    y, sr2 = sf.read(str(tmp_path / "out.wav"))
    assert sr2 == sr and len(y) == sr and abs(y[-1, 0]) < 1e-6  # padded tail
    assert audio_io.info(tmp_path / "out.wav")["subtype"] == "PCM_24"
