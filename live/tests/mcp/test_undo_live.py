"""The app's tool server records what each write tool changes in Live into that call's history record (the same one
its files go in), so the app's Undo can send it back to Live. Standalone, nothing changes."""
import asyncio
import json
import time

import pytest
from fake_live import write_wav

from audial_live import server as srv
from audial_live import undo_store
from audial_live.client import LiveClient, LiveError
from audial_live.live import Live
from audial_live.remote_script.Audial import ops_undo


def _records() -> list[dict]:
    d = undo_store.history_dir() / "actions"
    return [json.loads(p.read_text()) for p in sorted(d.glob("*.json"))] if d.exists() else []


def _set(stack, names=("Kick", "Bass")):
    for name in names:
        stack.song.create_midi_track(-1).name = name


def _volume(stack, i):
    return stack.song.tracks[i].mixer_device.volume.value


@pytest.fixture
def app_tools(tool, monkeypatch, tmp_path):
    """The tools as the app's tool server runs them: AUDIAL_APP_SOCKET set (nothing listens there, and the action log
    was made at import, so it stays off), and the client name Live knows as the app's tool server."""
    monkeypatch.setenv("AUDIAL_APP_SOCKET", str(tmp_path / "hub.sock"))
    live = srv._live
    live.client.close()
    live.client.client_name = "audial-live/app"
    return tool


@pytest.fixture
def app(stack):
    """The Audial Assist app's own connection, which undoes."""
    c = LiveClient(stack.session, timeout_s=10, client="audial-app")
    c.connect()
    yield c
    c.close()


def _ops(monkeypatch, live):
    """Every op `live` sends, in order."""
    ops = []
    real = live.client.call_many

    def spy(reqs, *a, **k):
        ops.extend(op for op, _ in reqs)
        return real(reqs, *a, **k)
    monkeypatch.setattr(live.client, "call_many", spy)
    return ops


def test_a_write_tool_records_its_live_changes_in_the_same_action_as_its_files(app_tools, stack, tmp_path, app):
    stack.song.create_audio_track(-1).name = "Vox"
    wav = write_wav(str(tmp_path / "take.wav"), seconds=20.0)
    out = app_tools("import_audio", files=[wav], track="Vox", bar=1, end_bar=3)  # cuts a WAV beside it, then a clip
    (rec,) = _records()
    assert (rec["status"], rec["tool"], rec["irreversible"]) == ("done", "import_audio", [])
    assert [(f["path"], f["before"]) for f in rec["files"]] == [(out["file"], {"exists": False})]
    assert [(c["unit"], c["kind"]) for c in rec["live"]] == [("clip", "created")]
    assert len(stack.song.tracks[0].arrangement_clips) == 1
    assert srv._live.call("undo.status")["open"] is None  # ended
    # What it recorded is what the app's Undo sends back: the clip goes.
    assert app.call("undo.apply", changes=rec["live"], force=False, action="a-1700000000000-bbbbbb")["ok"] is True
    assert len(stack.song.tracks[0].arrangement_clips) == 0


def test_a_write_tool_is_refused_when_recording_cant_start(app_tools, stack):
    _set(stack)
    other = LiveClient(stack.session, timeout_s=10, client="audial-live/app")  # another of the app's tool servers
    other.connect()
    other.call("undo.begin", action="a-1700000000000-aaaaaa")  # still recording its own call
    try:
        msg = app_tools.fails("set_tracks", updates=[{"track": "Bass", "volume": 0.5}])
    finally:
        other.close()
    assert ("Assist couldn't start recording this change, so it didn't make it (Assist is still recording another "
            "change in Live") in msg, msg
    assert msg.endswith("Try again when it's done).")
    assert _volume(stack, 1) == 0.85  # it didn't run
    assert _records() == []


def test_live_not_reachable_keeps_the_tools_own_error(app_tools, stack, monkeypatch, tmp_path):
    srv._live.close()
    monkeypatch.setattr(srv, "_live", Live(tmp_path / "no-session.json", client="audial-live/app"))
    msg = app_tools.fails("set_tracks", updates=[{"track": "Bass", "volume": 0.5}])
    assert "Live isn't running" in msg and "couldn't start recording" not in msg
    assert _records() == []


