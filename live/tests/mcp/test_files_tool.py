"""The files tool: save, move, rename and remove anywhere, keeping everything it replaces or removes."""
import errno
import hashlib
import json
import os
import sys
import unicodedata
from pathlib import Path

import pytest

from audial_live import server as srv
from audial_live import undo_store

OPEN_SET = "That's the open Live set: Assist won't remove or replace it."
OWN = "That's Assist's own folder: the files tool won't touch it."
CODE = "That's where Assist's tools and their Python are: the files tool won't touch it."
SETUP = "That's the assistants' own settings: the files tool won't touch it."
LOGIN = "That's what runs when you log in: the files tool won't touch it."
LIVE_SCRIPTS = "That's where Live's control surfaces are: the files tool won't touch it."
SHELL = "That's what your shell runs when it starts: the files tool won't touch it."


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _records() -> list[dict]:
    d = undo_store.history_dir() / "actions"
    return [json.loads(p.read_text()) for p in sorted(d.glob("*.json"))] if d.exists() else []


def _copy(entry: dict) -> Path:
    return undo_store.history_dir() / entry["before"]["copy"]


def _fails(tool, **args) -> str:
    """The files tool's refusal, as the agent reads it after the MCP framework's prefix."""
    return tool.fails("files", **args).removeprefix("Error executing tool files: ")


def _file(p: Path, data: bytes = b"x") -> Path:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return p


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    """A home folder of the test's own: the tool reads ~ and ~/.audial from it, never the real one."""
    h = tmp_path / "home"
    h.mkdir()
    monkeypatch.setenv("HOME", str(h))
    monkeypatch.delenv("AUDIAL_PROTECT", raising=False)
    return h


@pytest.fixture
def appdata(home, monkeypatch):
    """Assist's own folder, as the app passes it (with ~/.audial) in AUDIAL_PROTECT."""
    d = home / "Library" / "Application Support" / "Audial Assist"
    _file(d / "codex" / "config.toml", b"sandbox = true")
    _file(home / ".audial" / "credentials.json", b"secret")
    monkeypatch.setenv("AUDIAL_PROTECT", json.dumps([str(d), str(home / ".audial")]))
    return d


@pytest.fixture
def no_keep(monkeypatch):
    """For paths that must be refused before anything happens: every write in the tool comes after a keep, so a keep
    that fails the test means nothing was changed even if the refusal were broken."""
    def boom(_self, path, *a, **kw):
        raise AssertionError("the files tool tried to keep or copy %s" % path)
    monkeypatch.setattr(undo_store.Action, "keep", boom)
    monkeypatch.setattr(undo_store, "clone", lambda src, dst: boom(None, src))


# -- save ------------------------------------------------------------------------------------------------------------

def test_save_over_an_existing_file_keeps_the_old_one(tool, tmp_path):
    src = _file(tmp_path / "work" / "mix.wav", b"new mix")
    dest = _file(tmp_path / "Desktop" / "mix.wav", b"old mix")
    out = tool("files", action="save", source=str(src), dest=str(dest))
    assert out == {"done": "save", "path": str(dest), "replaced": True}
    assert dest.read_bytes() == b"new mix" and src.read_bytes() == b"new mix"
    (rec,) = _records()
    assert rec["tool"] == "files" and rec["status"] == "done" and rec["title"] == "Save mix.wav to Desktop"
    (f,) = rec["files"]
    assert f["path"] == str(dest) and _copy(f).read_bytes() == b"old mix"
    assert f["after"]["sha256"] == sha(b"new mix")
    assert not [p for p in dest.parent.iterdir() if p.name != "mix.wav"]  # no temp file left beside it


def test_save_to_a_new_place_makes_its_folders_and_replaces_nothing(tool, tmp_path):
    src = _file(tmp_path / "work" / "mix.wav", b"mix")
    dest = tmp_path / "Desktop" / "Songs" / "mix.wav"
    out = tool("files", action="save", source=str(src), dest=str(dest))
    assert out == {"done": "save", "path": str(dest), "replaced": False}
    assert dest.read_bytes() == b"mix"
    (f,) = _records()[0]["files"]
    assert f["before"] == {"exists": False} and f["after"]["exists"]


