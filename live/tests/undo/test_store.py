import errno
import hashlib
import json
import os
from pathlib import Path

import pytest

from audial_live import undo_store

FIXTURE = Path(__file__).parent.parent / "fixtures" / "undo" / "record-v1.json"


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def hist() -> Path:
    return undo_store.history_dir()


def run(path, new=b"new", tool="t"):
    a = undo_store.begin(tool, "Title", 1)
    a.keep(path)
    if new is not None:
        Path(path).write_bytes(new)
    undo_store.end(a)
    return json.loads((hist() / "actions" / (a.id + ".json")).read_text())


def test_history_dir_uses_env(tmp_path):
    assert hist() == tmp_path / "undo"


def test_keep_copies_the_old_file_before_it_is_overwritten(tmp_path):
    f = tmp_path / "a.mid"
    f.write_bytes(b"old")
    rec = run(f)
    e = rec["files"][0]
    assert e["before"]["exists"] is True
    assert (hist() / e["before"]["copy"]).read_bytes() == b"old"
    assert e["before"]["copy"] == "copies/%s/0" % rec["id"]
    assert e["after"]["sha256"] == sha(b"new")
    assert rec["status"] == "done"


def test_a_new_file_is_recorded_as_absent_before(tmp_path):
    f = tmp_path / "new.mid"
    rec = run(f)
    assert rec["files"][0]["before"] == {"exists": False}
    assert rec["files"][0]["after"]["exists"] is True


def test_keeping_twice_in_one_action_keeps_the_first_version(tmp_path):
    f = tmp_path / "a.mid"
    f.write_bytes(b"v1")
    a = undo_store.begin("t", "T", 1)
    a.keep(f)
    f.write_bytes(b"v2")
    a.keep(f)
    f.write_bytes(b"v3")
    undo_store.end(a)
    rec = json.loads((hist() / "actions" / (a.id + ".json")).read_text())
    assert len(rec["files"]) == 1
    assert (hist() / rec["files"][0]["before"]["copy"]).read_bytes() == b"v1"


def test_pending_record_is_written_before_the_write(tmp_path):
    f = tmp_path / "a.mid"
    f.write_bytes(b"old")
    a = undo_store.begin("t", "T", 1)
    a.keep(f)
    rec = json.loads((hist() / "actions" / (a.id + ".json")).read_text())
    assert rec["status"] == "pending"
    assert (hist() / rec["files"][0]["before"]["copy"]).read_bytes() == b"old"
    undo_store.end(a)


def test_copy_falls_back_when_clone_fails(tmp_path, monkeypatch):
    def boom(src, dst):
        raise OSError(errno.EXDEV, "cross-device")

    monkeypatch.setattr(undo_store, "_clonefile", boom)
    f = tmp_path / "a.mid"
    f.write_bytes(b"old")
    rec = run(f)
    assert (hist() / rec["files"][0]["before"]["copy"]).read_bytes() == b"old"


def test_keep_refuses_when_no_copy_can_be_made(tmp_path, monkeypatch):
    def boom(*a):
        raise OSError(errno.ENOSPC, "full")

    monkeypatch.setattr(undo_store, "_clonefile", boom)
    monkeypatch.setattr(undo_store, "_copy", boom)
    f = tmp_path / "a.mid"
    f.write_bytes(b"old")
    a = undo_store.begin("t", "T", 1)
    with pytest.raises(OSError, match="couldn't keep a copy of") as ei:
        a.keep(f)
    assert str(f) in str(ei.value)
    assert f.read_bytes() == b"old"
    undo_store.end(a)


def test_keep_a_folder(tmp_path):
    d = tmp_path / "pack"
    (d / "sub").mkdir(parents=True)
    (d / "x.wav").write_bytes(b"x")
    (d / "sub" / "y.wav").write_bytes(b"y")
    a = undo_store.begin("t", "T", 1)
    a.keep(d)
    (d / "x.wav").write_bytes(b"changed")
    rec = undo_store.end(a)
    saved = json.loads((hist() / "actions" / (a.id + ".json")).read_text())
    before = saved["files"][0]["before"]
    assert before["dir"] is True and before["exists"] is True
    assert (hist() / before["copy"] / "x.wav").read_bytes() == b"x"
    assert (hist() / before["copy"] / "sub" / "y.wav").read_bytes() == b"y"
    assert rec["id"] == a.id


