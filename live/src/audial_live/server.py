"""Audial for Ableton Live — the MCP server (stdio)."""
from __future__ import annotations

import functools
import itertools
import json
import os
import threading
import time

import anyio
import anyio.from_thread
from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

from audial_live import __version__, undo_store
from audial_live.applog import AppLog, trim
from audial_live.client import DEFAULT_SESSION, LiveError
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


def compact_description(text):
    """A tool's docstring as one line per paragraph: the line breaks and indentation the source wraps it with carry
    nothing, and every client loads every description each session."""
    if not text:
        return text
    paragraphs = [" ".join(line.strip() for line in p.splitlines() if line.strip()) for p in text.strip().split("\n\n")]
    return "\n".join(p for p in paragraphs if p)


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


# Started by the app, each write tool's changes in Live go into its history record too (Live's undo.begin/undo.end),
# so the app's Undo can send them back. Live records one action at a time, and agents call tools in parallel, so this
# server's write tools take turns.
UNTRACKED_LIVE = "some changes in Live"  # History: "Undo can't take back: some changes in Live"
LIVE_NOT_RECORDED = "Assist couldn't record what this changed in Live, so Undo can't take that back."
OLD_SURFACE = "Restart Live so Audial's control surface is up to date, then try again."
_one_at_a_time = threading.Lock()


def _records_live(kind: str) -> bool:
    return kind != "read" and bool(os.environ.get("AUDIAL_APP_SOCKET"))


def _begin_live(action) -> bool:
    """Live starts recording `action`. False when Live isn't reachable: the tool runs, and says so itself if it needs
    Live. Raises ToolError, so the tool doesn't run, when Live can't record it."""
    try:
        live().call("undo.begin", action=action.id)
    except LiveError as e:
        if e.code == "NOT_RUNNING":
            return False
        if e.code == "UNKNOWN_OP":  # a control surface from before undo
            raise ToolError("Assist couldn't start recording this change, so it didn't make it. " + OLD_SURFACE) from e
        raise ToolError("Assist couldn't start recording this change, so it didn't make it (%s)."
                        % e.message.rstrip(". ")) from e
    return True


def _end_live(action) -> None:
    """What the call changed in Live goes into its record. Never raises: the tool's own result or error stands, and
    when Live can't say what changed, the record says Undo can't take that back."""
    try:
        out = live().call("undo.end", action=action.id)
        changes = list(out.get("changes") or [])
    except Exception:  # noqa: BLE001
        action.problem = LIVE_NOT_RECORDED
        return
    if out.get("untracked"):
        action.irreversible.append(UNTRACKED_LIVE)
    if changes or out.get("untracked"):
        try:
            action.add_live(changes)
        except OSError:
            pass  # kept in the action: closing it writes the record again


async def _take_turn() -> None:
    """The lock, from the event loop: polled, so a cancelled call never holds it."""
    while not _one_at_a_time.acquire(blocking=False):
        await anyio.sleep(0.02)


def _wait_turn() -> None:
    """The lock, from a worker thread (a sync tool): a call cancelled while it waits gives up instead of running."""
    while not _one_at_a_time.acquire(timeout=0.05):
        try:
            anyio.from_thread.check_cancelled()
        except RuntimeError:  # not in one of anyio's worker threads (called directly): nothing can cancel it
            pass


def _logged(tool):
    """Wrap a tool's function so the app hears when it starts and ends. Looks `applog` up per call (tests swap it)."""
    fn, base = tool.fn, {"type": "tool", "tool": tool.name, "title": tool.title or tool.name,
                         "kind": _kind(tool.annotations)}

    def start(kw):
        n = next(_calls)
        if applog.enabled:
            applog.emit({**base, "phase": "start", "call": n, "args": trim(kw), "ts": time.time()})
        return n, time.perf_counter()

    def opened(n):
        # every tool that can change something keeps a copy of what it changes; reads skip the history
        return None if base["kind"] == "read" else undo_store.begin(tool.name, base["title"], n)

    def end(n, t0, action, ok, result=None, error=None):
        kept, undo_error = None, None
        if action is not None:  # on every path: a failed call stays undoable
            try:
                kept = undo_store.end(action)
            except Exception as e:  # noqa: BLE001  the tool's own result or error must still get through
                undo_error = str(e)[:300]  # the pending record stays on disk, so Undo still works
        if applog.enabled:
            ev = {**base, "phase": "end", "call": n, "ok": ok, "ms": round((time.perf_counter() - t0) * 1000, 3),
                  "ts": time.time()}
            ev.update({"summary": _summary(result)} if ok else {"error": str(error)[:300]})
            if kept is not None:
                ev["undo"] = kept
            if undo_error is not None:
                ev["undo_error"] = undo_error
            applog.emit(ev)

    if tool.is_async:
        @functools.wraps(fn)
        async def awrapper(*a, **kw):
            n, t0 = start(kw)
            rec = _records_live(base["kind"])
            action, began, held, ok, result, error = None, [], False, False, None, None
            try:
                if rec:
                    await _take_turn()
                    held = True
                action = opened(n)  # here, in the call's own context; Live's calls go off the event loop
                if rec:
                    await anyio.to_thread.run_sync(lambda: began.append(_begin_live(action)))
                result = await fn(*a, **kw)
                ok = True
                return result
            except BaseException as e:
                error = e
                raise
            finally:
                try:
                    try:
                        if any(began):
                            with anyio.CancelScope(shield=True):  # a cancelled call still ends its recording
                                await anyio.to_thread.run_sync(_end_live, action)
                    finally:
                        end(n, t0, action, ok, result, error)
                finally:
                    if held:
                        _one_at_a_time.release()
        return awrapper

    @functools.wraps(fn)
    def wrapper(*a, **kw):
        n, t0 = start(kw)
        rec = _records_live(base["kind"])
        action, began, held, ok, result, error = None, False, False, False, None, None
        try:
            if rec:
                _wait_turn()
                held = True
            action = opened(n)
            began = rec and _begin_live(action)
            result = fn(*a, **kw)
            ok = True
            return result
        except BaseException as e:
            error = e
            raise
        finally:
            try:
                try:
                    if began:
                        _end_live(action)
                finally:
                    end(n, t0, action, ok, result, error)
            finally:
                if held:
                    _one_at_a_time.release()
    return wrapper


for _tool in mcp._tool_manager.list_tools():
    _tool.parameters = compact_schema(_tool.parameters)
    _tool.description = compact_description(_tool.description)
    _tool.fn = _logged(_tool)


def run() -> None:
    mcp.run()
