"""Build the Claude Desktop extension: dist/audial-live-<version>.mcpb.

    .venv/bin/python scripts/build_mcpb.py            # stage, lock, validate, pack
    .venv/bin/python scripts/build_mcpb.py --no-pack  # stage only (mcpb/stage)

The extension holds the package source (server/audial_live) and a pyproject.toml; the host (Claude Desktop) runs
it with `uv run`, which installs the dependencies for the user's own platform. Needs `uv` and `npx` on PATH.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MCPB = ROOT / "mcpb"
STAGE = MCPB / "stage"
TOOL = "@anthropic-ai/mcpb@2.1.2"


def version() -> str:
    return re.search(r'^version = "(.*)"', (ROOT / "pyproject.toml").read_text(), re.M).group(1)


def tools() -> list[dict]:
    sys.path.insert(0, str(ROOT / "src"))
    from audial_live import server

    out = []
    for t in asyncio.run(server.mcp.list_tools()):
        text = " ".join((t.description or t.title or t.name).split())
        first = re.split(r"(?<=[.!?])\s", text, maxsplit=1)[0]
        out.append({"name": t.name, "description": first[:200]})
    return sorted(out, key=lambda t: t["name"])


def stage() -> Path:
    if STAGE.exists():
        shutil.rmtree(STAGE)
    (STAGE / "server").mkdir(parents=True)
    ver = version()
    tpl = (MCPB / "manifest.template.json").read_text().replace("@VERSION@", ver)
    manifest = json.loads(tpl)
    manifest["tools"] = tools()
    (STAGE / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    pp = (MCPB / "pyproject.toml").read_text().replace('version = "0.0.0"  # the real version is in manifest.json; '
                                                       'scripts/build_mcpb.py fills both from pyproject.toml',
                                                       f'version = "{ver}"')
    (STAGE / "pyproject.toml").write_text(pp)
    shutil.copy2(MCPB / "icon.png", STAGE / "icon.png")
    shutil.copy2(MCPB / "server" / "main.py", STAGE / "server" / "main.py")
    shutil.copytree(ROOT / "src" / "audial_live", STAGE / "server" / "audial_live",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    for f in ("LICENSE", "NOTICE"):
        shutil.copy2(ROOT / f, STAGE / f)
    (STAGE / "README.md").write_text((MCPB / "README.md").read_text())
    subprocess.run(["uv", "lock"], cwd=STAGE, check=True)  # pin the dependencies the host will install
    return STAGE


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-pack", action="store_true")
    args = ap.parse_args()
    stage()
    if args.no_pack:
        return
    out = ROOT / "dist" / f"audial-live-{version()}.mcpb"
    out.parent.mkdir(exist_ok=True)
    subprocess.run(["npx", "-y", TOOL, "validate", str(STAGE / "manifest.json")], check=True)
    subprocess.run(["npx", "-y", TOOL, "pack", str(STAGE), str(out)], check=True)
    print(out)


if __name__ == "__main__":
    main()