def test_keep_a_link_as_the_link_itself(tmp_path):
    """With link=True a symbolic link is kept as a link (as the app records one), never followed: a broken one too."""
    target = tmp_path / "kick.wav"
    target.write_bytes(b"kick")
    lnk, broken = tmp_path / "kick link.wav", tmp_path / "gone link.wav"
    os.symlink(target, lnk)
    os.symlink(tmp_path / "missing.wav", broken)
    a = undo_store.begin("t", "T", 1)
    a.keep(lnk, link=True)
    a.keep(broken, link=True)
    moved = tmp_path / "moved link.wav"
    a.keep(moved, link=True)
    os.rename(lnk, moved)
    broken.unlink()
    undo_store.end(a)
    rec = json.loads((hist() / "actions" / (a.id + ".json")).read_text())
    kept, gone, made = rec["files"]
    assert kept["before"] == {"exists": True, "link": True, "sha256": sha(os.fsencode(str(target))),
                              "copy": "copies/%s/0" % a.id}
    assert os.readlink(hist() / kept["before"]["copy"]) == str(target)
    assert os.readlink(hist() / gone["before"]["copy"]) == str(tmp_path / "missing.wav")
    assert kept["after"] == {"exists": False} and gone["after"] == {"exists": False}
    assert made["before"] == {"exists": False}
    assert made["after"] == {"exists": True, "link": True, "sha256": sha(os.fsencode(str(target)))}
    assert target.read_bytes() == b"kick"


def test_recording_says_whether_an_action_is_open():
    assert not undo_store.recording()
    a = undo_store.begin("t", "T", 1)
    assert undo_store.recording()
    undo_store.end(a)
    assert not undo_store.recording()


def test_nothing_recorded_returns_none_and_leaves_no_file():
    a = undo_store.begin("t", "T", 1)
    pending = hist() / "actions" / (a.id + ".json")
    assert undo_store.end(a) is None
    assert not pending.exists()


def test_keep_before_write_is_a_noop_outside_an_action(tmp_path):
    f = tmp_path / "a"
    f.write_bytes(b"1")
    undo_store.keep_before_write(f)
    assert not (hist() / "copies").exists()


def test_keep_before_write_uses_the_open_action(tmp_path):
    f = tmp_path / "a"
    f.write_bytes(b"1")
    a = undo_store.begin("t", "T", 1)
    undo_store.keep_before_write(str(f))
    out = undo_store.end(a)
    assert out == {"id": a.id, "files": 1, "live": 0}


def test_live_and_irreversible_are_recorded():
    a = undo_store.begin("t", "T", 1)
    a.add_live([{"op": "x"}])
    a.mark_irreversible("sent a thing")
    undo_store.end(a)
    rec = json.loads((hist() / "actions" / (a.id + ".json")).read_text())
    assert rec["live"] == [{"op": "x"}]
    assert rec["irreversible"] == ["sent a thing"]


def _shape(v):
    if isinstance(v, dict):
        return {k: _shape(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_shape(x) for x in v]
    return type(v).__name__


def test_record_matches_the_shared_fixture(tmp_path):
    f = tmp_path / "song.mid"
    f.write_bytes(b"old")
    rec = run(f, tool="export_midi")
    fx = json.loads(FIXTURE.read_text())
    assert set(rec) == set(fx)
    for k in ("v", "id", "at", "status", "source", "tool", "title", "turn", "call", "undone", "undoOf"):
        assert type(rec[k]) is type(fx[k]), k
    assert rec["v"] == 1 and rec["source"] == "audial-live" and isinstance(rec["at"], int)
    assert rec["live"] == [] and rec["irreversible"] == []
    assert _shape(rec["files"]) == _shape(fx["files"])


def tiny_tree(root: Path) -> Path:
    (root / "sub").mkdir(parents=True)
    (root / "a.txt").write_bytes(b"a")
    (root / "sub" / "b.txt").write_bytes(b"bb")
    for p in (root / "a.txt", root / "sub" / "b.txt"):
        os.utime(p, (1700000000, 1700000000))
    return root


# The same constant is asserted in test/unit/undo-store.test.ts.
TREE_SIGNATURE = "433a100a6d63e5678f67ca3fcc6587e8bf205131ac20f6fd6455ab079cb69a31"


def test_tree_signature_matches_the_shared_vector(tmp_path):
    assert undo_store.tree_signature(tiny_tree(tmp_path / "t")) == TREE_SIGNATURE


def test_a_folder_state_carries_the_tree_signature(tmp_path):
    d = tiny_tree(tmp_path / "t")
    a = undo_store.begin("t", "T", 1)
    a.keep(d)
    undo_store.end(a)
    saved = json.loads((hist() / "actions" / (a.id + ".json")).read_text())
    assert saved["files"][0]["before"]["sha256"] == TREE_SIGNATURE
    assert saved["files"][0]["after"]["sha256"] == TREE_SIGNATURE


def test_tree_signature_ignores_ds_store_and_asd_files(tmp_path):
    d = tmp_path / "t2"
    d.mkdir()
    (d / "a.wav").write_bytes(b"a")
    before = undo_store.tree_signature(d)
    (d / ".DS_Store").write_bytes(b"x")
    (d / "x.wav.asd").write_bytes(b"y")
    assert undo_store.tree_signature(d) == before


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="no FIFOs on Windows")
def test_a_fifo_is_never_opened_or_copied(tmp_path):
    """Opening a FIFO to read it waits for a writer forever: what is at one is known by its existence alone, and no
    copy of it is made, so nothing is changed there."""
    p = tmp_path / "pipe"
    os.mkfifo(p)
    assert undo_store._state(p) == {"exists": True}
    link = tmp_path / "to-pipe"
    link.symlink_to(p)
    assert undo_store._state(link) == {"exists": True}  # followed: what it points at
    a = undo_store.begin("t", "T", 1)
    with pytest.raises(OSError, match="couldn't keep a copy of .*pipe.*not a regular file"):
        a.keep(p)
    assert a.files == [] and not (hist() / "copies" / a.id).exists()
    undo_store.end(a)


