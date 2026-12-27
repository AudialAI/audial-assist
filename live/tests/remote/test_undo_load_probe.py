"""A browser load Live hasn't finished holds back every other load, whoever starts it: Live puts the item on whatever
track is selected when it lands, and another load would select its own track (one with an instrument the item would
replace). The wait ends when the item lands, its time is up, another set opens or the Remote Script reloads. A device
tried on a scratch track counts as landed when it appears there: a preset as any device, a plug-in by its own name."""
import threading
import time

import pytest
from fake_live import Browser, BrowserItem, Device, Song

from audial_live.client import LiveClient, LiveError
from audial_live.remote_script.Audial import ops_keep
from audial_live.remote_script.Audial.core import Core

SCRATCH = "Audial scratch (safe to delete)"
REPLACE = ("That would replace Operator, which Assist can't put back. Load it on a new track, or ask the user to "
           "remove Operator first.")


@pytest.fixture
def agent(stack):
    """The MCP server the app launched: the only client whose writes are recorded."""
    c = LiveClient(stack.session, timeout_s=10, client="audial-live/app")
    c.connect()
    yield c
    c.close()


def _set(stack):
    for name in ("Kick", "Bass", "Lead"):
        stack.song.create_midi_track(-1).name = name
    stack.song.tracks[1].devices.append(Device("Operator"))
    return list(stack.song.tracks)


def _uri(agent, query, root=None):
    args = {"query": query, "roots": [root]} if root else {"query": query}
    return agent.call("browser.search", **args)["results"][0]["uri"]


def _until(ok, s=2.0):
    deadline = time.time() + s
    while not ok() and time.time() < deadline:
        time.sleep(0.01)
    return ok()


def _devices(stack):
    return [(t.name, [d.name for d in t.devices]) for t in stack.song.tracks]


def _time_out(stack, agent, monkeypatch, uri, track="Bass"):
    """Live takes the load of `uri` but doesn't finish it in time. Returns a call that finishes it now, onto whatever
    track is selected then, as Live does."""
    real, held = Browser.load_item, []
    monkeypatch.setattr(Browser, "load_item", lambda self, item: held.append(item))
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError) as e:
        agent.call("browser.load", track=track, item=uri, timeout_s=0.2)
    out = agent.call("undo.end", action="a-1")
    monkeypatch.setattr(Browser, "load_item", real)
    assert e.value.code == "TIMEOUT" and "Assist starts no other load until it does" in e.value.message
    assert "the user" not in e.value.message  # deleting the selected scratch track would select one of theirs
    assert out["changes"] == [] and out["untracked"] == 1

    def land():
        with stack.lock:
            real(stack.app.browser, held[0])

    return land


def _busy(client, uri, track="Bass"):
    with pytest.raises(LiveError) as e:
        client.call("browser.load", track=track, item=uri)
    assert e.value.code == "BUSY", e.value.message
    return e.value.message


@pytest.mark.parametrize("onto", ["Bass", "Lead"])  # tried on a scratch track (Bass has Operator), or loaded directly
def test_a_load_that_times_out_holds_back_every_other_load_until_it_lands(stack, agent, monkeypatch, onto):
    _set(stack)
    land = _time_out(stack, agent, monkeypatch, _uri(agent, "serum", "plugins"), track=onto)
    reverb = _uri(agent, "reverb")
    agent.call("undo.begin", action="a-2")
    msg = _busy(agent, reverb)
    assert msg.startswith("An earlier load ('Serum 2') is still finishing in Live, and a new one now could put it on "
                          "the wrong track. Wait a few seconds, then try again")
    assert "user" not in msg and "select" not in msg
    _busy(stack.client, reverb)  # another client too: it would steer the item just the same
    time.sleep(0.3)
    _busy(agent, reverb)  # still: nothing has landed
    land()  # Serum 2 lands, on the track it was loading onto: Lead, or the scratch track (which goes with it)
    assert _until(lambda: "loading" not in stack.core.ctx.cache)
    agent.call("browser.load", track="Bass", item=reverb)
    agent.call("undo.end", action="a-2")
    assert _devices(stack) == [("Kick", []), ("Bass", ["Operator", "Reverb"]),
                               ("Lead", ["Serum 2"] if onto == "Lead" else [])]