def test_standalone_no_app_doesnt_call_undo_begin(tool, stack, monkeypatch):
    monkeypatch.delenv("AUDIAL_APP_SOCKET", raising=False)
    _set(stack)
    ops = _ops(monkeypatch, srv._live)
    tool("set_tracks", updates=[{"track": "Bass", "volume": 0.5}])
    assert _volume(stack, 1) == 0.5
    assert ops and not [op for op in ops if op.startswith("undo.")]
    assert _records() == []  # nothing kept, nothing recorded


def test_reads_dont_record(app_tools, stack, monkeypatch):
    _set(stack)
    ops = _ops(monkeypatch, srv._live)
    app_tools("get_set")
    assert ops and not [op for op in ops if op.startswith("undo.")]


def test_changes_live_couldnt_record_say_undo_cant_take_them_back(app_tools, stack, tmp_path):
    """Recording (transport.play_range record=true) makes takes on every armed track: on one the call never read,
    they'd be missing from its record, so the record says Undo can't take them back."""
    stack.song.create_midi_track(-1).name = "Keys"
    stack.song.create_audio_track(-1).name = "Vox"
    app_tools("create_clip", track=0, bar=1, length=1, notes=[[60, 0, 0.5]])
    with stack.lock:
        stack.song.tracks[1].arm = True  # by the user
    # An export disarms the user's tracks (so it reads them) and records only onto its own: nothing is missing.
    app_tools("export_audio", file=str(tmp_path / "keys.wav"), tracks=["Keys"], start_bar=1, end_bar=2)
    (rec,) = [r for r in _records() if r["tool"] == "export_audio"]
    assert rec["irreversible"] == []
    assert [f["path"] for f in rec["files"]] == [str(tmp_path / "keys.wav")]
    assert stack.song.tracks[1].arm  # put back
    assert srv._live.call("undo.status")["open"] is None
    # Recording straight away, with Vox armed and never read: its takes aren't in the record.
    app_tools("run_batch", steps=[{"op": "transport.play_range", "args": {"start": 0.0, "end": 0.25, "record": True}}])
    (rec,) = [r for r in _records() if r["tool"] == "run_batch"]
    assert rec["irreversible"] == ["some changes in Live"]


def test_write_tools_take_turns_recording(app_tools, stack, monkeypatch, tmp_path):
    """Agents call tools in parallel, and Live records one action at a time: one tool server's write tools wait for
    each other (sync tools in worker threads, async ones on the event loop) instead of being refused."""
    _set(stack)
    real = srv._live.call

    def slow(op, *a, **k):  # each call holds its action open for a while
        out = real(op, *a, **k)
        if op == "undo.begin":
            time.sleep(0.2)
        return out
    monkeypatch.setattr(srv._live, "call", slow)

    async def both():
        return await asyncio.gather(
            srv.mcp.call_tool("set_tracks", {"updates": [{"track": "Kick", "volume": 0.5}]}),
            srv.mcp.call_tool("set_tracks", {"updates": [{"track": "Bass", "mute": True}]}),
            srv.mcp.call_tool("export_audio", {"file": str(tmp_path / "mix.wav"), "start_bar": 1, "end_bar": 2}),
        )
    for res in asyncio.run(both()):
        assert not res.is_error, res.content[0].text
    assert _volume(stack, 0) == 0.5 and stack.song.tracks[1].mute
    by_tool = {}
    for r in _records():
        by_tool.setdefault(r["tool"], []).append([(c["at"]["track"]["name"], c["path"]) for c in r["live"]])
    assert sorted(by_tool["set_tracks"]) == [[("Bass", "mute")], [("Kick", "mixer_device.volume.value")]]