def test_a_record_that_cant_be_written_keeps_nothing(tmp_path, monkeypatch):
    """The copy was made but the record saying so couldn't be written: the copy goes again, the path isn't counted as
    kept (a second keep tries again), and the write is refused."""
    f = tmp_path / "a.mid"
    f.write_bytes(b"old")
    a = undo_store.begin("t", "T", 1)
    real = undo_store._write_atomic

    def full(path, data):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(undo_store, "_write_atomic", full)
    with pytest.raises(OSError, match="couldn't keep a copy of .*a.mid.*nothing was changed"):
        a.keep(f)
    assert a.files == [] and not any((hist() / "copies" / a.id).glob("*"))
    assert f.read_bytes() == b"old"
    monkeypatch.setattr(undo_store, "_write_atomic", real)
    a.keep(f)  # tried again, and kept this time
    assert len(a.files) == 1 and (hist() / a.files[0]["before"]["copy"]).read_bytes() == b"old"
    undo_store.end(a)


def _record(id_, at, files=0):
    (hist() / "actions").mkdir(parents=True, exist_ok=True)
    (hist() / "actions" / (id_ + ".json")).write_text(json.dumps({"v": 1, "id": id_, "at": at, "status": "done"}))
    for n in range(files):
        (hist() / "copies" / id_).mkdir(parents=True, exist_ok=True)
        (hist() / "copies" / id_ / str(n)).write_bytes(b"x")


def test_prune_removes_records_and_copies_over_30_days_old():
    now = 1_800_000_000_000
    day = 86_400_000
    old, new = "a-%d-aaaaaa" % (now - 31 * day), "a-%d-bbbbbb" % (now - 29 * day)
    _record(old, now - 31 * day, files=2)
    _record(new, now - 29 * day, files=1)
    assert undo_store.prune(now) == 1
    assert sorted(p.name for p in (hist() / "actions").iterdir()) == [new + ".json"]
    assert sorted(p.name for p in (hist() / "copies").iterdir()) == [new]


def test_prune_leaves_what_isnt_a_record_of_its_own():
    """Only names that are history ids, and records that say they are that id, are pruned: never a path outside."""
    now = 1_800_000_000_000
    old = now - 40 * 86_400_000
    outside = hist().parent / "keep-me"
    outside.mkdir(parents=True)
    _record("a-%d-cccccc" % old, old)
    rec = hist() / "actions" / ("a-%d-cccccc.json" % old)
    rec.write_text(json.dumps({"v": 1, "id": "../keep-me", "at": old}))  # says it is another id
    (hist() / "actions" / "notes.json").write_text(json.dumps({"id": "../keep-me", "at": old}))
    (hist() / "actions" / "broken.json").write_text("{")
    assert undo_store.prune(now) == 0
    assert outside.exists() and rec.exists()


def test_serve_prunes_the_standalone_history_but_not_one_the_app_gave(tmp_path, monkeypatch):
    from audial_live import cli

    calls = []
    monkeypatch.setattr(undo_store, "prune", lambda now, max_age_days=30: calls.append(max_age_days) or 0)
    monkeypatch.setattr("audial_live.server.run", lambda: None)
    cli.main(["serve"])
    assert calls == []  # AUDIAL_UNDO_DIR is set (the app's history: the app prunes it)
    monkeypatch.delenv("AUDIAL_UNDO_DIR")
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / "home"))
    cli.main(["serve"])
    cli.main([])
    assert calls == [30, 30]