def test_the_producer_taking_the_scratch_track_doesnt_end_the_wait(stack, agent, monkeypatch):
    _set(stack)
    land = _time_out(stack, agent, monkeypatch, _uri(agent, "serum", "plugins"))
    scratch = stack.song.tracks[3]
    with stack.lock:
        scratch.create_midi_clip(0.0, 4.0)  # they record a bar on the selected track: it is theirs now
    assert _until(lambda: ops_keep.parked(stack.core.ctx) == set())
    reverb = _uri(agent, "reverb")
    _busy(agent, reverb)  # but Serum 2 hasn't landed: a load now would steer it onto Bass
    land()
    assert _until(lambda: "loading" not in stack.core.ctx.cache)
    agent.call("browser.load", track="Bass", item=reverb)
    assert _devices(stack) == [("Kick", []), ("Bass", ["Operator", "Reverb"]), ("Lead", []), (SCRATCH, ["Serum 2"])]
    assert len(scratch.arrangement_clips) == 1


@pytest.mark.parametrize("how", ["selects Kick", "deletes the scratch track"])
def test_the_producer_moving_off_the_scratch_track_doesnt_end_the_wait(stack, agent, monkeypatch, how):
    kick = _set(stack)[0]
    land = _time_out(stack, agent, monkeypatch, _uri(agent, "serum", "plugins"))
    with stack.lock:
        if how == "deletes the scratch track":
            stack.song.delete_track(3)
        stack.song.view.selected_track = kick
    reverb = _uri(agent, "reverb")
    time.sleep(0.2)
    _busy(agent, reverb)
    assert len(stack.song.tracks) == (4 if how == "selects Kick" else 3)  # an empty scratch track stays while it waits
    land()  # Serum 2 lands where they chose: Kick
    assert _until(lambda: "loading" not in stack.core.ctx.cache)
    assert _until(lambda: len(stack.song.tracks) == 3)
    agent.call("browser.load", track="Bass", item=reverb)
    assert _devices(stack) == [("Kick", ["Serum 2"]), ("Bass", ["Operator", "Reverb"]), ("Lead", [])]