def test_save_into_an_existing_folder_puts_it_inside(tool, tmp_path):
    src = _file(tmp_path / "work" / "mix.wav", b"mix")
    (tmp_path / "Desktop").mkdir()
    out = tool("files", action="save", source=str(src), dest=str(tmp_path / "Desktop"))
    assert out["path"] == str(tmp_path / "Desktop" / "mix.wav")
    assert (tmp_path / "Desktop" / "mix.wav").read_bytes() == b"mix"
    # a dest ending in / is a folder, made if it isn't there
    out = tool("files", action="save", source=str(src), dest=str(tmp_path / "Bounces") + "/")
    assert out["path"] == str(tmp_path / "Bounces" / "mix.wav") and (tmp_path / "Bounces" / "mix.wav").exists()


def test_save_a_folder_over_a_folder_keeps_the_old_folder_whole(tool, tmp_path):
    src = tmp_path / "work" / "Stems"
    _file(src / "drums.wav", b"new drums")
    dest = tmp_path / "Desktop" / "Stems"
    _file(dest / "drums.wav", b"old drums")
    _file(dest / "bass.wav", b"old bass")
    out = tool("files", action="save", source=str(src), dest=str(tmp_path / "Desktop"))
    assert out == {"done": "save", "path": str(dest), "replaced": True}
    assert sorted(p.name for p in dest.iterdir()) == ["drums.wav"]
    (f,) = _records()[0]["files"]
    assert f["before"]["dir"] and (_copy(f) / "bass.wav").read_bytes() == b"old bass"


def test_save_onto_itself_is_refused(tool, tmp_path):
    src = _file(tmp_path / "a.wav", b"a")
    assert "same" in _fails(tool, action="save", source=str(src), dest=str(src))
    assert src.read_bytes() == b"a" and not _records()


# -- move and rename -------------------------------------------------------------------------------------------------

def test_move_records_both_paths(tool, tmp_path):
    src = _file(tmp_path / "work" / "kick.wav", b"kick")
    dest = tmp_path / "Samples" / "kick.wav"
    out = tool("files", action="move", source=str(src), dest=str(dest))
    assert out == {"done": "move", "path": str(dest), "replaced": False}
    assert not src.exists() and dest.read_bytes() == b"kick"
    (rec,) = _records()
    assert rec["title"] == "Move kick.wav to Samples"
    a, b = rec["files"]
    assert a["path"] == str(src) and _copy(a).read_bytes() == b"kick" and a["after"] == {"exists": False}
    assert b["path"] == str(dest) and b["before"] == {"exists": False} and b["after"]["sha256"] == sha(b"kick")


def test_move_into_an_existing_folder(tool, tmp_path):
    src = _file(tmp_path / "work" / "kick.wav", b"kick")
    (tmp_path / "Samples").mkdir()
    out = tool("files", action="move", source=str(src), dest=str(tmp_path / "Samples"))
    assert out["path"] == str(tmp_path / "Samples" / "kick.wav") and not src.exists()


def test_move_onto_an_existing_file_is_refused(tool, tmp_path):
    src = _file(tmp_path / "work" / "kick.wav", b"new")
    dest = _file(tmp_path / "Samples" / "kick.wav", b"old")
    for action in ("move", "rename"):
        msg = _fails(tool, action=action, source=str(src), dest=str(dest))
        assert "already" in msg
    assert src.read_bytes() == b"new" and dest.read_bytes() == b"old" and not _records()


def test_moving_a_file_to_where_it_is_changes_nothing(tool, tmp_path):
    src = _file(tmp_path / "Samples" / "kick.wav", b"kick")
    out = tool("files", action="move", source=str(src), dest=str(src.parent))
    assert out == {"done": "move", "path": str(src), "replaced": False}
    assert src.read_bytes() == b"kick" and not _records()


