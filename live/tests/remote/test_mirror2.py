"""The set mirror, round 2: notes, device knobs, automation, scenes by id, the producer's edits during a turn, and the
review's minor findings."""
from fake_live import Chain, Device, DeviceParameter, MidiNoteSpecification

from audial_live.client import LiveClient


def _set(stack, names=("Kick", "Bass", "Lead")):
    for name in names:
        stack.song.create_midi_track(-1).name = name
    return {t["name"]: "#%d" % t["ref"] for t in stack.client.call("set.snapshot")["tracks"]}


def _changes(stack):
    out = stack.client.call("mirror.changes", mark=False)
    stack.client.call("mirror.accept", read_id=out["read_id"])
    return out


def _agent(stack):
    """The MCP server the app launched: its writes are the assistant's."""
    return LiveClient(stack.session, timeout_s=5, client="audial-live/app")


def test_notes_edited_inside_a_clip(stack):
    ids = _set(stack)
    c = stack.client
    clip = stack.song.tracks[2].create_midi_clip(64.0, 16.0)
    clip.name = "Hook"
    clip.add_new_notes([MidiNoteSpecification(60, 0.0, 1.0), MidiNoteSpecification(64, 1.0, 1.0),
                        MidiNoteSpecification(67, 2.0, 1.0, velocity=90)])
    c.call("mirror.mark")
    e = [n for n in clip.get_notes_extended(0, 128, -1e6, 2e6) if n.pitch == 64]
    clip.remove_notes_by_id([n.note_id for n in e])  # the E goes
    for n in clip.get_notes_extended(0, 128, -1e6, 2e6):
        if n.pitch == 67:
            n.velocity = 120  # the G is changed
    clip.add_new_notes([MidiNoteSpecification(72, 3.0, 1.0), MidiNoteSpecification(48, 0.0, 4.0)])
    assert _changes(stack)["lines"] == [
        'Track %s "Lead": notes in clip "Hook" (bar 17): 2 added, 1 removed, 1 changed' % ids["Lead"]]


def test_device_knobs_on_and_off_and_inside_racks(stack):
    ids = _set(stack)
    c = stack.client
    eq = Device("EQ Eight", params=[DeviceParameter("Frequency 2", 0.5, display=lambda v: "%d Hz" % int(v * 1600))])
    inner = Device("Operator", params=[DeviceParameter("Filter Freq", 0.2, display=lambda v: "%d Hz" % int(v * 10000))])
    rack = Device("Instrument Rack", chains=[Chain("Lead Chain", [inner])])
    stack.song.tracks[1].devices.append(eq)
    stack.song.tracks[2].devices.append(rack)
    c.call("mirror.mark")
    eq.parameters[1].value = 0.75
    eq.parameters[0].value = 0.0  # Device On → off
    inner.parameters[1].value = 0.4
    assert _changes(stack)["lines"] == [
        'Track %s "Bass": EQ Eight turned off; EQ Eight: Frequency 2 800 Hz → 1200 Hz' % ids["Bass"],
        'Track %s "Lead": Instrument Rack > Lead Chain > Operator: Filter Freq 2000 Hz → 4000 Hz' % ids["Lead"],
    ]


def test_automation_added_removed_overridden_and_re_enabled(stack):
    ids = _set(stack)
    c = stack.client
    s = stack.song
    eq = Device("EQ Eight", params=[DeviceParameter("Gain 2", 0.5)])
    s.tracks[0].devices.append(eq)
    s.tracks[2].mixer_device.panning.automation_state = 1
    s.tracks[0].mixer_device.volume.automation_state = 2
    c.call("mirror.mark")
    s.tracks[1].mixer_device.volume.automation_state = 1  # added
    s.tracks[2].mixer_device.panning.automation_state = 0  # removed
    s.tracks[0].mixer_device.volume.automation_state = 1  # re-enabled
    eq.parameters[1].automation_state = 2  # overridden (it had none before: counts as added, then overridden)
    s.master_track.mixer_device.song_tempo.automation_state = 1
    lines = _changes(stack)["lines"]
    assert lines == [
        "Tempo automation added",
        'Track %s "Kick": volume automation re-enabled; EQ Eight: Gain 2 automation added (overridden by hand)' % ids["Kick"],
        'Track %s "Bass": volume automation added' % ids["Bass"],
        'Track %s "Lead": pan automation removed' % ids["Lead"],
    ]


def test_scenes_are_matched_by_id_so_an_inserted_scene_moves_no_clips(stack):
    ids = _set(stack)
    c = stack.client
    s = stack.song
    s.create_scene(-1)
    s.tracks[1].clip_slots[1].create_clip(4.0)
    s.tracks[1].clip_slots[1].clip.name = "Riff"
    c.call("mirror.mark")
    s.create_scene(0).name = "Intro"  # every scene (and its clips) moves down one
    s.create_scene(-1)  # an unnamed one at the end
    lines = _changes(stack)["lines"]
    assert lines == ['New scene "Intro" at index 0', "New scene at index %d" % (len(s.scenes) - 1)]
    assert not any(ids["Bass"] in ln for ln in lines)