def test_the_agent_deleting_the_scratch_track_doesnt_end_the_wait(stack, agent, monkeypatch):
    _set(stack)
    _time_out(stack, agent, monkeypatch, _uri(agent, "serum", "plugins"))
    agent.call("undo.begin", action="a-2")
    agent.call("track.delete", track=SCRATCH)  # Assist's own: deleted for real, and not in the record
    out = agent.call("undo.end", action="a-2")
    assert out["changes"] == [] and [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"]
    _busy(agent, _uri(agent, "reverb"))


@pytest.mark.parametrize("end", ["time is up", "another set opens", "the script reloads"])
def test_the_wait_ends_when_the_load_cant_land_any_more(stack, agent, monkeypatch, end):
    monkeypatch.setattr(ops_keep, "LOAD_GRACE_S", 1.0 if end == "time is up" else 60.0)
    _set(stack)
    _time_out(stack, agent, monkeypatch, _uri(agent, "pro-q", "plugins"))
    reverb = _uri(agent, "reverb")
    _busy(agent, reverb)
    if end == "time is up":
        assert len(stack.song.tracks) == 4
        assert _until(lambda: len(stack.song.tracks) == 3)  # its empty scratch track goes then
    elif end == "another set opens":
        new = Song(8)
        new.create_midi_track(-1).name = "Bass"
        with stack.lock:
            stack.song = stack.app.song = new
    else:
        with stack.lock:  # a hot reload: a new core takes over the server and its connections
            core = Core(lambda: stack.song, lambda: stack.app, live=stack.live, server=stack.core.server,
                        session_path=str(stack.session))
            core.adopt(stack.core)
            stack.core = core
    agent.call("browser.load", track="Bass", item=reverb)
    assert [d.name for d in stack.song.tracks[-1 if end == "another set opens" else 1].devices][-1] == "Reverb"


@pytest.mark.parametrize("fname,device,kind", [
    ("Lush Hall.vstpreset", "ValhallaRoom", 2),  # a plug-in effect's preset: Live names the device by the plug-in
    ("My Comp.adv", "Compressor", 2),  # a Live device preset: named by its device
    ("My Bass.adv", "Operator", 1),  # an instrument preset
])
def test_a_preset_lands_whatever_its_device_is_called(stack, agent, monkeypatch, fname, device, kind):
    bass = _set(stack)[1]
    stack.app.browser.user_library.children.append(BrowserItem("Presets", [BrowserItem("Audial", [
        BrowserItem(fname, loadable=True, kind="device", uri="query:fake#ul:preset")])]))
    agent.call("browser.search", query=fname.split(".")[0], roots=["user_library"], refresh=True)
    monkeypatch.setattr(Browser, "load_item",
                        lambda self, item: self._app.song.view.selected_track.devices.append(Device(device, kind=kind)))
    agent.call("undo.begin", action="a-1")
    t0 = time.time()
    if kind == 1:
        with pytest.raises(LiveError) as e:
            agent.call("browser.load", track="Bass", item="query:fake#ul:preset", timeout_s=5)
        assert (e.value.code, e.value.message) == ("NOT_UNDOABLE", REPLACE)
    else:
        agent.call("browser.load", track="Bass", item="query:fake#ul:preset", timeout_s=5)
    out = agent.call("undo.end", action="a-1")
    assert time.time() - t0 < 2  # it didn't wait out its time
    assert [d.name for d in bass.devices] == (["Operator"] if kind == 1 else ["Operator", device])
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"] and "loading" not in stack.core.ctx.cache
    assert [(c["kind"], c["at"]["device"]) for c in out["changes"]] == ([] if kind == 1 else [("created", [1])])


def test_a_preset_that_lands_late_goes_with_its_scratch_track(stack, agent, monkeypatch):
    _set(stack)
    stack.app.browser.user_library.children.append(BrowserItem("Presets", [BrowserItem("Audial", [
        BrowserItem("Lush Hall.vstpreset", loadable=True, kind="device", uri="query:fake#ul:lush")])]))
    agent.call("browser.search", query="Lush Hall", roots=["user_library"], refresh=True)
    agent.call("mirror.mark")
    _time_out(stack, agent, monkeypatch, "query:fake#ul:lush")
    agent.call("mirror.turn_end")
    scratch = stack.song.tracks[3]
    with stack.lock:
        scratch.devices.append(Device("ValhallaRoom", kind=2))  # it lands, late, named by its plug-in
    assert _until(lambda: len(stack.song.tracks) == 3) and "loading" not in stack.core.ctx.cache
    assert _devices(stack) == [("Kick", []), ("Bass", ["Operator"]), ("Lead", [])]
    assert agent.call("mirror.changes", mark=False)["lines"] == []  # Assist's, not the producer's


def test_a_plugin_counts_only_by_its_own_name(stack, agent, monkeypatch):
    def names(devs, item, scratch=False):
        return [d.name for d in ops_keep.landed([Device(n, kind=2) for n in devs], item, scratch)]

    vendor = ["FabFilter Pro-Q 3", "FabFilter: Pro-Q 3", "FabFilter Pro-Q 3 Mono"]
    assert names(["Q", "Pro", "Pro-Q 3 Mono", "Pro-Q 30"] + vendor, "Pro-Q 3") == ["Pro-Q 3 Mono"]
    assert names(["Q", "Pro", "Pro-Q 30"] + vendor, "Pro-Q 3", scratch=True) == vendor  # its name anywhere in theirs
    assert names(["Serum", "Serum 2", "Serum 2 (Multi)"], "Serum 2") == ["Serum 2", "Serum 2 (Multi)"]
    assert names(["Serum"], "Serum 2", scratch=True) == [] and names(["Pro-Q 3"], "FabFilter Pro-Q 3", True) == []
    assert names(["Pro-Q 3"], "Q") == [] and names(["Hybrid Reverb"], "Reverb") == []
    assert names(["Simpler"], "kick.wav") == ["Simpler"]  # a sample becomes a Simpler
    kick = _set(stack)[0]
    land = _time_out(stack, agent, monkeypatch, _uri(agent, "serum", "plugins"))
    with stack.lock:
        kick.devices.append(Device("Serum", kind=1))  # the producer loads another plug-in somewhere else
    time.sleep(0.3)
    _busy(agent, _uri(agent, "reverb"))  # that isn't the one Assist waits for
    land()
    assert _until(lambda: "loading" not in stack.core.ctx.cache) and len(stack.song.tracks) == 3


@pytest.mark.parametrize("order", ["together", "arm first", "device first"])
@pytest.mark.parametrize("onto", ["Bass", "Lead"])
def test_an_instrument_that_lands_late_puts_the_arms_back(stack, agent, monkeypatch, onto, order):
    kick, _bass, lead = _set(stack)
    armed = lead if onto == "Bass" else kick
    armed.arm = True
    land = _time_out(stack, agent, monkeypatch, _uri(agent, "serum", "plugins"), track=onto)
    if order == "together":
        land()  # Live arms the empty track it lands on and, with Exclusive Arm, disarms the producer's
    else:
        target, browser = stack.song.view.selected_track, stack.app.browser
        with stack.lock:
            if order == "arm first":
                browser._arm(target)
            else:
                target.devices.append(Device("Serum 2"))
        time.sleep(0.3 if order == "arm first" else 0.05)  # a few scans before the device shows, or a tick after it
        with stack.lock:
            if order == "arm first":
                target.devices.append(Device("Serum 2"))
            else:
                browser._arm(target)
    assert _until(lambda: "loading" not in stack.core.ctx.cache)
    assert [t.name for t in stack.song.tracks if t.arm] == [armed.name]
    assert len(stack.song.tracks) == 3


def test_a_load_from_another_client_waits_for_one_still_loading(stack, agent, monkeypatch):
    _set(stack)
    uri, reverb = _uri(agent, "pro-q", "plugins"), _uri(agent, "reverb")
    monkeypatch.setattr(Browser, "load_item", lambda self, item: None)
    errs = []

    def first():
        try:
            agent.call("browser.load", track="Lead", item=uri, timeout_s=1.0)
        except LiveError as e:
            errs.append(e.code)

    th = threading.Thread(target=first)
    th.start()
    assert _until(lambda: "loading" in stack.core.ctx.cache)
    _busy(stack.client, reverb)
    th.join(5)
    assert errs == ["TIMEOUT"]


def test_time_running_out_after_the_item_landed_leaves_no_scratch_track_or_wait(stack, agent, monkeypatch):
    from audial_live.remote_script.Audial import ops_browser
    monkeypatch.setattr(ops_browser, "LOAD_ARM_SETTLE_S", 1.0)  # Live's arming settles past the op's time
    bass = _set(stack)[1]
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError) as e:
        agent.call("browser.load", track="Bass", item=_uri(agent, "pro-q", "plugins"), timeout_s=0.4)
    agent.call("undo.end", action="a-1")
    assert e.value.code == "TIMEOUT" and "It may still load" not in e.value.message
    assert [t.name for t in stack.song.tracks] == ["Kick", "Bass", "Lead"] and "loading" not in stack.core.ctx.cache
    assert [d.name for d in bass.devices] == ["Operator"] and stack.song.view.selected_track is bass


