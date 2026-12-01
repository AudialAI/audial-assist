"""Against the real Live (AUDIAL_LIVE=1 uv run pytest -m live tests/live -s).

Safe by design: refuses sets with more than MAX_TRACKS tracks, works only on tracks it creates (named
"zz audial test …"), deletes them afterwards and restores the song settings it touches. export tests play audio.
"""
import asyncio
import json
import os
import statistics
import time
from pathlib import Path

import mido
import numpy as np
import pytest
import soundfile as sf

pytestmark = pytest.mark.live
MAX_TRACKS = int(os.environ.get("AUDIAL_LIVE_MAX_TRACKS", "60"))
PREFIX = "zz audial test"
OUT = Path(__file__).parent.parent / "fixtures" / "live-run"
RESYNTH = Path.home() / "Music/Ableton/User Library/Samples/Audial Resynth Tests 2026-11-15"
VITAL_PRESET = "R01 Synth pluck - Vital.vstpreset"


@pytest.fixture(scope="module")
def env():
    if os.environ.get("AUDIAL_LIVE") != "1":
        pytest.skip("set AUDIAL_LIVE=1 to run against Live")
    from audial_live import server as srv
    from audial_live.live import Live

    L = Live()
    hello = L.client.connect()
    snap = L.call("set.snapshot", scenes=False)
    if len(snap["tracks"]) > MAX_TRACKS:
        pytest.skip(f"the open set has {len(snap['tracks'])} tracks; open a smaller set (or raise AUDIAL_LIVE_MAX_TRACKS)")
    saved = {k: snap["song"].get(k) for k in ("tempo", "signature_numerator", "signature_denominator", "loop",
                                             "loop_start", "loop_length", "metronome", "current_song_time")}
    srv._live = L
    OUT.mkdir(parents=True, exist_ok=True)

    def tool(_tool, **args):
        from mcp.server.mcpserver.exceptions import ToolError
        try:
            res = asyncio.run(srv.mcp.call_tool(_tool, args))
        except ToolError as e:
            raise AssertionError(str(e))
        sc = res.structured_content
        if sc is not None:
            return sc.get("result", sc) if isinstance(sc, dict) and set(sc) == {"result"} else sc
        return json.loads(res.content[0].text)

    yield {"L": L, "tool": tool, "hello": hello}
    # clean up: our tracks, then settings
    snap = L.call("set.snapshot", scenes=False)
    ours = [t["i"] for t in snap["tracks"] if t["name"].startswith(PREFIX) and t.get("group") is None]
    for i in sorted(ours, reverse=True):
        try:
            L.call("track.delete", track=i)
        except Exception as e:  # noqa: BLE001
            print("cleanup:", e)
    L.call("lom.set", target="song", props={k: v for k, v in saved.items() if v is not None})
    L.call("lom.call", target="app_view", method="focus_view", args=["Arranger"])
    L.close()


def _new(env, kind, name, **extra):
    return env["tool"]("create_tracks", tracks=[dict(kind=kind, name=f"{PREFIX} {name}", **extra)])["created"][0]


def test_probe_api(env):
    """Record what this Live offers (saved as a fixture for comparing Live versions, e.g. Live 13)."""
    L = env["L"]
    if not L.call("ping") or not env["hello"].get("features", {}).get("dev_exec"):
        pytest.skip("dev.exec is off (create ~/.audial/live/dev-exec to probe Live's API)")
    code = r'''
import sys
def names(o): return sorted(n for n in dir(o) if not n.startswith("_"))
t = song.tracks[0] if len(song.tracks) else song.master_track
result = {
  "python": sys.version, "live": "%d.%d.%d" % (app.get_major_version(), app.get_minor_version(), app.get_bugfix_version()),
  "Live": names(Live), "Base": names(Live.Base), "has_timer": hasattr(Live.Base, "Timer"),
  "Conversions": names(Live.Conversions) if hasattr(Live, "Conversions") else None,
  "Song": names(type(song)), "Track": names(type(t)), "Clip": names(Live.Clip.Clip),
  "ClipSlot": names(Live.ClipSlot.ClipSlot), "Device": names(Live.Device.Device),
  "RackDevice": names(Live.RackDevice.RackDevice) if hasattr(Live, "RackDevice") else None,
  "SongView": names(type(song.view)), "AppView": names(type(app.view)), "Browser": names(type(app.browser)),
  "type_module": [type(song).__module__, type(song.tracks).__name__ if len(song.tracks) else None],
}
'''
    info = L.call("dev.exec", code=code)
    (OUT / f"probe-{info['live']}.json").write_text(json.dumps(info, indent=1))
    print("\nLive", info["live"], "| Python", info["python"].split()[0], "| Timer:", info["has_timer"])
    print("Song time edits:", [n for n in info["Song"] if n in ("delete_time", "duplicate_time", "insert_silence")])
    print("Track:", [n for n in info["Track"] if n.startswith(("create_", "insert_", "duplicate_"))])
    print("Conversions:", info["Conversions"])
    assert info["live"].startswith("12.")