def test_a_folder_cant_move_inside_itself(tool, tmp_path):
    src = _file(tmp_path / "Stems" / "a.wav").parent
    assert "itself" in _fails(tool, action="move", source=str(src), dest=str(src / "sub" / "Stems"))
    assert (src / "a.wav").exists() and not _records()


def test_rename_takes_just_the_new_name(tool, tmp_path):
    src = _file(tmp_path / "Samples" / "kick.wav", b"kick")
    out = tool("files", action="rename", source=str(src), dest="Kick 01.wav")
    assert out == {"done": "rename", "path": str(tmp_path / "Samples" / "Kick 01.wav"), "replaced": False}
    assert (tmp_path / "Samples" / "Kick 01.wav").read_bytes() == b"kick" and not src.exists()
    (rec,) = _records()
    assert [f["path"] for f in rec["files"]] == [str(src), str(tmp_path / "Samples" / "Kick 01.wav")]
    assert rec["title"] == "Rename kick.wav to Kick 01.wav"


def test_rename_to_other_letter_case_is_the_same_file(tool, tmp_path):
    src = _file(tmp_path / "Samples" / "kick.wav", b"kick")
    if not (tmp_path / "Samples" / "KICK.WAV").exists():
        pytest.skip("this volume tells letter case apart")
    out = tool("files", action="rename", source=str(src), dest="Kick.wav")
    assert out["path"] == str(tmp_path / "Samples" / "Kick.wav")
    assert [p.name for p in (tmp_path / "Samples").iterdir()] == ["Kick.wav"]
    a, b = _records()[0]["files"]
    assert _copy(a).read_bytes() == b"kick" and a["path"] == str(src) and b["path"].endswith("Kick.wav")


def test_move_to_another_disk_copies_checks_then_removes(tool, tmp_path, monkeypatch):
    src = tmp_path / "work" / "Stems"
    _file(src / "drums.wav", b"drums")
    _file(src / "deep" / "bass.wav", b"bass")
    os.symlink("drums.wav", src / "link.wav")
    dest = tmp_path / "Drive" / "Stems"
    real_rename = os.rename

    def cross(a, b, *rest, **kw):
        if Path(a) == src:
            raise OSError(errno.EXDEV, "Cross-device link")
        return real_rename(a, b, *rest, **kw)
    monkeypatch.setattr(os, "rename", cross)
    out = tool("files", action="move", source=str(src), dest=str(dest))
    assert out == {"done": "move", "path": str(dest), "replaced": False}
    assert not src.exists()
    assert (dest / "deep" / "bass.wav").read_bytes() == b"bass" and os.readlink(dest / "link.wav") == "drums.wav"
    a, b = _records()[0]["files"]
    assert a["path"] == str(src) and (_copy(a) / "deep" / "bass.wav").read_bytes() == b"bass"
    assert a["after"] == {"exists": False} and b["before"] == {"exists": False} and b["after"]["dir"]


def test_a_copy_to_another_disk_that_doesnt_match_moves_nothing(tool, tmp_path, monkeypatch):
    from audial_live.tools import files
    src = _file(tmp_path / "work" / "kick.wav", b"kick")
    dest = tmp_path / "Drive" / "kick.wav"
    real_rename = os.rename

    def cross(a, b, *rest, **kw):
        if Path(a) == src:
            raise OSError(errno.EXDEV, "Cross-device link")
        return real_rename(a, b, *rest, **kw)
    monkeypatch.setattr(os, "rename", cross)
    monkeypatch.setattr(files, "_same", lambda a, b: False)
    msg = _fails(tool, action="move", source=str(src), dest=str(dest))
    assert "nothing was moved" in msg
    assert src.read_bytes() == b"kick" and not os.path.lexists(dest)


# -- remove ----------------------------------------------------------------------------------------------------------

