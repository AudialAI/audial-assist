"""The tools that write files keep the old file first, end to end through the tool (so a write made in a worker
thread is recorded too)."""
import json

from fake_live import write_wav

from audial_live import server as srv
from audial_live import undo_store


def _records() -> list[dict]:
    d = undo_store.history_dir() / "actions"
    return [json.loads(p.read_text()) for p in sorted(d.glob("*.json"))] if d.exists() else []


def _midi_track(stack):
    stack.song.create_midi_track(-1)


def _export(tool, p, **kw):
    return tool("export_midi", file=str(p), tracks=[0], **kw)


def test_export_midi_over_an_existing_file_keeps_the_old_one(tool, stack, tmp_path):
    _midi_track(stack)
    p = tmp_path / "out.mid"
    p.write_bytes(b"old bytes")
    out = _export(tool, p)
    assert out["replaced"] == [str(p)]
    assert p.read_bytes() != b"old bytes"
    (rec,) = _records()
    (f,) = rec["files"]
    assert (undo_store.history_dir() / f["before"]["copy"]).read_bytes() == b"old bytes"


def test_export_midi_to_a_new_file_says_nothing_was_replaced(tool, stack, tmp_path):
    _midi_track(stack)
    out = _export(tool, tmp_path / "new.mid")
    assert "replaced" not in out
    (rec,) = _records()
    assert rec["files"][0]["before"] == {"exists": False}


def test_export_clip_audio_keeps_the_old_file(tool, stack, tmp_path):
    stack.song.create_audio_track(-1)
    wav = write_wav(str(tmp_path / "x.wav"), seconds=5.0)
    tool("import_audio", files=[wav], track=0, bar=1)
    before = len(_records())
    dest = tmp_path / "cut.wav"
    dest.write_bytes(b"old audio")
    out = tool("export_clip_audio", clip={"track": 0, "arrangement": 0}, file=str(dest))
    assert out["replaced"] == [str(dest)]
    new = [r for r in _records()][before:]
    assert len(new) == 1 and new[0]["tool"] == "export_clip_audio"
    assert (undo_store.history_dir() / new[0]["files"][0]["before"]["copy"]).read_bytes() == b"old audio"


def test_export_audio_in_a_worker_thread_keeps_the_old_file(tool, stack, tmp_path):
    """export_audio writes from anyio worker threads: the copy must still be made."""
    from fake_live import Device  # noqa: F401
    t = stack.song.create_midi_track(-1)
    t.name = "Keys"
    tool("create_clip", track=0, bar=1, length=1, notes=[[60, 0, 0.5]])
    dest = tmp_path / "keys.wav"
    dest.write_bytes(b"old mix")
    out = tool("export_audio", file=str(dest), tracks=["Keys"], start_bar=1, end_bar=2)
    assert out["replaced"] == [str(dest)]
    recs = [r for r in _records() if r["tool"] == "export_audio"]
    assert len(recs) == 1
    assert (undo_store.history_dir() / recs[0]["files"][0]["before"]["copy"]).read_bytes() == b"old mix"


def test_staged_preset_copy_keeps_a_replaced_preset(tmp_path, monkeypatch):
    from audial_live import install
    from audial_live.tools import content
    ul = tmp_path / "User Library"
    monkeypatch.setattr(install, "find_user_library", lambda: ul)
    src = tmp_path / "pad.vstpreset"
    src.write_bytes(b"new preset")
    staged = ul / "Presets" / "Audial" / "pad.vstpreset"
    staged.parent.mkdir(parents=True)
    staged.write_bytes(b"old preset")
    a = undo_store.begin("load_device", "Load a device", 1)
    content.stage_preset(str(src))
    info = undo_store.end(a)
    assert info and info["files"] == 1
    assert staged.read_bytes() == b"new preset"
    rec = _records()[0]
    assert (undo_store.history_dir() / rec["files"][0]["before"]["copy"]).read_bytes() == b"old preset"