def test_round_trips_are_fast(env):
    L = env["L"]
    c = L.client
    ping = []
    for _ in range(40):
        t0 = time.perf_counter()
        c.call("ping")
        ping.append((time.perf_counter() - t0) * 1000)
    steps = [{"op": "lom.get", "args": {"target": "song", "props": ["tempo"]}} for _ in range(200)]
    t0 = time.perf_counter()
    c.batch(steps)
    batch_ms = (time.perf_counter() - t0) * 1000
    t0 = time.perf_counter()
    snap = c.call("set.snapshot")
    snap_ms = (time.perf_counter() - t0) * 1000
    st = c.call("dev.stats")
    med = statistics.median(ping)
    print(f"\nping median {med:.1f} ms (min {min(ping):.1f}, max {max(ping):.1f}); 200-step batch {batch_ms:.1f} ms; "
          f"snapshot of {len(snap['tracks'])} tracks {snap_ms:.1f} ms")
    print("ticks:", {k: (round(1000 * v["median"], 2) if v else None) for k, v in st["tick_intervals_s"].items()},
          "timer:", st["features"].get("timer"))
    (OUT / "bench.json").write_text(json.dumps({"ping_ms": ping, "batch200_ms": batch_ms, "snapshot_ms": snap_ms,
                                                "stats": st}, indent=1))
    # one Live tick is ~10 ms; back-to-back reads are answered within the same tick
    assert med < 20 and batch_ms < 60


def test_tracks_audio_midi_preset_in_one_call(env, tmp_path):
    L, tool = env["L"], env["tool"]
    src = RESYNTH / "R03 Pad - source.wav"
    if not src.exists():
        pytest.skip("Resynth test samples not in the User Library")
    secs = sf.info(str(src)).frames / sf.info(str(src)).samplerate
    tempo = L.song(True)["tempo"]
    t0 = time.perf_counter()
    out = tool("create_tracks", tracks=[
        {"kind": "audio", "name": f"{PREFIX} source", "audio": {"file": str(src), "bar": 3}},
        {"kind": "midi", "name": f"{PREFIX} vital", "devices": [{"preset": str(
            Path.home() / "Music/Ableton/User Library/Presets/Instruments/Audial Resynth Tests 2026-11-15" / VITAL_PRESET)}],
         "midi": {"bar": 3, "length": 2 * secs * tempo / 60, "notes": [{"pitch": 60, "start": 0, "duration": 2 * secs * tempo / 60}]}},
    ])
    dt = time.perf_counter() - t0
    a = L.call("clip.info", clip={"track": out["created"][0]["index"], "arrangement": 0})
    m = L.call("clip.info", clip={"track": out["created"][1]["index"], "arrangement": 0})
    devs = L.call("track.info", track=out["created"][1]["index"], include=["devices"])["devices"]
    print(f"\ncreated 2 tracks with audio, preset and notes in {dt:.2f} s; audio clip warping={a['warping']} "
          f"end_marker={a['end_marker']:.3f} s (file {secs:.3f} s); devices={[d['name'] for d in devs]}")
    assert a["warping"] is False and abs(a["end_marker"] - secs) < 0.01
    assert abs(m["length"] - 2 * secs * tempo / 60) < 1e-3
    assert [d["name"] for d in devs] == ["Vital"]