@pytest.mark.parametrize("who", ["the agent inserts EQ Eight", "the producer drops Utility"])
def test_another_device_on_a_direct_loads_track_doesnt_end_its_wait(stack, agent, monkeypatch, who):
    lead = _set(stack)[2]
    land = _time_out(stack, agent, monkeypatch, _uri(agent, "serum", "plugins"), track="Lead")  # Lead: no instrument
    if who.startswith("the agent"):
        assert agent.call("device.load", track="Lead", name="EQ Eight")["via"] == "insert_device"
    else:
        with stack.lock:
            lead.devices.append(Device("Utility", kind=2))
    time.sleep(0.3)
    reverb = _uri(agent, "reverb")
    _busy(agent, reverb)  # Serum 2 hasn't landed: a load onto Bass now would put it there, over Operator
    land()
    assert _until(lambda: "loading" not in stack.core.ctx.cache)
    agent.call("browser.load", track="Bass", item=reverb)
    assert _devices(stack) == [("Kick", []), ("Bass", ["Operator", "Reverb"]),
                               ("Lead", ["EQ Eight" if who.startswith("the agent") else "Utility", "Serum 2"])]


def test_a_direct_load_isnt_done_by_another_device_on_its_track(stack, agent, monkeypatch):
    _set(stack)
    monkeypatch.setattr(Browser, "load_item",  # something else lands on the track while Live loads the item
                        lambda self, item: self._app.song.view.selected_track.devices.append(Device("Utility", kind=2)))
    with pytest.raises(LiveError) as e:
        agent.call("browser.load", track="Lead", item=_uri(agent, "serum", "plugins"), timeout_s=0.3)
    assert e.value.code == "TIMEOUT" and stack.core.ctx.cache["loading"]["name"] == "Serum 2"