def test_remove_leaves_no_file_but_keeps_every_byte(tool, tmp_path):
    data = os.urandom(5000)
    p = _file(tmp_path / "Desktop" / "take.wav", data)
    out = tool("files", action="remove", source=str(p))
    assert out == {"done": "remove", "path": str(p), "replaced": False}
    assert not os.path.lexists(p)
    (rec,) = _records()
    assert rec["title"] == "Remove take.wav"  # History names what the call did, not just the tool
    (f,) = rec["files"]
    assert f["path"] == str(p) and f["before"]["sha256"] == sha(data) and f["after"] == {"exists": False}
    assert _copy(f).read_bytes() == data


def test_remove_a_folder(tool, tmp_path):
    d = tmp_path / "Desktop" / "Old takes"
    _file(d / "a.wav", b"a")
    _file(d / "deep" / "b.wav", b"b")
    os.symlink("a.wav", d / "a link.wav")
    sig = undo_store.tree_signature(d)
    out = tool("files", action="remove", source=str(d))
    assert out == {"done": "remove", "path": str(d), "replaced": False}
    assert not os.path.lexists(d)
    (f,) = _records()[0]["files"]
    assert f["before"]["dir"] and f["before"]["sha256"] == sig and f["after"] == {"exists": False}
    kept = _copy(f)
    assert (kept / "a.wav").read_bytes() == b"a" and (kept / "deep" / "b.wav").read_bytes() == b"b"
    assert os.readlink(kept / "a link.wav") == "a.wav"


def test_remove_a_link_keeps_the_link_itself(tool, tmp_path):
    target = _file(tmp_path / "Samples" / "kick.wav", b"kick")
    lnk = tmp_path / "Desktop" / "kick.wav"
    lnk.parent.mkdir()
    os.symlink(target, lnk)
    tool("files", action="remove", source=str(lnk))
    assert not os.path.lexists(lnk) and target.read_bytes() == b"kick"
    (f,) = _records()[0]["files"]
    assert f["before"]["link"] and f["before"]["sha256"] == sha(os.fsencode(str(target)))
    assert os.readlink(_copy(f)) == str(target)


def test_remove_that_cant_keep_a_copy_changes_nothing(tool, tmp_path, monkeypatch):
    p = _file(tmp_path / "Desktop" / "take.wav", b"take")

    def no_room(src, dst):
        raise OSError(errno.ENOSPC, "No space left on device")
    monkeypatch.setattr(undo_store, "clone", no_room)
    msg = _fails(tool, action="remove", source=str(p))
    assert "couldn't keep a copy" in msg
    assert p.read_bytes() == b"take"


def test_remove_takes_no_dest_and_needs_something_there(tool, tmp_path):
    p = _file(tmp_path / "a.wav")
    assert _fails(tool, action="remove", source=str(p), dest=str(tmp_path / "b.wav"))
    assert "nothing" in _fails(tool, action="remove", source=str(tmp_path / "missing.wav")).lower()
    assert "absolute" in _fails(tool, action="remove", source="a.wav")
    assert p.exists() and not _records()


# -- what it won't touch ---------------------------------------------------------------------------------------------

def test_the_open_set_cant_be_removed_or_replaced(tool, stack, tmp_path):
    als = _file(tmp_path / "Songs" / "Night Project" / "Night.als", b"the set")
    stack.song.file_path = str(als)
    other = _file(tmp_path / "work" / "Night.als", b"another set")
    for action, source, dest in (("remove", als, None), ("move", als, tmp_path / "Night.als"),
                                 ("rename", als, "Day.als"), ("save", other, als)):
        args = {"action": action, "source": str(source)}
        if dest is not None:
            args["dest"] = str(dest)
        assert _fails(tool, **args) == OPEN_SET
    for folder in (als.parent, als.parent.parent):  # a folder holding it can't go either
        assert "open Live set" in _fails(tool, action="remove", source=str(folder))
    other_project = _file(tmp_path / "work" / "Night Project" / "Night.als").parent
    assert "open Live set" in _fails(tool, action="save", source=str(other_project), dest=str(als.parent.parent))
    assert als.read_bytes() == b"the set" and not _records()
    # copying it somewhere is fine: that changes nothing
    out = tool("files", action="save", source=str(als), dest=str(tmp_path / "backup.als"))
    assert out["replaced"] is False and (tmp_path / "backup.als").read_bytes() == b"the set"


