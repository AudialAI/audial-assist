"""Through the tools, while the app's tool server records an action: what can't be undone is refused with a plain
reason, and tracks kept instead of deleted are listed apart from the rest."""
import ast
import asyncio
from pathlib import Path

import pytest

from audial_live import server as srv
from audial_live.client import LiveError
from audial_live.remote_script.Audial import ops_dev, ops_keep

TOOLS = Path(srv.__file__).parent / "tools"


@pytest.fixture
def record(tool):
    """The tools as the app's tool server runs them; record() opens an action (as the app does around each tool
    call), after the set it records is made."""
    live = srv._live
    live.client.close()
    live.client.client_name = "audial-live/app"
    opened = []

    def begin(action="a-1"):
        live.call("undo.begin", action=action)
        opened.append(action)
        return live

    yield begin
    for action in opened:
        try:
            live.call("undo.end", action=action)
        except LiveError:
            pass  # ended by the test


def test_kept_tracks_are_listed_apart_in_get_set(tool, stack, record):
    for name in ("Kick", "Bass", "Lead"):
        stack.song.create_midi_track(-1).name = name
    record()
    out = tool("delete_tracks", tracks=["Bass"])
    assert out == {"deleted": 0, "kept": ["Bass"],
                   "note": "Kept muted so it can be undone: the user can remove it for good from Assist."}
    s = tool("get_set")
    assert [t["name"] for t in s["tracks"]] == ["Kick", "Lead"]
    assert [t["i"] for t in s["tracks"]] == [0, 2]  # indexes still count it: they are Live's
    (kept,) = s["kept"]
    assert (kept["name"], kept["i"], kept["kept"], kept["mute"]) == ("Bass", 1, True, True)


def test_dev_exec_is_off_while_recording(tool, stack, record, monkeypatch, tmp_path):
    flag = tmp_path / "dev-exec"
    flag.write_text("")
    monkeypatch.setattr(ops_dev, "DEV_EXEC_FLAG", str(flag))  # even switched on
    live = record()
    msg = tool.fails("run_batch", steps=[{"op": "dev.exec", "args": {"code": "song.tempo = 99"}}])
    assert "dev.exec can't be undone, so it's off while Assist records changes." in msg
    assert stack.song.tempo == 120.0
    live.call("undo.end", action="a-1")
    msg = tool.fails("run_batch", steps=[{"op": "dev.exec", "args": {"code": "song.tempo = 99"}}])
    assert "dev.exec can't be undone" in msg  # nor for the app's tool server at any time
    assert stack.song.tempo == 120.0


def test_unlisted_live_api_method_is_refused(tool, stack, record):
    stack.song.create_midi_track(-1).name = "Kick"
    record()
    msg = tool.fails("live_api", action="call", target="song", method="delete_track", args=[0])
    assert "Assist can't undo delete_track, so it won't call it while it records changes." in msg
    assert [t.name for t in stack.song.tracks] == ["Kick"]
    # what the tools themselves call, and playing, still go through
    res = asyncio.run(srv.mcp.call_tool("live_api", {"action": "call", "target": "song", "method": "start_playing"}))
    assert not res.is_error and stack.song.is_playing


def test_irreversible_device_actions_are_refused_through_the_tool(tool, stack, record):
    from fake_live import LooperDevice
    stack.song.create_midi_track(-1).name = "Loop"
    looper = LooperDevice()
    stack.song.tracks[0].devices.append(looper)
    record()
    msg = tool.fails("device_action", device={"track": "Loop", "index": 0}, action="looper_clear")
    assert "Clearing the Looper can't be undone, so Assist won't do it. The user can do it in Live." in msg
    assert looper.calls == []


def test_imported_audio_is_checked_against_what_it_lands_on(tool, stack, record, tmp_path):
    from fake_live import write_wav
    stack.song.create_audio_track(-1).name = "Vox"
    vox = stack.song.tracks[0]
    vox.create_audio_clip(write_wav(str(tmp_path / "a.wav"), seconds=2.0), 8.0).create_automation_envelope(
        vox.mixer_device.volume)  # beats 8 to 12
    long, short = (write_wav(str(tmp_path / n), seconds=x) for n, x in (("long.wav", 5.0), ("short.wav", 1.0)))
    record()
    msg = tool.fails("import_audio", files=[long], track="Vox", bar=1)  # 10 beats: over it
    assert "That clip has automation or warping Assist can't put back exactly" in msg
    # 2 beats, but Live's insert covers the whole bar: from beat 6 that reaches the clip, from beat 4 it doesn't
    assert "Assist can't put back exactly" in tool.fails("import_audio", files=[short], track="Vox", beat=6)
    tool("import_audio", files=[short], track="Vox", bar=2)
    assert sorted(c.start_time for c in vox.arrangement_clips) == [4.0, 8.0]