@pytest.mark.parametrize("client", ["audial-live", "audial-live/app"])
def test_a_direct_plugin_load_named_by_its_maker_lands_with_nothing_recording(stack, monkeypatch, client):
    """Pro-Q 3 loads as "FabFilter Pro-Q 3". Loaded straight onto a track (no action open: run standalone, or by any
    client), the new plug-in device there is the item: the load is done, and the next one may start."""
    lead = _set(stack)[2]
    c = LiveClient(stack.session, timeout_s=10, client=client)
    c.connect()
    try:
        real = Browser.load_item
        monkeypatch.setattr(Browser, "load_item", lambda self, item: self._app.song.view.selected_track.devices.append(
            Device("FabFilter " + item.name, class_name="PluginDevice", kind=2)))
        out = c.call("browser.load", track="Lead", item=_uri(c, "pro-q", "plugins"), timeout_s=0.5)
        assert out["devices"] == ["FabFilter Pro-Q 3"] and [d.name for d in lead.devices] == ["FabFilter Pro-Q 3"]
        assert "loading" not in stack.core.ctx.cache
        monkeypatch.setattr(Browser, "load_item", real)
        c.call("browser.load", track="Kick", item=_uri(c, "reverb"), timeout_s=0.5)  # not BUSY for 120 s
        assert _devices(stack)[0] == ("Kick", ["Reverb"])
    finally:
        c.close()


def test_devices_assist_copies_while_a_load_is_in_flight_arent_its_item(stack, agent, monkeypatch):
    kick = _set(stack)[0]
    kick.devices.append(Device("Serum 2"))
    _time_out(stack, agent, monkeypatch, _uri(agent, "serum", "plugins"))
    agent.call("track.duplicate", track="Kick")  # a new "Serum 2", on the copy: Assist's, not the item landing
    assert [t.name for t in stack.song.tracks if [d.name for d in t.devices] == ["Serum 2"]] == ["Kick", "Kick"]
    time.sleep(0.3)
    _busy(agent, _uri(agent, "reverb"))


