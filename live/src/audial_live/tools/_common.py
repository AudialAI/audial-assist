"""Shared bits for the tool modules: annotations, error mapping, argument types."""
from __future__ import annotations

import functools
import inspect
from typing import Annotated, Any, Callable

from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from audial_live.client import LiveError

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False)
DESTRUCTIVE = ToolAnnotations(read_only_hint=False, destructive_hint=True, idempotent_hint=False, open_world_hint=False)

TrackRef = Annotated[
    int | str,
    Field(description="Track id '#12' (fixed while Live is open; prefer it), index (0 = first), exact name, "
                      "'master' or 'return:A'"),
]
ClipRef = Annotated[
    dict[str, Any],
    Field(description='A clip: {"track": t, "slot": i} (session), {"track": t, "bar": 5} or {"track": t, '
                      '"beat": 16} (the arrangement clip there), {"track": t, "arrangement": i} (the i-th one) or '
                      '{"track": t, "name": "..."}'),
]
Bar = Annotated[float | None, Field(description="Bar number, 1 = start of the song")]
Beat = Annotated[float | None, Field(description="Quarter-note beats from the start; overrides bar")]


def then(message: str, more: str) -> str:
    """`more` after `message`, as its own sentence: Live's own text doesn't always end with a full stop."""
    m = message.rstrip()
    return f"{m}{'' if not m or m.endswith(('.', '!', '?')) else '.'} {more}".lstrip()


def _message(e: Exception) -> str:
    if isinstance(e, LiveError):
        where = f" (in step {e.step})" if e.step is not None else ""
        return f"{e.message}{where} [{e.code}]"
    return str(e)


def guarded(fn: Callable) -> Callable:
    """Turn Live errors into tool errors with a readable message (sync or async tools)."""
    if inspect.iscoroutinefunction(fn):
        @functools.wraps(fn)
        async def awrapper(*a, **kw):
            try:
                return await fn(*a, **kw)
            except ToolError:
                raise
            except (LiveError, ValueError, OSError) as e:
                raise ToolError(_message(e))
        return awrapper

    @functools.wraps(fn)
    def wrapper(*a, **kw):
        try:
            return fn(*a, **kw)
        except ToolError:
            raise
        except (LiveError, ValueError, OSError) as e:
            raise ToolError(_message(e))
    return wrapper


def obj(ref: Any) -> dict:
    """A step reference to an object ref produced by an earlier batch step ("t0/ref") as a target."""
    return {"$obj": {"$ref": ref}}


def drop_none(d: dict) -> dict:
    return {k: v for k, v in d.items() if v is not None}