def test_notes_params_envelope_and_watch(env):
    L, tool = env["L"], env["tool"]
    t = _new(env, "midi", "op", devices=["Operator"])
    ti = t["index"]
    tool("create_clip", track=ti, slot=0, length=4, notes=[[60, 0, 1, 100], [64, 1, 1, 90], [67, 2, 1, 80]])
    got = tool("get_notes", clip={"track": ti, "slot": 0})
    assert got["count"] == 3
    tool("transform_notes", clip={"track": ti, "slot": 0}, transpose=12)
    assert [n["pitch"] for n in tool("get_notes", clip={"track": ti, "slot": 0})["notes"]] == [72, 76, 79]
    dev = tool("get_device", device={"track": ti, "index": 0})
    names = [p["name"] for p in dev["parameters"]]
    print("\nOperator params:", len(names), names[:8])
    r = tool("set_device_params", device={"track": ti, "index": 0}, values={"Filter Freq": "1.00 kHz"})
    print("Filter Freq ->", r)
    tool("set_tracks", updates=[{"track": ti, "volume": "-6 dB", "pan": "20L"}])
    mix = L.call("track.info", track=ti, include=["mixer"])["mixer"]
    print("volume", mix["volume"]["display"], "pan", mix["pan"]["display"])
    assert mix["volume"]["display"].startswith("-6") and mix["pan"]["display"] == "20L"
    env_out = tool("clip_automation", clip={"track": ti, "slot": 0}, action="set",
                   parameter={"track": ti, "mixer": "volume"}, points=[[0, 0.3], [2, 0.8]], ramp=0.25)
    got_env = tool("clip_automation", clip={"track": ti, "slot": 0}, action="get",
                   parameter={"track": ti, "mixer": "volume"}, sample_every=1.0)
    print("envelope:", env_out, got_env["points"][:4])
    assert got_env["has_envelope"]
    w = tool("watch", action="add", target={"track": ti}, prop="name")
    L.call("lom.set", target={"track": ti}, props={"name": f"{PREFIX} op renamed"})
    time.sleep(0.05)
    ch = tool("watch", action="changes")
    tool("watch", action="remove", id=w["id"])
    print("watch:", ch["changes"])
    assert ch["changes"].get(w["id"])


def test_midi_import_export_roundtrip(env, tmp_path):
    tool = env["tool"]
    mf = mido.MidiFile(ticks_per_beat=480)
    tr = mido.MidiTrack()
    tr.append(mido.MetaMessage("track_name", name=f"{PREFIX} midi in"))
    for i, p in enumerate([60, 62, 64, 65, 67, 69, 71, 72]):
        tr.append(mido.Message("note_on", note=p, velocity=60 + 8 * i, time=0))
        tr.append(mido.Message("note_off", note=p, velocity=0, time=240))
    mf.tracks.append(tr)
    path = tmp_path / "in.mid"
    mf.save(str(path))
    out = tool("import_midi", file=str(path), bar=9, instrument="Operator")
    ti = out["tracks"][0]["track"]["index"]
    res = tool("export_midi", file=str(OUT / "roundtrip.mid"), tracks=[ti], start_bar=9)
    back = mido.MidiFile(res["file"])
    ons = [m for m in back.tracks[1] if m.type == "note_on"]
    print("\nexported", len(ons), "notes; first", ons[0])
    assert [m.note for m in ons] == [60, 62, 64, 65, 67, 69, 71, 72]
    assert [m.velocity for m in ons] == [60 + 8 * i for i in range(8)]


def test_export_audio_master_and_stem(env):
    L, tool = env["L"], env["tool"]
    t = _new(env, "midi", "tone", devices=["Operator"])
    ti = t["index"]
    tool("create_clip", track=ti, bar=1, length=8, notes=[[69, 0, 8, 110]])
    # solo our tone so the export only hears it
    tool("set_tracks", updates=[{"track": ti, "solo": True, "volume": "-12 dB"}])
    keys = ("loop", "loop_start", "loop_length", "punch_in", "punch_out", "metronome", "record_mode", "arrangement_overdub")
    before = {k: L.song(True).get(k) for k in keys}
    try:
        t0 = time.perf_counter()
        out = tool("export_audio", file=str(OUT / "master.wav"), start_bar=1, end_bar=2)
        dt = time.perf_counter() - t0
        f = out["files"][0]
        x, sr = sf.read(f["file"])
        print(f"\nmaster export: {f['seconds']:.3f} s at {sr} Hz, peak {f['peak_dbfs']} dBFS, took {dt:.1f} s")
        bpm = L.song(True)["tempo"]
        assert abs(f["seconds"] - 4 * 60 / bpm) < 0.01 and f["peak_dbfs"] is not None and f["peak_dbfs"] > -40
        spec = np.abs(np.fft.rfft(x[:, 0] if x.ndim > 1 else x))
        peak_hz = np.argmax(spec) * sr / (2 * (len(spec) - 1))
        print(f"dominant frequency {peak_hz:.1f} Hz (A4 = 440)")
        assert abs(peak_hz - 440) < 15
        out = tool("export_audio", file=str(OUT / "stem.wav"), tracks=[ti], start_bar=1, end_bar=2)
        print("stem export:", out["files"][0]["seconds"], "s, peak", out["files"][0]["peak_dbfs"])
        assert out["files"][0]["peak_dbfs"] > -40
        snap = L.call("set.snapshot", scenes=False)
        assert not any(r["name"].startswith("Audial export") for r in snap["tracks"])
        after = {k: L.song(True).get(k) for k in keys}
        assert after == before, (before, after)  # settings restored, read on a later tick
    finally:
        tool("set_tracks", updates=[{"track": ti, "solo": False}])