def test_a_vendor_named_plugin_counts_on_its_scratch_track(stack, agent, monkeypatch):
    bass = _set(stack)[1]
    monkeypatch.setattr(Browser, "load_item",
                        lambda self, item: self._app.song.view.selected_track.devices.append(
                            Device("FabFilter " + item.name, kind=2)))
    out = _record_load(agent, _uri(agent, "pro-q", "plugins"))
    assert [d.name for d in bass.devices] == ["Operator", "FabFilter Pro-Q 3"] and len(stack.song.tracks) == 3
    assert [(c["kind"], c["at"]["device"]) for c in out["changes"]] == [("created", [1])]


def _record_load(agent, uri, track="Bass"):
    agent.call("undo.begin", action="a-1")
    agent.call("browser.load", track=track, item=uri, timeout_s=5)
    return agent.call("undo.end", action="a-1")


def test_a_load_from_another_client_waits_while_one_settles(stack, agent, monkeypatch):
    from audial_live.remote_script.Audial import ops_browser
    monkeypatch.setattr(ops_browser, "LOAD_ARM_SETTLE_S", 0.6)
    bass = _set(stack)[1]
    uri, serum = _uri(agent, "pro-q", "plugins"), _uri(agent, "serum", "plugins")
    res = {}
    th = threading.Thread(target=lambda: res.setdefault("a", _record_load(agent, uri)))
    th.start()  # Pro-Q 3 lands on its scratch track at once; the op then waits for Live's arming to settle
    assert _until(lambda: len(stack.song.tracks) == 4 and len(stack.song.tracks[3].devices) == 1)
    _busy(stack.client, serum, track="Lead")  # until it has moved it to Bass and selected Bass again
    th.join(5)
    assert [d.name for d in bass.devices] == ["Operator", "Pro-Q 3"] and "loading" not in stack.core.ctx.cache
    stack.client.call("browser.load", track="Lead", item=serum)
    assert _devices(stack) == [("Kick", []), ("Bass", ["Operator", "Pro-Q 3"]), ("Lead", ["Serum 2"])]


def test_an_op_that_fails_while_its_load_is_in_flight_leaves_it_to_land(stack, agent, monkeypatch):
    _set(stack)
    real, held = Browser.load_item, []
    monkeypatch.setattr(Browser, "load_item", lambda self, item: held.append(item))
    came, calls = ops_keep.came, []

    def odd(rec, t):
        calls.append(1)
        if len(calls) == 2:
            raise RuntimeError("odd")
        return came(rec, t)

    monkeypatch.setattr(ops_keep, "came", odd)
    agent.call("undo.begin", action="a-1")
    with pytest.raises(LiveError):
        agent.call("browser.load", track="Bass", item=_uri(agent, "pro-q", "plugins"), timeout_s=5)
    out = agent.call("undo.end", action="a-1")
    monkeypatch.setattr(ops_keep, "came", came)
    assert out["changes"] == [] and out["untracked"] == 1  # what lands after isn't in the record
    rec = stack.core.ctx.cache["loading"]
    assert rec["waiting"] is False and len(ops_keep.parked(stack.core.ctx)) == 1
    _busy(agent, _uri(agent, "reverb"))
    with stack.lock:
        real(stack.app.browser, held[0])  # it lands, on its scratch track: that goes with it
    assert _until(lambda: "loading" not in stack.core.ctx.cache) and len(stack.song.tracks) == 3


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf"), 0, -1, 601, "soon", True])
def test_a_load_must_wait_a_real_time(stack, agent, value):
    _set(stack)
    reverb = _uri(agent, "reverb")
    for op, args in (("browser.load", {"track": "Bass", "item": reverb}), ("device.load", {"track": "Bass",
                                                                                          "uri": reverb})):
        with pytest.raises(LiveError) as e:
            agent.call(op, timeout_s=value, **args)
        assert e.value.code == "BAD_ARGS" and "timeout_s" in e.value.message
    assert "loading" not in stack.core.ctx.cache and [d.name for d in stack.song.tracks[1].devices] == ["Operator"]
