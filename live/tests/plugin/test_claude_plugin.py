"""The Claude plugin in claude-plugin/: it pins this package's own version, and it meets the directory's checks.

The limits come from Anthropic's plugin pre-submission checklist (claude.com/docs/plugins/pre-submission-checklist),
checked 2026-11-28. `claude plugin validate --strict ./claude-plugin` covers the manifest schema; this file covers
what that command doesn't: the version pin, the README, the files, the naming rules, and the listing pack.
"""
from __future__ import annotations

import asyncio
import json
import re
import subprocess
from pathlib import Path

import pytest

from audial_live import server

tomllib = pytest.importorskip("tomllib")  # Python 3.11+

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = ROOT / "claude-plugin"
LISTING = ROOT / "docs" / "LISTING-CLAUDE-PLUGIN.md"
VERSION = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["version"]
PIN = re.compile(r"audial-live==([^\s\"'`\]]+)")
IMAGES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
SYSTEM_FILES = {".DS_Store", "Thumbs.db", "desktop.ini", "__MACOSX"}
# Audial's wording rule: never call usage "anonymous".
BANNED = re.compile(r"anonymous", re.IGNORECASE)


def plugin_files() -> list[Path]:
    """What the directory reads: the committed files (falls back to the folder outside a git checkout)."""
    try:
        out = subprocess.run(["git", "ls-files", "-co", "--exclude-standard", "claude-plugin"], cwd=ROOT,
                             capture_output=True, text=True, check=True).stdout.split()
        files = [ROOT / f for f in out]
    except (OSError, subprocess.CalledProcessError):
        files = [p for p in PLUGIN.rglob("*") if p.is_file()]
    assert files, "no files in claude-plugin/"
    return files


def text_files() -> list[Path]:
    return [p for p in plugin_files() if p.suffix.lower() not in IMAGES]


@pytest.fixture(scope="module")
def manifest() -> dict:
    return json.loads((PLUGIN / ".claude-plugin" / "plugin.json").read_text())


@pytest.fixture(scope="module")
def mcp_config() -> dict:
    return json.loads((PLUGIN / ".mcp.json").read_text())


def test_the_plugin_runs_this_exact_release_from_pypi(manifest, mcp_config):
    assert manifest["name"] == "audial-live"
    assert manifest["version"] == VERSION
    [(name, entry)] = mcp_config["mcpServers"].items()
    assert name == "audial-live"
    # An exact pin: the directory blocks a range or @latest (and holds any registry package for a reviewer).
    assert entry == {"command": "uvx", "args": [f"audial-live=={VERSION}"]}


def test_every_pin_in_the_plugin_and_the_listing_pack_is_this_version():
    found = {}
    for p in text_files() + ([LISTING] if LISTING.exists() else []):
        for v in PIN.findall(p.read_text()):
            found.setdefault(v, []).append(p.relative_to(ROOT).as_posix())
    assert found, "no audial-live== pin found"
    assert set(found) == {VERSION}, f"pins other than {VERSION}: { {k: v for k, v in found.items() if k != VERSION} }"


def test_listing_fields_are_https_and_the_icon_is_a_png(manifest):
    for key in ("homepage", "documentationUrl", "supportUrl", "privacyPolicyUrl", "termsOfServiceUrl"):
        assert manifest[key].startswith("https://"), key
    assert manifest["license"] == "Apache-2.0"
    assert manifest["author"]["name"] == "Audial" and manifest["author"]["email"] == "contact@audialmusic.ai"
    icon = PLUGIN / manifest["icon"]
    assert icon.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
    assert re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?", manifest["name"])


def test_readme_is_long_enough_and_counts_the_tools_right():
    readme = (PLUGIN / "README.md").read_text()
    prose = re.sub(r"```.*?```", " ", readme, flags=re.S)
    assert len(prose.split()) >= 40  # the directory blocks a README under 40 words (code blocks don't count)
    tools = asyncio.run(server.mcp.list_tools())
    assert f"It has {len(tools)} tools" in " ".join(readme.split())


def test_license_and_notice_match_the_repository():
    assert (PLUGIN / "LICENSE").read_bytes() == (ROOT / "LICENSE").read_bytes()
    assert (PLUGIN / "NOTICE").read_bytes() == (ROOT / "NOTICE").read_bytes()


def test_skills_have_valid_front_matter():
    skills = sorted((PLUGIN / "skills").glob("*/SKILL.md"))
    assert [s.parent.name for s in skills] == ["ableton-live", "live-setup"]
    for s in skills:
        m = re.match(r"---\n(.*?)\n---\n", s.read_text(), re.S)
        assert m, f"{s}: no front matter"
        fields = dict(line.split(": ", 1) for line in m.group(1).splitlines())
        assert fields["name"] == s.parent.name
        assert 20 < len(fields["description"]) <= 1024
        assert ": " not in fields["description"], "a colon and space would break the YAML plain scalar"


def test_files_pass_the_directory_file_checks():
    files = plugin_files()
    assert len(files) <= 512
    for p in files:
        rel = p.relative_to(PLUGIN).as_posix()
        assert not p.is_symlink(), rel
        assert not (set(Path(rel).parts) & SYSTEM_FILES), rel
        assert not re.search(r'[:<>"|?*]|[. ]$', p.name), rel
        if p.suffix.lower() in IMAGES:
            continue
        assert p.stat().st_size < 256 * 1024, rel
        p.read_text(encoding="utf-8")  # text only: other binaries are held for a reviewer
    assert not (PLUGIN / "bin").exists(), "a top-level bin/ stops claude.ai and Cowork installing the plugin"
    names = [p.relative_to(PLUGIN).as_posix().lower() for p in files]
    assert len(names) == len(set(names)), "two names differ only by case"
    # No package-manager config may redirect where uvx downloads from.
    assert not any(Path(n).name in {"uv.toml", "pip.conf", ".npmrc", "pyproject.toml"} for n in names)


def test_nothing_calls_usage_anonymous():
    for p in text_files() + ([LISTING] if LISTING.exists() else []):
        hit = BANNED.search(p.read_text())
        assert not hit, f"{p.relative_to(ROOT)}: {hit.group(0)!r}"


def test_the_package_sdist_leaves_the_plugin_out():
    excludes = tomllib.loads((ROOT / "pyproject.toml").read_text())["tool"]["hatch"]["build"]["targets"]["sdist"]
    assert "claude-plugin" in excludes["exclude"]


def test_the_launch_day_marketplace_entry_points_at_this_release():
    if not LISTING.exists():
        pytest.skip("listing pack not present")
    blocks = [json.loads(b) for b in re.findall(r"```json\n(.*?)\n```", LISTING.read_text(), re.S)]
    [market] = [b for b in blocks if "plugins" in b and "owner" in b]
    [entry] = [p for p in market["plugins"] if p["name"] == "audial-live"]
    assert entry["source"] == {"source": "git-subdir", "url": "https://github.com/AudialAI/audial-assist.git",
                               "path": "live/claude-plugin", "ref": f"live-v{VERSION}"}
