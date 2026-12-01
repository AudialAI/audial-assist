"""The set mirror: mirror.mark keeps a read of the set; mirror.changes reads it again and says, in short lines, what
the producer changed by hand since (by track id), then keeps the new read."""
from fake_live import CuePoint, Device


def _set(stack):
    s = stack.song
    for name in ("Kick", "Bass", "Lead"):
        s.create_midi_track(-1).name = name
    return {t["name"]: "#%d" % t["ref"] for t in stack.client.call("set.snapshot")["tracks"]}


def _changes(stack):
    return stack.client.call("mirror.changes")


def test_no_baseline_yet_reports_nothing_and_keeps_one(stack):
    _set(stack)
    first = _changes(stack)
    assert first["baseline"] is False and first["lines"] == []
    stack.song.tempo = 124.0
    assert _changes(stack)["lines"] == ["Tempo 120 → 124 BPM"]


def test_nothing_changed_reports_nothing_and_keeps_the_version(stack):
    _set(stack)
    v = stack.client.call("mirror.mark")["version"]
    out = _changes(stack)
    assert out["baseline"] is True and out["lines"] == [] and out["version"] == v


def test_song_settings(stack):
    _set(stack)
    stack.client.call("mirror.mark")
    s = stack.song
    s.tempo, s.signature_numerator = 124.0, 3
    s.root_note, s.scale_name = 2, "Minor"
    s.loop, s.loop_start, s.loop_length = True, 24.0, 24.0
    assert _changes(stack)["lines"] == ["Tempo 120 → 124 BPM", "Time signature 4/4 → 3/4", "Key C Major → D Minor",
                                        "Loop on, bars 9–17"]


