"""Find Live's User Library and install the Audial Remote Script into it."""
from __future__ import annotations

import os
import re
import shutil
import sys
from pathlib import Path

from audial_live import __version__

SCRIPT_NAME = "Audial"
VERSION_FILE = "VERSION"
SOURCE = Path(__file__).parent / "remote_script" / SCRIPT_NAME


def prefs_roots() -> list[Path]:
    if sys.platform == "darwin":
        return [Path.home() / "Library" / "Preferences" / "Ableton"]
    if os.name == "nt":
        appdata = os.environ.get("APPDATA")
        return [Path(appdata) / "Ableton"] if appdata else []
    return []


def _version_key(name: str) -> tuple:
    m = re.match(r"Live (\d+(?:\.\d+)*)", name)
    if not m:
        return ()
    return tuple(int(x) for x in m.group(1).split("."))


def newest_prefs_dir(roots: list[Path] | None = None) -> Path | None:
    """The newest `Live x.y.z` preferences folder for Live 12 or later (numeric compare: 12.4.16 > 12.4.7)."""
    best, best_key = None, ()
    for root in roots if roots is not None else prefs_roots():
        if not root.is_dir():
            continue
        for d in root.iterdir():
            key = _version_key(d.name)
            if key and key[0] >= 12 and key > best_key and d.is_dir():
                best, best_key = d, key
    return best


def _cfg_path(prefs_dir: Path) -> Path:
    win = prefs_dir / "Preferences" / "Library.cfg"
    return win if win.exists() else prefs_dir / "Library.cfg"


def default_user_library() -> Path:
    if os.name == "nt":
        return Path(os.environ.get("USERPROFILE", str(Path.home()))) / "Documents" / "Ableton" / "User Library"
    return Path.home() / "Music" / "Ableton" / "User Library"


def user_library_from_cfg(text: str) -> Path | None:
    """<UserLibrary> … <ProjectLocation Value="/x/y" /> <ProjectName Value="User Library" /> → /x/y/User Library."""
    block = re.search(r"<UserLibrary>(.*?)</UserLibrary>", text, re.S)
    if not block:
        return None
    loc = re.search(r'<ProjectLocation\s+Value="([^"]*)"', block.group(1))
    name = re.search(r'<ProjectName\s+Value="([^"]*)"', block.group(1))
    if not loc or not loc.group(1):
        return None
    return Path(loc.group(1)) / (name.group(1) if name and name.group(1) else "User Library")


def find_user_library(prefs_dir: Path | None = None) -> Path:
    prefs_dir = prefs_dir or newest_prefs_dir()
    if prefs_dir is not None:
        cfg = _cfg_path(prefs_dir)
        try:
            found = user_library_from_cfg(cfg.read_text(errors="replace"))
        except OSError:
            found = None
        if found is not None:
            return found
    return default_user_library()


def installed_version(user_library: Path) -> str | None:
    try:
        return (user_library / "Remote Scripts" / SCRIPT_NAME / VERSION_FILE).read_text().strip()
    except OSError:
        return None


def install(user_library: Path | None = None, force: bool = False) -> Path:
    """Copy the Remote Script to <User Library>/Remote Scripts/Audial. Refuses to overwrite a folder we didn't make."""
    ul = user_library or find_user_library()
    dest = ul / "Remote Scripts" / SCRIPT_NAME
    if dest.exists() and not (dest / VERSION_FILE).exists() and not force:
        raise FileExistsError(f"{dest} exists and wasn't installed by audial-live; pass --force to replace it")
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(SCRIPT_NAME + ".installing")
    if tmp.exists():
        shutil.rmtree(tmp)
    shutil.copytree(SOURCE, tmp, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    (tmp / VERSION_FILE).write_text(__version__ + "\n")
    if dest.exists():
        shutil.rmtree(dest)
    tmp.rename(dest)
    return dest
