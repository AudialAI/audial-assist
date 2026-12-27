"""The MCP tools, grouped by area. Each module has register(mcp, live) where live() returns the shared Live handle."""
from audial_live.tools import align, clips, creative, devices, extras, files, media, session, snapshots, tracks

MODULES = (session, tracks, clips, devices, media, creative, snapshots, extras, align, files)


def register_all(mcp, live) -> None:
    for m in MODULES:
        m.register(mcp, live)