def test_snapshot_store_change_is_recorded(tool, stack, tmp_path):
    from fake_live import Device, DeviceParameter
    t = stack.song.create_midi_track(-1)
    t.devices.append(Device("Operator", params=[DeviceParameter("Tone", 0.3)]))
    store = tmp_path / "store.json"
    tool("snapshots", action="save", name="a", device={"track": 0, "index": 0})
    first = store.read_bytes()
    tool("snapshots", action="save", name="b", device={"track": 0, "index": 0})
    recs = [r for r in _records() if r["tool"] == "snapshots"]
    assert len(recs) == 2
    assert recs[0]["files"][0]["before"] == {"exists": False}
    assert (undo_store.history_dir() / recs[1]["files"][0]["before"]["copy"]).read_bytes() == first


def test_a_write_that_cant_keep_a_copy_doesnt_happen(tool, stack, tmp_path, monkeypatch):
    _midi_track(stack)
    p = tmp_path / "out.mid"
    p.write_bytes(b"precious")

    def no(*a, **k):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(undo_store, "_clonefile", no)
    monkeypatch.setattr(undo_store, "_copy", no)
    assert "couldn't keep a copy" in tool.fails("export_midi", file=str(p), tracks=[0])
    assert p.read_bytes() == b"precious"
    assert _records() == []


class _Log:
    enabled = True

    def __init__(self):
        self.events = []

    def emit(self, ev):
        self.events.append(ev)


def test_tool_end_event_carries_the_undo_id(tool, stack, tmp_path, monkeypatch):
    log = _Log()
    monkeypatch.setattr(srv, "applog", log)
    _midi_track(stack)
    p = tmp_path / "out.mid"
    p.write_bytes(b"old")
    _export(tool, p)
    end = [e for e in log.events if e["phase"] == "end" and e["tool"] == "export_midi"][0]
    assert end["undo"]["files"] == 1 and end["undo"]["live"] == 0
    assert end["undo"]["id"] == _records()[0]["id"]


def test_a_failed_call_that_changed_a_file_stays_undoable(tool, stack, tmp_path, monkeypatch):
    log = _Log()
    monkeypatch.setattr(srv, "applog", log)
    _midi_track(stack)
    p = tmp_path / "out.mid"
    p.write_bytes(b"old")
    from audial_live import midi_io
    real = midi_io.mido.MidiFile.save

    def save_then_die(self, *a, **k):
        real(self, *a, **k)
        raise OSError("disk went away")
    monkeypatch.setattr(midi_io.mido.MidiFile, "save", save_then_die)
    tool.fails("export_midi", file=str(p), tracks=[0])
    end = [e for e in log.events if e["phase"] == "end"][0]
    assert end["ok"] is False and end["undo"]["files"] == 1


def test_read_tools_record_nothing(tool, stack, monkeypatch):
    log = _Log()
    monkeypatch.setattr(srv, "applog", log)
    began = []
    real = undo_store.begin
    monkeypatch.setattr(undo_store, "begin", lambda *a, **k: began.append(a) or real(*a, **k))
    tool("get_set")
    assert began == [] and _records() == []
    assert all("undo" not in e for e in log.events)


def test_a_call_that_writes_nothing_leaves_no_record(tool, stack):
    _midi_track(stack)
    tool("get_set")
    assert _records() == []


def test_a_record_that_cant_be_closed_doesnt_lose_the_tools_result(tool, stack, tmp_path, monkeypatch):
    import errno
    log = _Log()
    monkeypatch.setattr(srv, "applog", log)
    _midi_track(stack)
    p = tmp_path / "out.mid"
    p.write_bytes(b"old")

    def full(self):
        raise OSError(errno.ENOSPC, "No space left on device")
    monkeypatch.setattr(undo_store.Action, "close", full)
    out = _export(tool, p)
    assert out["replaced"] == [str(p)]
    end = [e for e in log.events if e["phase"] == "end"][0]
    assert end["ok"] is True and "No space" in end["undo_error"] and "undo" not in end
    (rec,) = _records()
    assert rec["status"] == "pending" and rec["files"][0]["before"]["copy"]
