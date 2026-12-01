"""Audial for Ableton Live — the MCP server (stdio)."""
from __future__ import annotations

import functools
import itertools
import json
import os
import time

from mcp.server import MCPServer

from audial_live import __version__
from audial_live.applog import AppLog, trim
from audial_live.client import DEFAULT_SESSION
from audial_live.live import Live
from audial_live.tools import register_all

INSTRUCTIONS = """\
Audial for Ableton Live controls the open Live Set through a control-surface script inside Live.

- Start with get_set: one call returns every track (index, name, kind, group, mixer, devices), returns, scenes and
  song settings. Tracks are addressed by index (0 = first) or exact name; also "master" and "return:A".
- Positions: bar numbers start at 1; beats are quarter notes from the song start (bar 1 = beat 0). Notes inside a
  clip are in beats from the clip start.
- Prefer the tools that do a whole job in one call: create_tracks (tracks with devices, presets, audio files and
  MIDI clips), make_group, set_tracks (many tracks), edit_clips, write_notes, set_device_params, import_audio,
  import_midi. run_batch runs any number of raw steps in a single round trip; live_api reaches anything else in
  Live's object model.
- Audio import is unwarped by default (raw audio at its own speed, the clip spans the whole file).
- export_audio plays the range in real time and records it inside Live, so it takes as long as the music.
- If a tool says Live isn't reachable, call live_status: it explains how to switch the Audial control surface on.
- Before acting on "this clip" or "the selected track", call live_context: it says what is selected in Live now.
"""

mcp = MCPServer("audial-live", instructions=INSTRUCTIONS, version=__version__)
_live: Live | None = None


def live() -> Live:
    global _live
    if _live is None:
        # Started by the Audial Assist app: name the connection so Live groups this agent's changes into turns.
        client = "audial-live/app" if os.environ.get("AUDIAL_APP_SOCKET") else "audial-live"
        _live = Live(os.environ.get("AUDIAL_LIVE_SESSION", str(DEFAULT_SESSION)), client=client)
    return _live


register_all(mcp, live)


def compact_schema(node):
    """Shrink pydantic's JSON schemas (every client loads them each session) without changing what they accept
    in practice: optional fields lose the `anyOf [..., null]` wrapper and `default: null`, and titles go."""
    if isinstance(node, list):
        return [compact_schema(x) for x in node]
    if not isinstance(node, dict):
        return node
    out = {}
    for k, v in node.items():
        if k == "title" and isinstance(v, str):
            continue
        if k == "properties" and isinstance(v, dict):
            out[k] = {name: compact_schema(prop) for name, prop in v.items()}
            continue
        out[k] = compact_schema(v)
    if out.get("default", 0) is None:
        del out["default"]
    any_of = out.get("anyOf")
    if isinstance(any_of, list):
        rest = [x for x in any_of if x != {"type": "null"}]
        if len(rest) < len(any_of):
            if len(rest) == 1 and isinstance(rest[0], dict):
                del out["anyOf"]
                out = {**rest[0], **out}
            else:
                out["anyOf"] = rest
    return out


applog = AppLog(os.environ.get("AUDIAL_APP_SOCKET"))  # the desktop app's action log (no-op when unset)
_calls = itertools.count(1)


def _kind(annotations) -> str:
    if annotations is not None and annotations.read_only_hint:
        return "read"
    return "destructive" if annotations is not None and annotations.destructive_hint else "write"


def _summary(result) -> str:
    try:
        text = json.dumps(result, ensure_ascii=False, separators=(",", ":"), default=str)
    except (TypeError, ValueError):
        text = str(result)
    return text if len(text) <= 300 else text[:299] + "…"


def _logged(tool):
    """Wrap a tool's function so the app hears when it starts and ends. Looks `applog` up per call (tests swap it)."""
    fn, base = tool.fn, {"type": "tool", "tool": tool.name, "title": tool.title or tool.name,
                         "kind": _kind(tool.annotations)}

    def start(kw):
        n = next(_calls)
        if applog.enabled:
            applog.emit({**base, "phase": "start", "call": n, "args": trim(kw), "ts": time.time()})
        return n, time.perf_counter()

    def end(n, t0, ok, result=None, error=None):
        if applog.enabled:
            ev = {**base, "phase": "end", "call": n, "ok": ok, "ms": round((time.perf_counter() - t0) * 1000, 3),
                  "ts": time.time()}
            ev.update({"summary": _summary(result)} if ok else {"error": str(error)[:300]})
            applog.emit(ev)

    if tool.is_async:
        @functools.wraps(fn)
        async def awrapper(*a, **kw):
            n, t0 = start(kw)
            try:
                result = await fn(*a, **kw)
            except BaseException as e:
                end(n, t0, False, error=e)
                raise
            end(n, t0, True, result)
            return result
        return awrapper

    @functools.wraps(fn)
    def wrapper(*a, **kw):
        n, t0 = start(kw)
        try:
            result = fn(*a, **kw)
        except BaseException as e:
            end(n, t0, False, error=e)
            raise
        end(n, t0, True, result)
        return result
    return wrapper


for _tool in mcp._tool_manager.list_tools():
    _tool.parameters = compact_schema(_tool.parameters)
    _tool.fn = _logged(_tool)


def run() -> None:
    mcp.run()
