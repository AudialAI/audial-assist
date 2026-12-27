"""The files tool: save (copy), move, rename or remove a file or folder anywhere. The agents' own tools change files only
in the set's work folder; this one works anywhere else, and keeps everything it replaces or removes in the history
first (undo_store), so Assist can put it back. It won't touch the disk's top, the home folder, Assist's own folders and
code, the assistants' own settings, what runs at login or in a new shell, Live's control surfaces, or the open Live set,
judged by where each path really is."""
from __future__ import annotations

import errno
import hashlib
import json
import os
import secrets
import shutil
import sys
import unicodedata
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field

import audial_live
from audial_live import install, undo_store
from audial_live.client import LiveError
from audial_live.tools._common import DESTRUCTIVE, guarded

OPEN_SET = "That's the open Live set: Assist won't remove or replace it."
HOLDS_SET = "That folder holds the open Live set: Assist won't remove or replace it."
NO_SET = "Live isn't reachable, so Assist can't tell which set is open: it won't remove or replace a Live set now."
DISK = "That's the whole disk: the files tool won't touch it."
HOME = "That's your home folder: the files tool won't touch it."
HOLDS_HOME = "That folder holds your home folder: the files tool won't touch it."
NO_LIST = "Assist couldn't read which folders are its own, so the files tool changed nothing."
_WONT = ": the files tool won't touch it."
# (what a protected path is, what a folder holding one holds)
OWN = ("That's Assist's own folder" + _WONT, "That folder holds Assist's own files" + _WONT)
CODE = ("That's where Assist's tools and their Python are" + _WONT, "That folder holds Assist's tools and their Python" + _WONT)
SETUP = ("That's the assistants' own settings" + _WONT, "That folder holds the assistants' own settings" + _WONT)
LOGIN = ("That's what runs when you log in" + _WONT, "That folder holds what runs when you log in" + _WONT)
LIVE_SCRIPTS = ("That's where Live's control surfaces are" + _WONT, "That folder holds Live's control surfaces" + _WONT)
SHELL = ("That's what your shell runs when it starts" + _WONT,
         "That folder holds what your shell runs when it starts" + _WONT)
ZSH_FILES = (".zshrc", ".zprofile", ".zshenv", ".zlogin")
SHELL_FILES = ZSH_FILES + (".bash_profile", ".bashrc", ".profile")


def _norm(p) -> str:
    """A path for comparing. macOS volumes find a name in any letter case and either Unicode form (an NFC "Café" opens
    the NFD one), so there it is case folded and decomposed; normcase does Windows."""
    s = os.path.normcase(str(p))
    if sys.platform == "darwin":
        s = unicodedata.normalize("NFD", unicodedata.normalize("NFD", s).casefold())
    return s


def _inside(p: str, root: str) -> bool:
    return p == root or p.startswith(root.rstrip(os.sep) + os.sep)


def _entry(p: Path) -> str:
    """Where the entry p names really is: its folder with every link and .. resolved, as the system resolves it, and
    its own name kept (a link is the link itself)."""
    if p.name in ("", ".", ".."):
        return os.path.realpath(p)
    return os.path.join(os.path.realpath(p.parent), p.name)


def _where(p: Path) -> set[str]:
    """The entry's real place, and for a link where it points too."""
    return {_norm(_entry(p)), _norm(os.path.realpath(p))}