def test_live_numbering_a_default_name_again_isnt_a_rename(stack):
    c = stack.client
    s = stack.song
    s.create_audio_track(-1).name = "1-Audio"
    s.create_audio_track(-1).name = "2-Audio"
    ret = s.create_return_track()
    ret.name = "A-Reverb"
    c.call("mirror.mark")
    s.tracks[0].name, s.tracks[1].name = "2-Audio", "3-Audio"  # a track went in above: Live renumbers
    ret.name = "B-Reverb"
    new = s.create_midi_track(0)
    new.name = "1-MIDI"
    lines = _changes(stack)["lines"]
    assert len(lines) == 1 and lines[0].startswith("New track #")


def test_another_sets_read_is_no_baseline(stack):
    _set(stack)
    c = stack.client
    c.call("mirror.mark")
    stack.song.set_data("audial.set_id", "other-set")
    out = _changes(stack)
    assert out["baseline"] is False and out["lines"] == []


def test_a_deleted_tracks_id_is_dropped_from_the_registry(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    stack.song.delete_track(2)  # Lead, by hand
    assert _changes(stack)["lines"] == ['Deleted track %s "Lead"' % ids["Lead"]]
    assert stack.core.ctx.reg.peek(int(ids["Lead"][1:])) is None  # a recycled Live object can't inherit it


def test_mirror_ops_are_reads_and_never_open_an_undo_turn(stack):
    from audial_live.remote_script.Audial.dispatch import READ_OPS
    assert {"mirror.mark", "mirror.changes", "mirror.accept", "mirror.turn_end"} <= READ_OPS


def test_edits_the_producer_makes_while_the_assistant_works_come_with_the_next_message(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")  # the producer sent a message; the assistant's turn starts
    agent = _agent(stack)
    agent.call("track.set", track=ids["Bass"], props={"mute": True})  # the assistant mutes Bass
    agent.call("track.create", kind="midi", name="Pad")  # and makes a track
    stack.song.tracks[0].solo = True  # meanwhile the producer solos Kick by hand
    stack.song.tempo = 128.0  # the song wasn't touched by the assistant either
    end = c.call("mirror.turn_end")
    assert end["during"] == ["Tempo 120 → 128 BPM", 'Track %s "Kick": soloed' % ids["Kick"]]
    out = c.call("mirror.changes", mark=False)
    assert out["lines"] == [] and out["during"] == end["during"]  # they go with the next message
    c.call("mirror.accept", read_id=out["read_id"])
    assert c.call("mirror.changes", mark=False)["during"] == []  # once


def test_a_write_that_resolved_nothing_counts_as_touching_everything(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    _agent(stack).call("lom.call", target="song", method="stop_all_clips", args=[0])  # resolves the song only
    _agent(stack).call("dev.config")  # a write op that names nothing
    stack.song.tracks[0].solo = True
    assert c.call("mirror.turn_end")["during"] == []
    assert ids  # (the producer's solo is folded in: never risk calling the assistant's change theirs)


# ---- the round-2 review's findings -------------------------------------------------------------------------------

def test_a_song_call_that_can_change_tracks_counts_as_touching_everything(stack):
    _set(stack)
    c = stack.client
    stack.song.create_scene(-1)
    c.call("mirror.mark")
    _agent(stack).call("lom.call", target="song", method="duplicate_scene", args=[0])  # copies every track's clip
    stack.song.tracks[0].solo = True
    assert c.call("mirror.turn_end")["during"] == []


def test_a_song_only_call_keeps_the_producers_edits(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    _agent(stack).call("lom.call", target="song", method="start_playing")
    stack.song.tracks[0].solo = True
    assert c.call("mirror.turn_end")["during"] == ['Track %s "Kick": soloed' % ids["Kick"]]


def test_a_nested_property_path_counts_as_touching_everything(stack):
    _set(stack)
    c = stack.client
    c.call("mirror.mark")
    _agent(stack).call("lom.set", target="song", props={"tracks[1].mute": True})  # the assistant's own mute
    assert c.call("mirror.turn_end")["during"] == []


def test_reads_dont_count_as_touches(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    a = _agent(stack)
    a.call("lom.get", target={"track": ids["Kick"]}, props=["name"])  # the assistant only reads Kick
    a.call("lom.get", target="song.tempo")  # and a value that isn't a Live object
    stack.song.tracks[0].solo = True  # the producer solos Kick
    assert c.call("mirror.turn_end")["during"] == ['Track %s "Kick": soloed' % ids["Kick"]]


def test_a_read_after_a_write_that_resolved_nothing_keeps_the_safety_net(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    a = _agent(stack)
    a.call("dev.config")  # a write that resolves nothing
    a.call("track.info", track=ids["Bass"])  # then a read
    stack.song.tracks[0].solo = True
    assert c.call("mirror.turn_end")["during"] == []


def test_live_context_mid_turn_leaves_out_the_assistants_own_writes(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    a = _agent(stack)
    a.call("track.set", track=ids["Bass"], props={"mute": True})
    stack.song.tracks[0].solo = True  # the producer
    assert a.call("mirror.changes", mark=False)["lines"] == ['Track %s "Kick": soloed' % ids["Kick"]]


def test_knobs_a_macro_or_modulator_drives_arent_hand_edits(stack):
    _set(stack)
    c = stack.client
    p = DeviceParameter("Frequency", 0.5)
    stack.song.tracks[1].devices.append(Device("Auto Filter", params=[p]))
    p.is_enabled = False  # mapped to a macro, or to an LFO
    stack.song.tracks[1].mixer_device.volume.is_enabled = False
    c.call("mirror.mark")
    p.value = 0.9
    stack.song.tracks[1].mixer_device.volume.value = 0.3
    assert _changes(stack)["lines"] == []


def test_a_read_past_its_budget_says_what_it_didnt_compare(stack, monkeypatch):
    from audial_live.remote_script.Audial import ops_mirror
    monkeypatch.setattr(ops_mirror, "MAX_NOTE_CLIPS", 1)
    monkeypatch.setattr(ops_mirror, "MAX_PARAMS", 2)
    _set(stack)
    c = stack.client
    for t in stack.song.tracks:
        t.create_midi_clip(0.0, 4.0)
    stack.song.tracks[0].devices.append(Device("EQ Eight", params=[DeviceParameter("Gain", 0.5)]))
    stack.song.tracks[1].devices.append(Device("Reverb", params=[DeviceParameter("Size", 0.5)]))
    c.call("mirror.mark")
    stack.song.tempo = 130.0
    lines = _changes(stack)["lines"]
    assert lines == ["Tempo 120 → 130 BPM", "Not compared in this big set: the notes of 2 MIDI clips and the knobs of "
                                             "1 device. Read them before editing them."]


def test_note_comparison_is_fast_on_dense_clips():
    import timeit

    from audial_live.remote_script.Audial.ops_mirror import _note_diff
    old = tuple((60 + i % 24, i * 0.25, 0.25, 100, False) for i in range(5000))
    new = tuple((p + 1, s, d, v, m) for p, s, d, v, m in old)  # transposed up a semitone by hand
    # The fastest of a few runs, so a busy CI runner's pause isn't counted (a comparison note by note would take seconds).
    assert min(timeit.repeat(lambda: _note_diff(old, new), number=1, repeat=5)) < 0.05
    assert _note_diff(old, new) == "5000 added, 5000 removed"


def test_an_undo_from_history_keeps_what_the_producer_changed_before_it(stack):
    """Before an undo changes the set, what the producer changed since the baseline is kept to be said (hold); after
    it, the set as the undo left it is the baseline (keep), so what it put back isn't taken for the producer's edit
    and nothing already kept is lost."""
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    agent = _agent(stack)
    agent.call("track.set", track=ids["Bass"], props={"mute": True})  # the assistant's reply mutes Bass
    stack.song.tracks[0].solo = True  # meanwhile the producer solos Kick
    assert c.call("mirror.turn_end")["during"] == ['Track %s "Kick": soloed' % ids["Kick"]]
    stack.song.tempo = 128.0  # between replies the producer changes the tempo
    c.call("mirror.mark", hold=True)  # History's Undo is about to unmute Bass
    stack.song.tracks[1].mute = False
    c.call("mirror.mark", keep=True)
    out = c.call("mirror.changes", mark=False)
    assert out["during"] == ['Track %s "Kick": soloed' % ids["Kick"]]
    assert out["lines"] == ["Tempo 120 → 128 BPM"]  # and not the undo's unmute
    c.call("mirror.accept", read_id=out["read_id"])
    again = c.call("mirror.changes", mark=False)
    assert again["lines"] == [] and again["during"] == []  # said once


def test_an_undo_while_the_assistant_works_keeps_the_producers_edits_as_made_meanwhile(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    agent = _agent(stack)
    agent.call("track.set", track=ids["Bass"], props={"mute": True})  # the assistant's own write: not reported
    stack.song.tracks[0].solo = True  # the producer, mid-reply
    c.call("mirror.mark", hold=True)  # an undo from History, mid-reply, changes Lead
    stack.song.tracks[2].arm = True
    c.call("mirror.mark", keep=True)
    stack.song.tempo = 128.0  # and the producer again, after it
    end = c.call("mirror.turn_end")
    assert end["during"] == ['Track %s "Kick": soloed' % ids["Kick"], "Tempo 120 → 128 BPM"]
    out = c.call("mirror.changes", mark=False)
    assert out["lines"] == [] and out["during"] == end["during"]


def test_a_plain_mark_still_starts_from_nothing(stack):
    _set(stack)
    c = stack.client
    c.call("mirror.mark")
    stack.song.tempo = 128.0
    c.call("mirror.mark", hold=True)
    c.call("mirror.mark")  # a new chat
    out = c.call("mirror.changes", mark=False)
    assert out["lines"] == [] and out["during"] == []