def test_when_live_cant_say_what_changed_the_result_stands_and_the_record_says_so(app_tools, stack, monkeypatch):
    _set(stack)

    def unreadable(ctx, act):
        raise RuntimeError("the set went away")
    monkeypatch.setattr(ops_undo, "changes", unreadable)
    out = app_tools("set_tracks", updates=[{"track": "Bass", "volume": 0.5}])
    assert out  # the tool's own result
    assert _volume(stack, 1) == 0.5
    (rec,) = _records()
    assert rec["live"] == [] and rec["status"] == "done"
    assert rec["problem"] == "Assist couldn't record what this changed in Live, so Undo can't take that back."
    with pytest.raises(LiveError) as e:
        srv._live.call("undo.end", action=rec["id"])
    assert e.value.code == "NO_ACTION"  # nothing was left open: the next call records as usual


def test_a_tool_that_fails_still_ends_its_recording(app_tools, stack):
    _set(stack)
    app_tools.fails("set_tracks", updates=[{"track": "Nobody", "volume": 0.5}])
    assert srv._live.call("undo.status")["open"] is None
    app_tools("set_tracks", updates=[{"track": "Bass", "volume": 0.5}])  # not BUSY
    (rec,) = _records()
    assert [c["path"] for c in rec["live"]] == ["mixer_device.volume.value"]


def test_the_app_can_ask_what_changed_since_without_undoing(app_tools, stack, app):
    """undo.apply check=true: the app's Undo asks Live first when the action's files changed since too."""
    _set(stack)
    app_tools("set_tracks", updates=[{"track": "Bass", "volume": 0.5}])
    (rec,) = _records()
    assert app.call("undo.apply", changes=rec["live"], check=True) == {"ok": True, "changes": None}
    assert _volume(stack, 1) == 0.5  # nothing changed
    with stack.lock:
        stack.song.tracks[1].mixer_device.volume.value = 0.7
    with pytest.raises(LiveError) as e:
        app.call("undo.apply", changes=rec["live"], check=True, force=True)  # check never changes anything
    assert e.value.code == "CHANGED" and e.value.data["forceable"] is True
    assert _volume(stack, 1) == 0.7


def test_a_tool_that_changes_live_and_then_fails_keeps_what_it_changed(app_tools, stack):
    _set(stack)
    app_tools.fails("run_batch", steps=[{"op": "track.set", "args": {"track": "Bass", "props": {"volume": 0.5}}},
                                        {"op": "track.set", "args": {"track": "Nobody", "props": {"mute": True}}}])
    assert _volume(stack, 1) == 0.5  # the first step went through
    (rec,) = _records()
    assert rec["status"] == "done"
    assert [(c["at"]["track"]["name"], c["path"], c["before"], c["after"]) for c in rec["live"]] == [
        ("Bass", "mixer_device.volume.value", 0.85, 0.5)]


def test_an_old_control_surface_asks_for_a_restart(app_tools, stack, monkeypatch):
    _set(stack)
    real = srv._live.call

    def old(op, *a, **k):
        if op == "undo.begin":
            raise LiveError("UNKNOWN_OP", "unknown op undo.begin")
        return real(op, *a, **k)
    monkeypatch.setattr(srv._live, "call", old)
    msg = app_tools.fails("set_tracks", updates=[{"track": "Bass", "volume": 0.5}])
    assert msg.endswith("Assist couldn't start recording this change, so it didn't make it. Restart Live so Audial's "
                        "control surface is up to date, then try again."), msg
    assert _volume(stack, 1) == 0.85