def _defaults() -> list[tuple[str, tuple[str, str]]]:
    """What the files tool never touches, launched by the app or not, with what each is. A write in one could take an
    undo away, loosen the fence, or run code outside it."""
    home, env = Path.home(), os.environ
    config = [x for x in (env.get("XDG_CONFIG_HOME"), str(home / ".config")) if x]
    roaming = env.get("APPDATA") or str(home / "AppData" / "Roaming")
    uv = [env.get("UV_CACHE_DIR"), env.get("UV_PYTHON_INSTALL_DIR"), env.get("UV_TOOL_DIR")]
    for var, default in (("XDG_CACHE_HOME", home / ".cache"), ("XDG_DATA_HOME", home / ".local" / "share"),
                         ("XDG_CONFIG_HOME", home / ".config")):
        uv += [env.get(var) and os.path.join(env[var], "uv"), str(default / "uv")]
    if sys.platform == "win32":
        uv += [os.path.join(env.get("LOCALAPPDATA") or str(home / "AppData" / "Local"), "uv"), os.path.join(roaming, "uv")]
    login = {"darwin": [str(home / "Library" / "LaunchAgents")],
             "win32": [os.path.join(roaming, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")]
             }.get(sys.platform, [os.path.join(c, "autostart") for c in config])
    # Claude Desktop's settings and extensions: it starts the tool servers they name
    desktop = {"darwin": [str(home / "Library" / "Application Support" / "Claude")],
               "win32": [os.path.join(roaming, "Claude")]}.get(sys.platform, [])
    zdot = env.get("ZDOTDIR")
    groups = (
        # the Audial sign-in and Live's session token; the history
        (OWN, [str(home / ".audial"), str(undo_store.history_dir())]),
        # this server's code, the Python it runs on, and uv's cache, data and config, which hold both
        (CODE, [sys.prefix, sys.base_prefix, os.path.dirname(audial_live.__file__), *uv]),
        # Claude Code's, Codex's, OpenCode's and Claude Desktop's own settings
        (SETUP, [str(home / ".claude"), str(home / ".claude.json"), str(home / ".codex"), str(home / ".opencode"),
                 *(os.path.join(c, "opencode") for c in config), *desktop,
                 env.get("CLAUDE_CONFIG_DIR"), env.get("CODEX_HOME"), env.get("OPENCODE_CONFIG_DIR")]),
        (LOGIN, login),
        # every control surface in Live's User Library loads with Live (the Audial one included)
        (LIVE_SCRIPTS, sorted(set(str(ul / "Remote Scripts") for ul in _user_libraries()))),
        # what a shell runs in every terminal it opens
        (SHELL, [str(home / n) for n in SHELL_FILES] + ([os.path.join(zdot, n) for n in ZSH_FILES] if zdot else [])),
    )
    return [(r, what) for what, roots in groups for r in roots if r]


def _user_libraries() -> list[Path]:
    """Live's User Library, where Live's own Library.cfg says (as the installer finds it), and the default one."""
    out = [install.default_user_library()]
    try:
        out.insert(0, install.find_user_library())
    except OSError:
        pass
    return out


def _protected() -> list[tuple[str, tuple[str, str]]]:
    """_defaults, then what the app lists in AUDIAL_PROTECT (its data, logs, resources and install folder, ~/.audial,
    uv's folders, the assistants' settings), as compared paths."""
    roots = _defaults()
    listed = os.environ.get("AUDIAL_PROTECT")
    if listed:
        try:
            more = json.loads(listed)
        except ValueError:
            more = None
        if not isinstance(more, list) or not all(isinstance(x, str) and os.path.isabs(x) for x in more):
            raise ValueError(NO_LIST)  # fail closed: without the list, nothing is safe to change
        roots += [(r, OWN) for r in more]
    return [(_norm(os.path.realpath(r)), what) for r, what in roots]


def _open_set(live) -> tuple[bool, str | None]:
    """(whether Live said, the open set's .als as a compared path, or None for a set never saved)."""
    try:
        fp = live().song(fresh=True).get("file_path")
    except (LiveError, OSError):
        return False, None
    return True, _norm(os.path.realpath(fp)) if fp else None


def _holds_a_set(p: Path) -> bool:
    """p is a Live set (.als), or a folder with one in it."""
    real = os.path.realpath(p)
    if p.suffix.lower() == ".als" or (not os.path.isdir(real) and real.lower().endswith(".als")):
        return True
    return os.path.isdir(real) and any(n.lower().endswith(".als") for _, _, ns in os.walk(real) for n in ns)


def _refuse(p: Path, roots: list[tuple[str, tuple[str, str]]], open_set: tuple[bool, str | None] | None) -> None:
    """Raise when the files tool won't touch p. open_set: given when p would be removed or replaced (not only read)."""
    home = _norm(os.path.realpath(Path.home()))
    where = _where(p)
    for w in where:
        if os.path.dirname(w) == w:
            raise ValueError(DISK)
        if _inside(home, w):
            raise ValueError(HOME if w == home else HOLDS_HOME)
    for holds in (0, 1):  # what p is inside before what p holds
        for w in where:
            for r, what in roots:
                if _inside(r, w) if holds else _inside(w, r):
                    raise ValueError(what[holds])
    if open_set is None:
        return
    known, als = open_set
    if not known:
        if os.path.lexists(p) and _holds_a_set(p):
            raise ValueError(NO_SET)
        return
    for w in _where(p) if als else ():
        if _inside(als, w):
            raise ValueError(OPEN_SET if w == als else HOLDS_SET)


def _absolute(path: str) -> Path:
    p = Path(path).expanduser()
    if not p.is_absolute():
        raise ValueError("Use an absolute path (%s); nothing was changed." % path)
    return p


def _same_entry(a: Path, b: Path) -> bool:
    """a and b name one file: the same path, or other letter case on a volume that doesn't tell them apart."""
    try:
        sa, sb = os.lstat(a), os.lstat(b)
    except OSError:
        return False
    return (sa.st_dev, sa.st_ino) == (sb.st_dev, sb.st_ino) and _norm(_entry(a)) == _norm(_entry(b))


def _target(action: str, src: Path, dest: str) -> Path:
    """Where source goes. rename takes a bare name too; save and move put it inside a folder that exists, or that dest
    names with a trailing slash."""
    if action == "rename" and "/" not in dest and os.sep not in dest:
        if dest in (".", ".."):
            raise ValueError("%s isn't a name; nothing was changed." % dest)
        return src.parent / dest
    d = _absolute(dest)
    if action != "rename" and (dest.endswith(("/", os.sep)) or (d.is_dir() and not _same_entry(src, d))):
        return d / src.name
    return d


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _same(a: Path, b: Path) -> bool:
    """b holds exactly what a does: the same files, bytes and links (a link compared by its target text)."""
    if a.is_symlink() or b.is_symlink():
        return a.is_symlink() and b.is_symlink() and os.readlink(a) == os.readlink(b)
    if a.is_dir():
        names = sorted(n for n in os.listdir(a) if n != ".DS_Store")  # Finder may add one to the copy
        return b.is_dir() and names == sorted(n for n in os.listdir(b) if n != ".DS_Store") and all(
            _same(a / n, b / n) for n in names)
    return b.is_file() and a.stat().st_size == b.stat().st_size and _sha256(a) == _sha256(b)


def _discard(p: Path) -> None:
    """Take away a copy this call made itself (never anything that was there before)."""
    if p.is_dir() and not p.is_symlink():
        shutil.rmtree(p, ignore_errors=True)  # undo: temp
    elif os.path.lexists(p):
        p.unlink()  # undo: temp


def _delete(p: Path) -> None:
    """Take p away once its bytes are in the history: a folder whole, a link as the link."""
    undo_store.keep_before_write(p, link=True)
    if p.is_dir() and not p.is_symlink():
        shutil.rmtree(p)
    else:
        p.unlink()


def _put(tmp: Path, target: Path) -> None:
    """Put the checked copy tmp at target, once what is there is kept."""
    undo_store.keep_before_write(target, link=True)
    if os.path.lexists(target) and (tmp.is_dir() or (target.is_dir() and not target.is_symlink())):
        _delete(target)
    os.replace(tmp, target)


def _save(src: Path, target: Path) -> None:
    """Copy src (what it points at, for a link) to target: next to it first, checked, then into place."""
    real = Path(os.path.realpath(src))
    tmp = target.with_name(".%s.audial-%s" % (target.name, secrets.token_hex(3)))
    try:
        undo_store.clone(real, tmp)
        if not _same(real, tmp):
            raise OSError("The copy of %s didn't match it, so nothing was saved." % src.name)
        _put(tmp, target)
    finally:
        _discard(tmp)


def _move(src: Path, target: Path) -> None:
    undo_store.keep_before_write(src, link=True)
    undo_store.keep_before_write(target, link=True)
    try:
        os.rename(src, target)
        return
    except OSError as e:
        if e.errno != errno.EXDEV:
            raise
    # Another disk: copy, check the copy, then take the original away (its copy is in the history already). target
    # had nothing there (move and rename never replace), so a failed copy is all that is discarded.
    try:
        if src.is_symlink():
            os.symlink(os.readlink(src), target)
        else:
            undo_store.clone(src, target)
        ok = _same(src, target)
    except OSError as e:
        _discard(target)
        raise OSError("Couldn't copy %s to %s (%s), so nothing was moved." % (src.name, target.parent, e)) from e
    if not ok:
        _discard(target)
        raise OSError("The copy of %s on the other disk didn't match it, so nothing was moved." % src.name)
    _delete(src)


def register(mcp, live):
    @mcp.tool(title="Files", annotations=DESTRUCTIVE)  # remove, and save over a file: asked like a delete
    @guarded
    def files(
        action: Literal["save", "move", "rename", "remove"],
        source: Annotated[str, Field(description="Absolute path")],
        dest: Annotated[str | None, Field(description="save / move: the new path, or a folder to put it in (one "
                                                      "that exists, or ending in /); rename: the new path or name")] = None,
    ) -> dict:
        """Save (copy), move, rename or remove a file or folder anywhere. Whatever it replaces or removes is kept
        first, so it can be undone. move and rename never replace a file."""
        if not undo_store.recording():  # never change anything that wouldn't be in the history
            raise ValueError("Assist isn't keeping a history of this call, so the files tool changed nothing.")
        roots = _protected()
        src = _absolute(source)
        if not os.path.lexists(src) or (action == "save" and not src.exists()):
            raise ValueError("There's nothing at %s." % src)
        open_set = _open_set(live)
        if action == "remove":
            if dest:
                raise ValueError("remove takes no dest; nothing was changed.")
            _refuse(src, roots, open_set)
            undo_store.retitle("Remove %s" % src.name)
            _delete(src)
            return {"done": action, "path": str(src), "replaced": False}
        if not dest:
            raise ValueError("%s needs a dest; nothing was changed." % action)
        target = _target(action, src, dest)
        _refuse(src, roots, None if action == "save" else open_set)
        _refuse(target, roots, open_set)
        same = _same_entry(src, target)
        if same and action == "save":
            raise ValueError("The source and dest are the same; nothing was changed.")
        if same and _entry(src) == _entry(target):  # already there, letter case and all
            return {"done": action, "path": str(target), "replaced": False}
        if not same and any(_inside(t, s) for t in _where(target) for s in _where(src)):
            raise ValueError("A folder can't go inside itself; nothing was changed.")
        replaced = os.path.lexists(target) and not same
        if replaced and action != "save":
            raise ValueError("There's already something at %s, so nothing was changed: %s never replaces a file. "
                             "Pick another name, or remove that one first." % (target, action))
        to = target.name if action == "rename" else target.parent.name or str(target.parent)
        undo_store.retitle("%s %s to %s" % (action.capitalize(), src.name, to))
        target.parent.mkdir(parents=True, exist_ok=True)
        (_save if action == "save" else _move)(src, target)
        return {"done": action, "path": str(target), "replaced": replaced}