def test_browser_and_groups(env):
    L, tool = env["L"], env["tool"]
    r = tool("browse", query="EQ Eight")
    print("\nbrowse EQ Eight:", [x["name"] for x in r["results"][:5]])
    assert r["results"]
    snap = L.call("set.snapshot", scenes=False)
    if not any(t["kind"] == "group" for t in snap["tracks"]):
        pytest.skip("no group in this set to copy (make_group needs one)")
    out = tool("make_group", name=f"{PREFIX} group", tracks=[{"kind": "audio", "name": f"{PREFIX} g1"},
                                                            {"kind": "midi", "name": f"{PREFIX} g2"}])
    print("make_group:", out)
    gi = out["group"]["index"]
    info = L.call("track.info", track=gi, include=[])
    assert info["kind"] == "group" and len(info["children"]) == 2


def test_arrangement_time_and_clip_move(env):
    """Time edits touch every track, so this only runs when no other track has arrangement clips."""
    L, tool = env["L"], env["tool"]
    snap = L.call("set.snapshot", include=["clips"], scenes=False)
    others = [t["name"] for t in snap["tracks"] if not t["name"].startswith(PREFIX) and t.get("arrangement")]
    if others:
        pytest.skip(f"tracks outside the test have arrangement clips: {others[:5]}")
    # earlier tests' tracks have clips of their own; they're done with, so remove them first
    for t in sorted((t for t in snap["tracks"] if t["name"].startswith(PREFIX) and t.get("group") is None),
                    key=lambda t: -t["i"]):
        L.call("track.delete", track=t["i"])
    t = _new(env, "midi", "time edits")
    ti = t["index"]
    tool("create_clip", track=ti, bar=1, length=4, notes=[[60, 0, 1, 100]], name="one")
    tool("create_clip", track=ti, bar=3, length=8, notes=[[62, 0, 1, 100]], name="two")

    def layout():
        rows = L.call("set.snapshot", include=["clips"], scenes=False)["tracks"]
        row = next(r for r in rows if r["i"] == ti)
        return [(name, round(s, 3), round(e, 3)) for s, e, name in row.get("arrangement", [])]

    print("\nbefore", layout())
    assert layout() == [("one", 0.0, 4.0), ("two", 8.0, 16.0)]
    out = tool("arrangement_time", action="insert_silence", start_bar=3, end_bar=4)
    print("insert_silence", out, layout())
    assert layout() == [("one", 0.0, 4.0), ("two", 12.0, 20.0)]
    tool("arrangement_time", action="delete", start_bar=2, end_bar=4)
    assert layout() == [("one", 0.0, 4.0), ("two", 4.0, 12.0)]
    tool("arrangement_time", action="duplicate", start_bar=1, end_bar=2)
    print("duplicate", layout())
    assert layout() == [("one", 0.0, 4.0), ("one", 4.0, 8.0), ("two", 8.0, 16.0)]
    try:
        tool("arrangement_time", action="delete", start_bar=3, end_bar=4)
        raise AssertionError("a clip crosses bar 4, so this should be refused")
    except AssertionError as e:
        assert "cross an edit point" in str(e), e
    tool("clip_action", clip={"track": ti, "bar": 3}, action="move", to_bar=5)
    print("moved", layout())
    assert layout() == [("one", 0.0, 4.0), ("one", 4.0, 8.0), ("two", 16.0, 24.0)]
    notes = tool("get_notes", clip={"track": ti, "bar": 5})
    print("notes after the move", notes)
