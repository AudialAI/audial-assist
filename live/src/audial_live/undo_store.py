"""History records and kept copies: the store every file write goes through so it can be undone.

Layout under history_dir(): actions/<id>.json (one record per action, written atomically) and
copies/<id>/<n> (the bytes of each file as it was before the action touched it).
"""

import contextvars
import ctypes
import ctypes.util
import hashlib
import json
import math
import os
import re
import secrets
import shutil
import stat
import time
from pathlib import Path

RECORD_VERSION = 1
SOURCE = "audial-live"
DAY_MS = 86_400_000
_ID = re.compile(r"a-\d{13}-[0-9a-f]{6}")  # as the app's store (src/main/undo/store.ts) checks one

_current = contextvars.ContextVar("audial_undo_action", default=None)


def history_dir() -> Path:
    env = os.environ.get("AUDIAL_UNDO_DIR")
    if env:
        return Path(env)
    return Path.home() / ".audial" / "undo" / "standalone"


def _clonefile(src, dst) -> None:
    """macOS clonefile(2): an instant copy-on-write clone (files and folders on APFS)."""
    libc = ctypes.CDLL(ctypes.util.find_library("c") or "libc.dylib", use_errno=True)
    fn = getattr(libc, "clonefile", None)
    if fn is None:
        raise OSError(getattr(os, "ENOTSUP", 45), "clonefile is not available")
    if fn(os.fsencode(str(src)), os.fsencode(str(dst)), 0) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def _copy(src, dst) -> None:
    """Full copy, used when a clone isn't possible."""
    if Path(src).is_dir():
        shutil.copytree(src, dst, copy_function=shutil.copy2, symlinks=True)  # undo: temp
    else:
        shutil.copy2(src, dst)  # undo: temp


def _discard(p: Path) -> None:
    if p.is_dir() and not p.is_symlink():
        shutil.rmtree(p, ignore_errors=True)  # undo: temp
    else:
        try:
            p.unlink()  # undo: temp
        except OSError:
            pass