def test_a_write_tool_cancelled_while_it_waits_its_turn_never_runs(app_tools, stack, monkeypatch):
    import anyio
    _set(stack)
    real = srv._live.call

    def slow(op, *a, **k):
        out = real(op, *a, **k)
        if op == "undo.begin" and not slow.waited:
            slow.waited = True
            time.sleep(0.4)  # the first call holds its turn
        return out
    slow.waited = False
    monkeypatch.setattr(srv._live, "call", slow)

    async def scenario():
        async with anyio.create_task_group() as tg:
            tg.start_soon(srv.mcp.call_tool, "set_tracks", {"updates": [{"track": "Kick", "volume": 0.5}]})
            await anyio.sleep(0.1)
            with anyio.move_on_after(0.1) as waited:  # the agent stops the second while it waits
                await srv.mcp.call_tool("set_tracks", {"updates": [{"track": "Bass", "mute": True}]})
            return waited.cancelled_caught, time.monotonic()
    t0 = time.monotonic()
    caught, t1 = anyio.run(scenario)
    assert caught and t1 - t0 < 1.0
    time.sleep(0.2)
    assert _volume(stack, 0) == 0.5 and not stack.song.tracks[1].mute  # the second never ran
    app_tools("set_tracks", updates=[{"track": "Bass", "solo": True}])  # and its turn wasn't kept
    assert sorted(r["live"][0]["path"] for r in _records()) == ["mixer_device.volume.value", "solo"]


def test_the_call_still_ends_when_ending_its_recording_fails(app_tools, stack, monkeypatch):
    class Log:
        enabled = True
        events = []

        def emit(self, ev):
            self.events.append(ev)
    log = Log()
    monkeypatch.setattr(srv, "applog", log)
    _set(stack)

    def broken(action):
        raise KeyboardInterrupt  # beyond what _end_live catches
    monkeypatch.setattr(srv, "_end_live", broken)
    with pytest.raises(KeyboardInterrupt):
        srv._logged(type("T", (), {"fn": lambda: srv.live().call("track.set", track="Bass", props={"mute": True}),
                                   "name": "t", "title": "T", "annotations": None, "is_async": False}))()
    assert [e["phase"] for e in log.events] == ["start", "end"]  # the app hears it end
    assert _records() == []  # its record was closed (nothing in it), not left pending
    assert srv._one_at_a_time.acquire(blocking=False)  # and its turn given back
    srv._one_at_a_time.release()


def test_an_undos_own_deadline_stays_inside_the_apps_wait(stack):
    """The app waits 30 s + 6 s per change for undo.apply (undoer.ts APPLY_WAIT_MS). Each change plans at most 3 steps
    (a clip's values, its copy put back, its end checked), plus 2 for moves; the undo's own deadline is WAIT_S per
    step, plus one, plus 5 s, and the dispatcher's backstop 10 s more."""
    from audial_live.remote_script.Audial import ops_undo_apply
    agent = LiveClient(stack.session, timeout_s=10, client="audial-live/app")
    agent.connect()
    try:
        stack.song.create_midi_track(-1).name = "Keys"
        stack.song.create_audio_track(-1).name = "Vox"
        agent.call("clip.create", track="Keys", slot=0, length=4.0, name="Hook", notes=[[60, 0.0, 1.0, 100]])
        agent.call("undo.begin", action="a-1")
        agent.call("clip.set", clip={"track": "Keys", "slot": 0}, props={"loop_end": 2.0, "name": "Hook 2"})
        agent.call("notes.add", clip={"track": "Keys", "slot": 0}, notes=[[64, 1.0, 0.5, 90]])
        agent.call("track.set", track="Keys", props={"volume": 0.5, "mute": True})
        agent.call("clip.create", track="Keys", slot=1, length=2.0, name="Fill")
        agent.call("clip.create", track="Keys", start=16.0, length=4.0, name="Arr")
        agent.call("track.create", kind="midi", name="New")
        changes = agent.call("undo.end", action="a-1")["changes"]
    finally:
        agent.close()
    assert len(changes) >= 5
    with stack.lock:
        ctx = stack.core.ctx
        plan = ops_undo_apply._plan(ctx, ops_undo.new_action(ctx, "u"), changes)
    assert len(plan.steps) <= 3 * len(changes) + 2
    assert ops_undo_apply.WAIT_S == 2.0
    backstop = ops_undo_apply.WAIT_S * (3 * len(changes) + 2 + 1) + 5.0 + 10.0
    assert backstop + 5.0 <= 30.0 + 6.0 * len(changes)