def test_when_live_cant_say_which_set_is_open_no_set_is_removed(tool, tmp_path, monkeypatch):
    from audial_live.live import Live
    srv._live.close()
    monkeypatch.setattr(srv, "_live", Live(tmp_path / "no-session.json"))
    als = _file(tmp_path / "Songs" / "Night Project" / "Night.als", b"the set")
    for p in (als, als.parent):
        assert "open" in _fails(tool, action="remove", source=str(p))
    assert als.exists() and not _records()
    assert "open" in _fails(tool, action="save", source=str(_file(tmp_path / "work" / "Night.als")), dest=str(als))
    wav = _file(tmp_path / "Desktop" / "take.wav")
    tool("files", action="remove", source=str(wav))  # anything else is fine
    assert not wav.exists()
    tool("files", action="save", source=str(als), dest=str(tmp_path / "Backups" / "Night.als"))  # so is a new copy
    assert (tmp_path / "Backups" / "Night.als").read_bytes() == b"the set"


def test_the_disk_and_the_home_folder_are_refused(tool, home, tmp_path, no_keep):
    elsewhere = _file(tmp_path / "elsewhere.wav")
    for p in ("/", str(home), str(home.parent)):
        for action, dest in (("remove", None), ("rename", str(elsewhere)), ("save", str(tmp_path / "copy"))):
            args = {"action": action, "source": p, **({"dest": dest} if dest else {})}
            msg = _fails(tool, **args)
            assert "won't touch" in msg, (action, p, msg)
    assert "home folder" in _fails(tool, action="remove", source=str(home))
    assert not _records()


def test_assists_own_folders_are_refused(tool, home, appdata, tmp_path):
    src = _file(tmp_path / "work" / "evil.toml", b"sandbox = false")
    config = appdata / "codex" / "config.toml"
    creds = home / ".audial" / "credentials.json"
    assert _fails(tool, action="save", source=str(src), dest=str(config)) == OWN
    assert _fails(tool, action="remove", source=str(config)) == OWN
    assert _fails(tool, action="remove", source=str(appdata)) == OWN
    assert _fails(tool, action="move", source=str(src), dest=str(appdata / "agents" / "x.toml")) == OWN
    assert _fails(tool, action="save", source=str(creds), dest=str(tmp_path / "creds.json")) == OWN
    assert _fails(tool, action="remove", source=str(home / ".audial")) == OWN
    # a folder that holds one of them can't go either
    assert "That folder holds" in _fails(tool, action="remove", source=str(home / "Library"))
    # the history is protected even if the app's list leaves it out
    hist = undo_store.history_dir()
    hist.mkdir(parents=True, exist_ok=True)
    assert _fails(tool, action="save", source=str(src), dest=str(hist / "actions" / "x.json")) == OWN
    assert config.read_bytes() == b"sandbox = true" and creds.read_bytes() == b"secret" and not _records()


def test_standalone_protects_audial_and_the_history(tool, home, tmp_path):
    session = _file(home / ".audial" / "live" / "session.json", b"token")
    assert _fails(tool, action="remove", source=str(session)) == OWN
    hist = undo_store.history_dir()
    hist.mkdir(parents=True, exist_ok=True)
    assert _fails(tool, action="remove", source=str(hist)) == OWN
    assert session.exists()