def test_a_kept_group_isnt_copied_for_a_new_group(tool, stack, record):
    stack.song.create_midi_track(-1).name = "Kick"
    stack.song.create_group_for_test(1, "Drums", ["midi"])
    record()
    tool("delete_tracks", tracks=["Drums"])
    msg = tool.fails("make_group", name="Keys")
    assert "this set has no group track to copy" in msg


def _method_names():
    """Every Live method name tools/*.py passes to lom.call (a step's "method", lom.call's method=, clip_action's
    call(...)), from a literal or from the table it is looked up in, with where each comes from. A method chosen at
    run time from anything else fails the scan until it is listed in DYNAMIC."""
    found = {}
    for path in sorted(TOOLS.glob("*.py")):
        tree = ast.parse(path.read_text())
        tables = dict((n.targets[0].id, n.value) for n in ast.walk(tree) if isinstance(n, ast.Assign)
                      and isinstance(n.targets[0], ast.Name))
        sources = {}  # a variable a method name comes from -> the names it can be
        for n in ast.walk(tree):
            if not isinstance(n, ast.Assign):
                continue
            t, v = n.targets[0], n.value
            if isinstance(t, ast.Name) and isinstance(v, ast.Dict):  # simple = {"fire": "fire", ...}
                sources[t.id] = _strings(v.values)
            elif isinstance(t, ast.Name) and isinstance(v, ast.Call) and isinstance(v.func, ast.Attribute) and isinstance(
                    v.func.value, ast.Dict):  # m = {...}.get(action)
                sources[t.id] = _strings(v.func.value.values)
            elif isinstance(t, ast.Tuple) and isinstance(v, ast.Subscript) and isinstance(v.value, ast.Name):
                table = tables.get(v.value.id)  # target, method, args = ACTIONS[action]
                for i, e in enumerate(t.elts):
                    if isinstance(e, ast.Name) and isinstance(table, ast.Dict):
                        sources.setdefault(e.id, []).extend(
                            _strings([x.elts[i] for x in table.values if isinstance(x, ast.Tuple)]))

        def take(v, where, sources=sources, fname=path.name):
            if isinstance(v, ast.Constant) and isinstance(v.value, str):
                found.setdefault(v.value, where)
            elif isinstance(v, ast.IfExp):
                take(v.body, where)
                take(v.orelse, where)
            elif isinstance(v, ast.Subscript) and isinstance(v.value, ast.Name) and v.value.id in sources:
                for x in sources[v.value.id]:
                    found.setdefault(x, where)
            elif isinstance(v, ast.Name) and (v.id in sources or (fname, v.id) in DYNAMIC):
                for x in sources.get(v.id, DYNAMIC.get((fname, v.id), ())):
                    found.setdefault(x, where)
            else:
                raise AssertionError("%s:%d: a method chosen at run time: classify it here" % (fname, v.lineno))

        for n in ast.walk(tree):
            if isinstance(n, ast.Dict):
                keys = [k.value for k in n.keys if isinstance(k, ast.Constant)]
                if "method" in keys and "target" in keys:  # a lom.call step's args
                    take(n.values[keys.index("method")], "%s:%d" % (path.name, n.lineno))
            elif isinstance(n, ast.Call) and n.args and isinstance(n.args[0], ast.Constant) and n.args[0].value == (
                    "lom.call"):
                for kw in n.keywords:
                    if kw.arg == "method":
                        take(kw.value, "%s:%d" % (path.name, n.lineno))
            elif isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "call" and n.args:
                take(n.args[0], "%s:%d" % (path.name, n.lineno))  # clip_action's call(method)
    return found


def _strings(nodes):
    return [x.value for x in nodes if isinstance(x, ast.Constant) and isinstance(x.value, str)]


# Method names the tools pick at run time from something the scan can't read as a table.
DYNAMIC = {
    ("tracks.py", "action"): ("fire", "fire_as_selected"),  # edit_scenes: `if action in ("fire", "fire_as_selected")`
    ("extras.py", "method"): (),  # clip_action's call(method): its callers are scanned
}


def test_every_method_the_tools_call_is_classified():
    found = _method_names()
    assert {"move_device", "delete_device", "crop", "fire", "start_playing", "show_view", "set_data",
            "duplicate_region", "clear", "delete_selected_variation", "remove_slice"} <= set(found)  # the scan works
    missing = sorted("%s (%s)" % (m, w) for m, w in found.items()
                     if m not in ops_keep.RECORDABLE and m not in ops_keep.IRREVERSIBLE)
    assert not missing, "classify these in ops_keep (RECORDABLE or IRREVERSIBLE): %s" % ", ".join(missing)
    assert not set(ops_keep.RECORDABLE) & set(ops_keep.IRREVERSIBLE)