def test_track_added_deleted_renamed_and_toggled(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    s = stack.song
    s.tracks[1].name = "Sub"
    s.tracks[1].mute = True
    s.tracks[0].solo = True
    s.delete_track(2)  # Lead
    pad = s.create_midi_track(0)
    pad.name = "Pad"
    pad_id = "#%d" % c.call("set.snapshot")["tracks"][0]["ref"]
    lines = _changes(stack)["lines"]
    assert lines == [
        'New track %s "Pad" (MIDI) at index 0' % pad_id,
        'Deleted track %s "Lead"' % ids["Lead"],
        'Track %s "Kick": soloed' % ids["Kick"],
        'Track %s "Sub": renamed from "Bass"; muted' % ids["Bass"],
    ]


def test_mixer_devices_and_moves(stack):
    ids = _set(stack)
    c = stack.client
    c.call("mirror.mark")
    s = stack.song
    s.tracks[1].mixer_device.volume.value = 0.5
    s.tracks[1].mixer_device.panning.value = -0.5
    s.tracks[2].devices.append(Device("EQ Eight"))
    kick = s.tracks.pop(0)  # Kick moves to the end; Bass and Lead keep their order
    s.tracks.append(kick)
    lines = _changes(stack)["lines"]  # tracks in their new order: Bass, Lead, Kick
    assert lines[0].startswith('Track %s "Bass": volume ' % ids["Bass"]) and " → " in lines[0]
    assert lines[0].endswith("; pan C → 25L")
    assert lines[1] == 'Track %s "Lead": added EQ Eight' % ids["Lead"]
    assert lines[2] == 'Track %s "Kick": moved (now index 2)' % ids["Kick"]  # the one that moved, not the two it passed


def test_group_membership(stack):
    ids = _set(stack)
    c = stack.client
    g = stack.song.create_group_for_test(0, "Drums")
    c.call("mirror.mark")
    stack.song.tracks[1].group_track = g  # Kick goes into Drums
    gid = "#%d" % c.call("set.snapshot")["tracks"][0]["ref"]
    assert _changes(stack)["lines"] == ['Track %s "Kick": moved into group %s "Drums"' % (ids["Kick"], gid)]


def test_arrangement_clips_added_removed_moved_and_resized(stack):
    ids = _set(stack)
    c = stack.client
    t = stack.song.tracks[2]  # Lead
    hook = t.create_midi_clip(64.0, 16.0)
    hook.name = "Hook"
    old = t.create_midi_clip(0.0, 8.0)
    old.name = "Old"
    tail = t.create_midi_clip(128.0, 8.0)
    tail.name = "Tail"
    c.call("mirror.mark")
    hook.start_time = 128.0 + 32.0  # bar 17 → bar 41
    t.delete_clip(old)
    tail.end_marker = tail.loop_end = 16.0  # 2 bars → 4 bars
    fill = t.create_midi_clip(32.0, 4.0)
    fill.name = "Fill"
    assert _changes(stack)["lines"] == [
        'Track %s "Lead": new clip "Fill" at bar 9 (1 bar); removed clip "Old" (was at bar 1); clip "Hook" moved from '
        'bar 17 to bar 41; clip "Tail" at bar 33 resized to 4 bars' % ids["Lead"]]


def test_session_clips(stack):
    ids = _set(stack)
    c = stack.client
    stack.song.create_scene(-1)
    stack.song.create_scene(-1)
    t = stack.song.tracks[1]
    t.clip_slots[0].create_clip(4.0)
    t.clip_slots[0].clip.name = "A"
    c.call("mirror.mark")
    t.clip_slots[0].clip.name = "B"
    t.clip_slots[1].create_clip(4.0)
    t.clip_slots[1].clip.name = "Riff"
    assert _changes(stack)["lines"] == [
        'Track %s "Bass": clip in slot index 0 renamed from "A" to "B"; new clip "Riff" in slot index 1' % ids["Bass"]]


def test_returns_master_scenes_and_locators(stack):
    _set(stack)
    c = stack.client
    s = stack.song
    s.create_scene(-1).name = "Verse"
    s.cue_points.append(CuePoint("Drop", 64.0))
    c.call("mirror.mark")
    ret = s.create_return_track()
    s.master_track.devices.append(Device("Limiter"))
    verse = len(s.scenes) - 1
    s.scenes[verse].name = "Chorus"
    s.cue_points[0].time = 96.0
    s.cue_points.append(CuePoint("Outro", 192.0))
    ret_id = "#%d" % c.call("set.snapshot")["returns"][0]["ref"]
    assert _changes(stack)["lines"] == [
        'New return track %s "%s"' % (ret_id, ret.name),
        "Master: added Limiter",
        'Scene index %d renamed from "Verse" to "Chorus"' % verse,
        'Locator "Drop" moved from bar 17 to bar 25',
        'New locator "Outro" at bar 49',
    ]


def test_at_most_20_lines(stack):
    c = stack.client
    c.call("mirror.mark")
    for i in range(30):
        stack.song.create_midi_track(-1).name = "T%d" % i
    out = _changes(stack)
    assert len(out["lines"]) == 20 and out["count"] == 30
    assert out["lines"][-1] == "…and 11 more changes: call get_set for the whole set."


def test_each_change_raises_the_version_and_the_new_read_becomes_the_baseline(stack):
    _set(stack)
    c = stack.client
    v = c.call("mirror.mark")["version"]
    stack.song.tempo = 130.0
    out = _changes(stack)
    assert out["version"] == v + 1
    assert _changes(stack)["lines"] == []  # already reported


def test_mark_false_reads_without_moving_the_baseline(stack):
    _set(stack)
    c = stack.client
    c.call("mirror.mark")
    stack.song.tempo = 130.0
    assert c.call("mirror.changes", mark=False)["lines"] == ["Tempo 120 → 130 BPM"]
    assert _changes(stack)["lines"] == ["Tempo 120 → 130 BPM"]


def test_ids_start_somewhere_new_in_each_registry(stack):
    """After Live restarts (a new registry), an old id must not quietly name some other track."""
    from audial_live.remote_script.Audial.lom import Registry
    starts = {Registry()._next for _ in range(200)}
    assert len(starts) > 150 and all(n > 10000 for n in starts)  # nearly a thousand places to start


def test_a_read_the_app_didnt_use_leaves_the_baseline(stack):
    """Too slow to wait for, or the message was stopped: the same changes come again with the next message."""
    _set(stack)
    c = stack.client
    c.call("mirror.mark")
    stack.song.tempo = 124.0
    first = c.call("mirror.changes", mark=False)
    assert first["lines"] == ["Tempo 120 → 124 BPM"] and "read_id" in first
    again = c.call("mirror.changes", mark=False)
    assert again["lines"] == ["Tempo 120 → 124 BPM"]
    assert c.call("mirror.accept", read_id=again["read_id"])["accepted"] is True
    assert c.call("mirror.changes", mark=False)["lines"] == []


def test_an_accept_after_a_newer_mark_is_ignored(stack):
    _set(stack)
    c = stack.client
    c.call("mirror.mark")
    stack.song.tempo = 124.0
    r = c.call("mirror.changes", mark=False)
    c.call("mirror.mark")  # the assistant's turn ended meanwhile
    stack.song.tempo = 126.0
    assert c.call("mirror.accept", read_id=r["read_id"])["accepted"] is False
    assert c.call("mirror.changes", mark=False)["lines"] == ["Tempo 124 → 126 BPM"]


def test_the_first_accepted_read_becomes_the_baseline(stack):
    _set(stack)
    c = stack.client
    r = c.call("mirror.changes", mark=False)
    assert r["baseline"] is False and r["lines"] == []
    assert c.call("mirror.accept", read_id=r["read_id"])["accepted"] is True
    stack.song.tempo = 124.0
    assert c.call("mirror.changes", mark=False)["lines"] == ["Tempo 120 → 124 BPM"]


def test_automation_playing_isnt_reported_as_a_hand_edit(stack):
    ids = _set(stack)
    c = stack.client
    s = stack.song
    s.tracks[1].mixer_device.volume.automation_state = 1
    s.tracks[1].mixer_device.panning.automation_state = 1
    s.master_track.mixer_device.volume.automation_state = 1
    s.master_track.mixer_device.song_tempo.automation_state = 1
    c.call("mirror.mark")
    s.tracks[1].mixer_device.volume.value = 0.5  # the song played: automation moved these
    s.tracks[1].mixer_device.panning.value = 0.5
    s.master_track.mixer_device.volume.value = 0.5
    s.tempo = 128.0
    s.tracks[1].mute = True  # a real hand edit
    assert _changes(stack)["lines"] == ['Track %s "Bass": muted' % ids["Bass"]]