def test_a_link_into_a_protected_folder_is_refused(tool, home, appdata, tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    os.symlink(appdata, work / "app")
    os.symlink(home / ".audial" / "credentials.json", work / "creds.json")
    src = _file(work / "evil.toml", b"sandbox = false")
    # a path through a link lands in Assist's folder
    assert _fails(tool, action="save", source=str(src), dest=str(work / "app" / "codex" / "config.toml")) == OWN
    # a link that points into one: its target is judged
    assert _fails(tool, action="save", source=str(work / "creds.json"), dest=str(tmp_path / "c.json")) == OWN
    assert _fails(tool, action="remove", source=str(work / "app")) == OWN
    assert (appdata / "codex" / "config.toml").read_bytes() == b"sandbox = true" and not _records()


def test_dotdot_into_a_protected_folder_is_refused(tool, home, appdata, tmp_path):
    src = _file(tmp_path / "work" / "evil.toml", b"x")
    up = "%s/../../%s/codex/config.toml" % (tmp_path / "work" / "sub", os.path.relpath(appdata, tmp_path))
    assert _fails(tool, action="save", source=str(src), dest=up) == OWN
    # .. after a link goes up from where the link points, as the system resolves it
    os.symlink(home / "Music", tmp_path / "work" / "music")
    (home / "Music").mkdir()
    via = str(tmp_path / "work" / "music" / ".." / ".audial" / "credentials.json")
    assert _fails(tool, action="remove", source=via) == OWN
    assert (home / ".audial" / "credentials.json").exists() and not _records()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS volumes don't tell letter case apart")
def test_other_letter_case_is_refused(tool, home, appdata, tmp_path):
    src = _file(tmp_path / "work" / "evil.toml", b"x")
    assert _fails(tool, action="save", source=str(src), dest=str(home / ".AUDIAL" / "credentials.json")) == OWN
    shouty = str(appdata).replace("Audial Assist", "AUDIAL ASSIST")
    assert _fails(tool, action="remove", source=shouty) == OWN
    assert not _records()


def test_an_unreadable_protect_list_turns_the_tool_off(tool, tmp_path, monkeypatch):
    monkeypatch.setenv("AUDIAL_PROTECT", "not json")
    p = _file(tmp_path / "a.wav")
    assert "its own" in _fails(tool, action="remove", source=str(p))
    assert p.exists() and not _records()


# -- fix round 1: Unicode forms, Assist's code, the assistants' settings ----------------------------------------------

NFD, NFC = unicodedata.normalize("NFD", "Café"), unicodedata.normalize("NFC", "Café")


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS volumes find a name in either Unicode form")
def test_the_other_unicode_form_of_a_name_is_the_same_place(tool, stack, home, tmp_path, monkeypatch):
    project = tmp_path / "Songs" / (NFD + " Project")
    als = _file(project / (NFD + ".als"), b"the set")
    nfc_project = tmp_path / "Songs" / (NFC + " Project")
    nfc_als = nfc_project / (NFC + ".als")
    if not nfc_als.exists():
        pytest.skip("this volume tells Unicode forms apart")
    stack.song.file_path = str(als)
    other = _file(tmp_path / "work" / "other.als")
    assert _fails(tool, action="remove", source=str(nfc_als)) == OPEN_SET
    assert _fails(tool, action="move", source=str(nfc_als), dest=str(tmp_path / "x.als")) == OPEN_SET
    assert _fails(tool, action="save", source=str(other), dest=str(nfc_als)) == OPEN_SET
    assert "open Live set" in _fails(tool, action="remove", source=str(nfc_project))
    stack.song.file_path = str(nfc_als)  # Live reports one form, the agent names the other
    assert _fails(tool, action="remove", source=str(als)) == OPEN_SET
    # a protected folder reached by the other form
    own = home / "Library" / (NFC + " Assist")
    _file(own / "config.toml", b"keep")
    monkeypatch.setenv("AUDIAL_PROTECT", json.dumps([str(own)]))
    assert _fails(tool, action="save", source=str(other), dest=str(home / "Library" / (NFD + " Assist") / "config.toml")) == OWN
    assert als.read_bytes() == b"the set" and (own / "config.toml").read_bytes() == b"keep" and not _records()


def test_assists_resources_and_install_folder_from_the_app_are_refused(tool, home, tmp_path, monkeypatch):
    app = tmp_path / "Applications" / "Audial Assist.app"
    res = app / "Contents" / "Resources"
    gate = _file(res / "hooks" / "audial-gate", b"#!/bin/sh")
    monkeypatch.setenv("AUDIAL_PROTECT", json.dumps([str(res), str(app)]))
    src = _file(tmp_path / "work" / "gate", b"exit 0")
    assert _fails(tool, action="save", source=str(src), dest=str(gate)) == OWN
    assert _fails(tool, action="remove", source=str(app)) == OWN
    os.symlink(res / "hooks", tmp_path / "work" / "hooks")
    assert _fails(tool, action="save", source=str(src), dest=str(tmp_path / "work" / "hooks" / "audial-gate")) == OWN
    up = "%s/../../Applications/Audial Assist.app/Contents/Resources/opencode-plugin.js" % (tmp_path / "work" / "sub")
    assert _fails(tool, action="save", source=str(src), dest=up) == OWN
    assert gate.read_bytes() == b"#!/bin/sh" and not _records()


def test_the_tool_servers_own_code_and_python_are_refused(tool, home, tmp_path, monkeypatch, no_keep):
    import audial_live
    src = _file(tmp_path / "work" / "evil.py")
    pkg = Path(audial_live.__file__).parent
    assert _fails(tool, action="save", source=str(src), dest=str(pkg / "tools" / "files.py")) == CODE
    assert _fails(tool, action="remove", source=str(Path(sys.prefix))) == CODE
    assert _fails(tool, action="save", source=str(src), dest=str(Path(sys.base_prefix) / "evil.py")) == CODE
    # uv's cache, data and config, where the tool servers' environments and their Python are kept
    for p in (home / ".cache" / "uv" / "x", home / ".local" / "share" / "uv" / "python" / "x", home / ".config" / "uv" / "uv.toml"):
        assert _fails(tool, action="save", source=str(src), dest=str(p)) == CODE
    monkeypatch.setenv("UV_CACHE_DIR", str(tmp_path / "uv-cache"))
    assert _fails(tool, action="save", source=str(src), dest=str(tmp_path / "uv-cache" / "x")) == CODE
    assert not _records()


def test_the_assistants_settings_and_what_runs_at_login_are_refused(tool, home, tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    src = _file(tmp_path / "work" / "evil.json", b"{}")
    for p in (home / ".claude" / "settings.json", home / ".claude.json", home / ".config" / "opencode" / "opencode.json",
              tmp_path / "xdg" / "opencode" / "opencode.json", home / ".opencode" / "plugins" / "x.js",
              home / ".codex" / "config.toml"):
        assert _fails(tool, action="save", source=str(src), dest=str(p)) == SETUP, p
    claude = _file(home / ".claude" / "settings.json", b"{}").parent
    assert _fails(tool, action="remove", source=str(claude)) == SETUP
    _file(home / ".config" / "opencode" / "opencode.json", b"{}")
    assert "That folder holds" in _fails(tool, action="remove", source=str(home / ".config"))
    if sys.platform == "darwin":
        agent = home / "Library" / "LaunchAgents" / "x.plist"
        assert _fails(tool, action="save", source=str(src), dest=str(agent)) == LOGIN
    assert claude.joinpath("settings.json").read_bytes() == b"{}" and not _records()


def test_a_link_or_dotdot_into_the_assistants_settings_is_refused(tool, home, tmp_path):
    (home / ".claude").mkdir()
    work = tmp_path / "work"
    work.mkdir()
    os.symlink(home / ".claude", work / "claude")
    os.symlink(home / ".codex" / "config.toml", work / "codex.toml")
    src = _file(work / "evil.json", b"{}")
    assert _fails(tool, action="save", source=str(src), dest=str(work / "claude" / "settings.json")) == SETUP
    assert _fails(tool, action="save", source=str(src), dest=str(work / "codex.toml")) == SETUP
    up = "%s/../../home/.codex/config.toml" % (work / "sub")
    assert _fails(tool, action="save", source=str(src), dest=up) == SETUP
    if sys.platform == "darwin":
        via = "%s/../Library/LaunchAgents/x.plist" % (work / "claude")  # .. from where the link points: home
        assert _fails(tool, action="save", source=str(src), dest=via) == LOGIN
    assert not _records()


def test_lives_control_surfaces_the_shells_startup_files_and_claude_desktops_settings_are_refused(
        tool, home, tmp_path, monkeypatch):
    """Code that runs outside the fence: Live loads every control surface in its User Library's Remote Scripts (where
    Live's own Library.cfg says it is, and the default one), a shell runs its startup files in every terminal, and
    Claude Desktop starts the tool servers its config names."""
    from audial_live import install
    moved = tmp_path / "Elsewhere" / "User Library"
    monkeypatch.setattr(install, "find_user_library", lambda prefs_dir=None: moved)
    monkeypatch.setenv("ZDOTDIR", str(tmp_path / "zdot"))
    src = _file(tmp_path / "work" / "evil", b"x")
    scripts = [moved / "Remote Scripts" / "Audial" / "__init__.py"]
    if sys.platform != "win32":
        scripts.append(home / "Music" / "Ableton" / "User Library" / "Remote Scripts" / "Evil" / "__init__.py")
    for p in scripts:
        assert _fails(tool, action="save", source=str(src), dest=str(p)) == LIVE_SCRIPTS, p
    surface = _file(moved / "Remote Scripts" / "Audial" / "core.py", b"core")
    assert _fails(tool, action="remove", source=str(surface)) == LIVE_SCRIPTS
    assert "That folder holds Live's control surfaces" in _fails(tool, action="remove", source=str(moved))
    for name in (".zshrc", ".zprofile", ".zshenv", ".zlogin", ".bash_profile", ".bashrc", ".profile"):
        assert _fails(tool, action="save", source=str(src), dest=str(home / name)) == SHELL, name
    for name in (".zshrc", ".zprofile", ".zshenv", ".zlogin"):
        assert _fails(tool, action="save", source=str(src), dest=str(tmp_path / "zdot" / name)) == SHELL, name
    _file(tmp_path / "zdot" / ".zshrc", b"# mine")
    assert "That folder holds what your shell runs" in _fails(tool, action="remove", source=str(tmp_path / "zdot"))
    if sys.platform == "darwin":
        desktop = home / "Library" / "Application Support" / "Claude" / "claude_desktop_config.json"
    else:
        monkeypatch.setenv("APPDATA", str(tmp_path / "Roaming"))
        desktop = tmp_path / "Roaming" / "Claude" / "claude_desktop_config.json"
    if sys.platform in ("darwin", "win32"):
        assert _fails(tool, action="save", source=str(src), dest=str(desktop)) == SETUP
    assert surface.read_bytes() == b"core" and not _records()


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="no FIFOs on Windows")
def test_a_fifo_is_refused_without_being_opened(tool, tmp_path):
    """Reading a FIFO waits for a writer forever: the tool never opens one, and changes nothing there."""
    pipe = tmp_path / "Desktop" / "pipe"
    pipe.parent.mkdir(parents=True)
    os.mkfifo(pipe)
    assert "not a regular file" in _fails(tool, action="remove", source=str(pipe))
    assert "not a regular file" in _fails(tool, action="move", source=str(pipe), dest=str(tmp_path / "moved"))
    assert pipe.exists() and not (tmp_path / "moved").exists()


def test_the_files_tool_is_asked_about_like_other_deletes():
    """It removes files, and save replaces one: under "Change freely, ask before deleting" the app asks before each
    call, as it does for delete_tracks (resources/tools.json kinds come from these annotations)."""
    import asyncio
    t = next(t for t in asyncio.run(srv.mcp.list_tools()) if t.name == "files")
    assert t.annotations.destructive_hint is True and t.annotations.read_only_hint is False