def clone(src: Path, dst: Path) -> None:
    """Copy src to dst (a clone when possible, else a full copy). Raises OSError if no copy was made."""
    src, dst = Path(src), Path(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        _clonefile(src, dst)
        return
    except OSError:
        _discard(dst)
    try:
        _copy(src, dst)
    except (OSError, shutil.Error) as e:
        _discard(dst)
        if isinstance(e, OSError):
            raise
        raise OSError(str(e)) from e


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def tree_signature(path) -> str:
    """sha256 of "<relpath>\\t<size>\\t<mtime ms>\\n" for every file under a folder (POSIX relpaths, lines sorted
    bytewise, symlinks listed by lstat and not followed; .DS_Store and *.asd files skipped). Python and TypeScript
    compute the same value."""
    root = str(path)
    lines: list[bytes] = []

    def walk(d: str, rel: str) -> None:
        with os.scandir(d) as it:
            for e in it:
                r = rel + e.name
                if e.is_dir(follow_symlinks=False):
                    walk(e.path, r + "/")
                elif e.name == ".DS_Store" or e.name.endswith(".asd"):
                    continue  # Finder and Live regenerate these
                else:
                    st = e.stat(follow_symlinks=False)
                    lines.append(("%s\t%d\t%d\n" % (r, st.st_size, st.st_mtime_ns // 1_000_000)).encode("utf-8"))

    walk(root, "")
    lines.sort()
    return hashlib.sha256(b"".join(lines)).hexdigest()


def _state(path: Path, link: bool = False) -> dict:
    """What is at path now. With link, a symbolic link is the link itself: its sha256 is of the target text, as the
    app's linkState records one. Something that is neither a file nor a folder (a FIFO, a socket, a device) is known
    by its existence alone: it is never opened (reading a FIFO waits for a writer forever)."""
    if link and path.is_symlink():
        return {"exists": True, "link": True, "sha256": hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest()}
    try:
        st = path.stat()
    except OSError:
        return {"exists": False}
    if stat.S_ISDIR(st.st_mode):
        return {"exists": True, "dir": True, "sha256": tree_signature(path)}
    if not stat.S_ISREG(st.st_mode):
        return {"exists": True}
    return {"exists": True, "sha256": _sha256(path), "size": st.st_size}


def _write_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp-%s" % secrets.token_hex(3))
    tmp.write_text(json.dumps(data, indent=2))  # undo: temp
    os.replace(tmp, path)  # undo: temp


class Action:
    def __init__(self, tool: str, title: str, call: int):
        now = int(time.time() * 1000)
        self.id = "a-%d-%s" % (now, secrets.token_hex(3))
        self.at = now
        self.tool = tool
        self.title = title
        self.call = call
        self.files: list[dict] = []
        self.live: list[dict] = []
        self.irreversible: list[str] = []
        self.problem: str | None = None  # what History says about it (only written when set)
        self._kept: dict[str, dict] = {}
        self._links: set[str] = set()
        self._token = None

    @property
    def record_path(self) -> Path:
        return history_dir() / "actions" / (self.id + ".json")

    def _record(self, status: str) -> dict:
        rec = {
            "v": RECORD_VERSION,
            "id": self.id,
            "at": self.at,
            "status": status,
            "source": SOURCE,
            "tool": self.tool,
            "title": self.title,
            "turn": None,
            "call": self.call,
            "files": self.files,
            "live": self.live,
            "irreversible": self.irreversible,
            "undone": None,
            "undoOf": None,
        }
        if self.problem:
            rec["problem"] = self.problem
        return rec

    def _save(self, status: str = "pending") -> None:
        _write_atomic(self.record_path, self._record(status))

    def keep(self, path, link: bool = False) -> None:
        """Keep a copy of what is at path before it changes. With link, a symbolic link there is kept as the link
        itself (a broken one too), and recorded as a link after the action as well; without it, a link is followed."""
        path = Path(path)
        key = os.path.abspath(str(path))
        if key in self._kept:
            return
        before = _state(path, link)
        dst = None
        if before["exists"]:
            if "sha256" not in before:  # a FIFO, a socket or a device: there is nothing to copy, nor to put back
                raise OSError("couldn't keep a copy of %s (it's not a regular file); nothing was changed" % path)
            rel = "copies/%s/%d" % (self.id, len(self.files))
            dst = history_dir() / rel
            try:
                if before.get("link"):
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    os.symlink(os.readlink(path), dst)
                else:
                    clone(path, dst)
            except OSError as e:
                raise OSError("couldn't keep a copy of %s (%s); nothing was changed" % (path, e)) from e
            before["copy"] = rel
        entry = {"path": key, "before": before, "after": {"exists": False}}
        self.files.append(entry)
        self._kept[key] = entry
        if link:
            self._links.add(key)
        try:
            self._save()
        except OSError as e:  # no record says the copy is there: it isn't kept, and the write mustn't happen
            self.files.remove(entry)
            del self._kept[key]
            self._links.discard(key)
            if dst is not None:
                _discard(dst)
            raise OSError("couldn't keep a copy of %s (%s); nothing was changed" % (path, e)) from e

    def add_live(self, changes: list[dict]) -> None:
        self.live.extend(changes)
        self._save()

    def mark_irreversible(self, what: str) -> None:
        self.irreversible.append(what)
        self._save()

    def close(self) -> dict | None:
        if not (self.files or self.live or self.irreversible or self.problem):
            self.record_path.unlink(missing_ok=True)  # undo: temp
            shutil.rmtree(history_dir() / "copies" / self.id, ignore_errors=True)  # undo: temp
            return None
        for e in self.files:
            e["after"] = _state(Path(e["path"]), e["path"] in self._links)
        self._save("done")
        return {"id": self.id, "files": len(self.files), "live": len(self.live)}


def begin(tool: str, title: str, call: int) -> Action:
    a = Action(tool, title, call)
    a._token = _current.set(a)
    return a


def end(action: Action) -> dict | None:
    if action._token is not None:
        try:
            _current.reset(action._token)
        except ValueError:
            _current.set(None)
        action._token = None
    return action.close()


def keep_before_write(path, link: bool = False) -> None:
    a = _current.get()
    if a is not None:
        a.keep(Path(path), link)


def retitle(title: str) -> None:
    """Name the open action in the history by what this call does (the tool's own title says only what it can do)."""
    a = _current.get()
    if a is not None:
        a.title = title


def prune(now: int, max_age_days: int = 30) -> int:
    """Delete records, and their copies, from more than max_age_days before now (epoch ms), as the app prunes each
    set's history (src/main/undo/store.ts): only files named by a history id whose record says it is that id. Returns
    how many records went."""
    actions = history_dir() / "actions"
    try:
        names = os.listdir(actions)
    except OSError:
        return 0
    n = 0
    for name in names:
        rid = name[:-5] if name.endswith(".json") else ""
        if not _ID.fullmatch(rid):
            continue
        try:
            rec = json.loads((actions / name).read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(rec, dict) or rec.get("id") != rid:
            continue
        at = rec.get("at")
        if not isinstance(at, (int, float)) or isinstance(at, bool) or not math.isfinite(at):
            continue
        if now - at <= max_age_days * DAY_MS:
            continue
        shutil.rmtree(history_dir() / "copies" / rid, ignore_errors=True)  # undo: temp
        (actions / name).unlink(missing_ok=True)  # undo: temp
        n += 1
    return n


def recording() -> bool:
    """Whether a tool call's action is open, so what keep_before_write keeps goes into the history."""
    return _current.get() is not None
