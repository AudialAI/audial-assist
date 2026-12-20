"""The `tool` fixture: call an MCP tool end to end (MCP server → client → socket → Core → fake Live)."""
import asyncio
import json

import pytest

from audial_live import server as srv
from audial_live.live import Live


@pytest.fixture
def tool(stack, monkeypatch, tmp_path):
    monkeypatch.setattr(srv, "_live", Live(stack.session))
    monkeypatch.setenv("AUDIAL_LIVE_STORE", str(tmp_path / "store.json"))
    from audial_live.tools import snapshots
    monkeypatch.setattr(snapshots, "STORE", tmp_path / "store.json")

    def call(_tool, **args):
        res = asyncio.run(srv.mcp.call_tool(_tool, args))
        if res.is_error:
            raise AssertionError(res.content[0].text)
        if res.structured_content is not None:
            sc = res.structured_content
            return sc.get("result", sc) if isinstance(sc, dict) and set(sc) == {"result"} else sc
        return json.loads(res.content[0].text)

    def fails(_tool, **args):
        from mcp.server.mcpserver.exceptions import ToolError
        try:
            res = asyncio.run(srv.mcp.call_tool(_tool, args))
        except ToolError as e:
            return str(e)
        assert res.is_error, "expected the tool to fail"
        return res.content[0].text

    call.fails = fails
    yield call
    srv._live.close()
