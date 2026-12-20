"""Record-arm state survives the tools that make tracks or load instruments (December 20 runs P01a, P02b, P10, P25).

In those runs Live armed the new MIDI track an instrument or sample was loaded onto, and with Exclusive Arm on that
disarmed the track the user had armed; a conversion did the same. The fake does what Live did there (see
Browser._instrument and _arm_exclusively). The user's arm states, compared by track identity, must come through
unchanged, except where a tool was explicitly asked to arm something."""
from fake_live import write_wav

OPERATOR = "query:fake#Operator"
KICK_WAV = "query:fake#kick.wav"


def _set(stack, armed=("37-Serum 2",)):
    s = stack.song
    for name in ("37-Serum 2", "41-Cthulhu", "Pads"):
        t = s.create_midi_track(-1)
        t.name = name
        t.arm = name in armed
    return s


def _armed(song):
    return sorted(t.name for t in song.tracks if t.arm)


def test_loading_an_instrument_onto_a_new_track_keeps_the_users_armed_track(tool, stack):
    s = _set(stack)
    new = tool("create_tracks", tracks=[{"kind": "midi", "name": "Tuba"}])["created"][0]
    tool("load_browser_item", uri=OPERATOR, track=f"#{new['ref']}")
    assert _armed(s) == ["37-Serum 2"]


def test_a_wav_loaded_onto_a_midi_track_becomes_a_simpler_and_keeps_the_armed_track(tool, stack):
    # P01a #8-11: the sample browser route works, and must not move the arm
    s = _set(stack)
    new = tool("create_tracks", tracks=[{"kind": "midi", "name": "Tuba"}])["created"][0]
    out = tool("load_browser_item", uri=KICK_WAV, track=f"#{new['ref']}")
    assert out["devices"] == ["Simpler"]
    assert _armed(s) == ["37-Serum 2"]


def test_a_new_track_made_with_an_instrument_keeps_the_armed_track(tool, stack):
    # P25a: create_tracks with the device in the same call
    s = _set(stack)
    tool("create_tracks", tracks=[{"kind": "midi", "name": "Piano", "devices": [{"uri": OPERATOR}]}])
    assert _armed(s) == ["37-Serum 2"]


def test_several_armed_tracks_stay_armed(tool, stack):
    s = _set(stack, armed=("37-Serum 2", "41-Cthulhu"))
    tool("create_tracks", tracks=[{"kind": "midi", "name": "Tuba", "devices": [{"uri": OPERATOR}]}])
    assert _armed(s) == ["37-Serum 2", "41-Cthulhu"]


def test_a_new_track_inserted_above_keeps_the_same_track_armed(tool, stack):
    # P10: the new track took the old track's position; arm state follows the track, not its index
    s = _set(stack)
    tool("create_tracks", tracks=[{"kind": "midi", "name": "Jax", "index": 0, "devices": [{"uri": OPERATOR}]}])
    assert [t.name for t in s.tracks][:2] == ["Jax", "37-Serum 2"]
    assert _armed(s) == ["37-Serum 2"]


def test_an_explicit_arm_request_is_kept(tool, stack):
    s = _set(stack)
    tool("create_tracks", tracks=[{"kind": "midi", "name": "Keys", "arm": True, "devices": [{"uri": OPERATOR}]}])
    assert _armed(s) == ["37-Serum 2", "Keys"]


def test_a_load_that_fails_still_leaves_the_arm_states_as_they_were(tool, stack):
    s = _set(stack)
    new = stack.client.call("track.create", kind="midi", name="Stuck")
    err = None
    try:
        stack.client.call("browser.load", track={"$obj": new["ref"]}, item="query:fake#Stuck:Synth.adg",
                          timeout_s=0.5)
    except Exception as e:  # noqa: BLE001
        err = e
    assert err is not None
    assert _armed(s) == ["37-Serum 2"]


def test_a_conversion_keeps_the_users_armed_track(tool, stack, tmp_path):
    # P02b: Live armed the converted track and disarmed 40-Serum 2; the new track was disarmed, the old one not
    s = _set(stack)
    s.create_audio_track(-1).name = "Vox"
    wav = write_wav(str(tmp_path / "vox.wav"), seconds=4.0)
    tool("import_audio", files=[wav], track=3, bar=1)
    out = tool("convert", kind="audio_to_midi_melody", clip={"track": 3, "arrangement": 0})
    assert out["created"][0]["arm"] is False
    assert _armed(s) == ["37-Serum 2"]


def test_an_export_puts_the_arm_back_on_the_same_track_when_tracks_move(stack, tmp_path):
    from audial_live.live import Live
    from audial_live.tools import media
    s = _set(stack)
    s.create_audio_track(-1).name = "Bus"
    L = Live(stack.session)
    try:
        plan = media._export_prepare(L, str(tmp_path / "mix.wav"), [], 1, 2, None, None, 0.0, "post_fx")
        assert _armed(s) == ["Audial export 1"]
        s.create_midi_track(0).name = "Inserted meanwhile"  # a human adds a track above while the export runs
        media._cleanup_export(L, plan["saved"], plan["saved_arms"], plan["refs"], plan.get("saved_solos"),
                              plan.get("selected"))
    finally:
        L.close()
    assert _armed(s) == ["37-Serum 2"]
