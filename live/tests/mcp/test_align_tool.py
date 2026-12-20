"""align_midi_to_audio end to end: MCP server → client → socket → Core → fake Live, on a synthetic drum stem (a WAV
under tmp_path) and sloppy MIDI made from it (±30 ms, wrong lengths)."""
import asyncio
import json
import sys
from pathlib import Path

import numpy as np
import pytest
from fake_live import Chain, Device, DrumPad, MidiNoteSpecification

from audial_live import server as srv
from audial_live.align import pipeline
from audial_live.live import Live
from audial_live.midi_io import read_midi
from audial_live.tools import align as tool_align

sys.path.insert(0, str(Path(__file__).parent.parent / "align"))
import synth_audio as S  # noqa: E402

BPM = 120.0
SPB = 60.0 / BPM
TOOL = "align_midi_to_audio"


@pytest.fixture
def tool(stack, monkeypatch, tmp_path):
    monkeypatch.setattr(srv, "_live", Live(stack.session))
    monkeypatch.chdir(tmp_path)  # the server's working folder (the set's folder when run from the app)
    monkeypatch.setattr(tool_align, "BACKUP_HOME", tmp_path / "home" / "MIDI backups")

    def call(_tool=TOOL, **args):
        res = asyncio.run(srv.mcp.call_tool(_tool, args))
        if res.is_error:
            raise AssertionError(res.content[0].text)
        sc = res.structured_content
        if sc is not None:
            return sc.get("result", sc) if isinstance(sc, dict) and set(sc) == {"result"} else sc
        return json.loads(res.content[0].text)

    def fails(_tool=TOOL, **args):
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


@pytest.fixture(scope="module")
def kit(tmp_path_factory):
    d = tmp_path_factory.mktemp("kit")
    x, ev = S.kit(20.0, seed=5)
    return S.write(d / "drums.wav", x), [(t, p, 0.1) for t, p, _ in ev]


def _set(stack, wav, events, *, midi_track="Drum Manual", audio_track="Drum Stem", audio_at=0.0, midi_at=0.0,
         midi_len=40.0, unwarped=False, seed=6, displace=0.0):
    """An audio track with the stem at beat audio_at, and below it a MIDI track whose arrangement clip (at midi_at)
    holds sloppy MIDI made from the stem, its notes `displace` s later than the attacks. Returns (audio track index,
    MIDI track index, MIDI clip, truth: note id → the attack's song beat)."""
    s = stack.song
    a = s.create_audio_track(-1)
    a.name = audio_track
    c = a.create_audio_clip(wav, audio_at)
    if unwarped:
        secs = c.sample_length / c.sample_rate
        c.warping = False
        c.looping = False
        c.end_marker = c.loop_end = secs
    m = s.create_midi_track(-1)
    m.name = midi_track
    mc = m.create_midi_clip(midi_at, midi_len)
    mc.name = midi_track + " clip"
    mc.looping = False
    notes = S.midi(events, seed=seed, offset=audio_at * SPB + displace)
    keep = [(n, e) for n, e in zip(notes, events) if midi_at <= n.beat < midi_at + midi_len]
    ids = mc.add_new_notes([MidiNoteSpecification(n.pitch, n.beat - midi_at, n.dur_beats, int(n.velocity))
                            for n, _ in keep])
    truth = {i: audio_at + e[0] / SPB for i, (_, e) in zip(ids, keep)}
    return list(s.tracks).index(a), list(s.tracks).index(m), mc, truth


def _state(mc):
    return sorted((n.note_id, n.pitch, n.velocity, n.start_time, n.duration) for n in mc._notes)


def test_aligns_in_place_and_keeps_ids(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, truth = _set(stack, wav, ev)
    before = _state(mc)
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    p = out["parts"][0]
    assert out["changed"] and p["kind"] == "drums" and "Drum Manual" in p["kind_reason"]
    assert p["method"] == "onset" and p["why"] and p["confidence"] in ("high", "medium")
    assert p["moved"] + p["kept"] == len(before) and p["moved"] > 0.9 * len(before)
    assert 0 < p["median_ms"] <= p["max_ms"] < 60 and p["lengths_changed"] > 0
    assert p["clip"] == "Drum Manual clip" and p["audio"] == "Drum Stem: drums.wav"
    after = _state(mc)
    # same notes, same ids, same pitch and velocity: only starts and lengths changed, in place
    assert [r[:3] for r in after] == [r[:3] for r in before] and mc in stack.song.tracks[mi].arrangement_clips
    err = np.array([(n.start_time - truth[n.note_id]) * SPB for n in mc._notes])
    assert np.median(np.abs(err)) < 0.003
    assert np.median(np.abs([(r[3] - truth[r[0]]) * SPB for r in before])) > 0.008  # it was sloppy before
    assert all(n.duration > 0 for n in mc._notes)


def test_unwarped_audio_later_in_the_song(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, truth = _set(stack, wav, ev, audio_at=8.0, midi_at=8.0, unwarped=True)
    out = tool(midi_clip={"track": "#%d" % srv._live.call("find", target={"track": mi})["$obj"], "bar": 3},
               audio_track=stack.song.tracks[ai].name)
    assert out["parts"][0]["method"] == "onset"
    err = np.array([(8.0 + n.start_time - truth[n.note_id]) * SPB for n in mc._notes])
    assert np.median(np.abs(err)) < 0.003


def test_clip_named_by_track_and_start_beat(tool, stack, kit):
    """The picker's request names the clip by its track's id and its start beat to 3 decimals: {"track": "#id",
    "beat": b} finds the clip that starts within that rounding, also when the clip before it ends right there (the
    clip "under" a rounded-down beat would be that one); any other beat finds the clip playing there."""
    wav, ev = kit
    start = 8.12345
    ai, mi, mc, truth = _set(stack, wav, ev, audio_at=8.0, midi_at=start, midi_len=36.0)
    before = stack.song.tracks[mi].create_midi_clip(0.0, start)  # ends where the aligned clip starts
    before.name, before.looping = "Intro", False
    before_state = _state(before)
    ref = "#%d" % srv._live.call("find", target={"track": mi})["$obj"]
    for beat in (8.123, 8.124):
        p = tool(midi_clip={"track": ref, "beat": beat}, audio_track=stack.song.tracks[ai].name, dry_run=True)["parts"][0]
        assert p["clip"] == "Drum Manual clip" and p["method"] == "onset", beat
    p = tool(midi_clip={"track": ref, "beat": 20}, audio_track=ai, dry_run=True)["parts"][0]
    assert p["clip"] == "Drum Manual clip"  # plays at beat 20
    out = tool(midi_clip={"track": ref, "beat": 8.123}, audio_track=ai)
    assert out["changed"] and _state(before) == before_state
    err = np.array([(start + n.start_time - truth[n.note_id]) * SPB for n in mc._notes])
    assert np.median(np.abs(err)) < 0.003


def test_backup_written_first(tool, stack, kit, tmp_path, monkeypatch):
    wav, ev = kit
    (tmp_path / "exports").mkdir()
    ai, mi, mc, _ = _set(stack, wav, ev)
    before = _state(mc)
    seen = []
    L, batch = srv._live, srv._live.batch

    def spy(steps, **kw):
        if any(s["op"] == "notes.modify" for s in steps):
            seen.append([p.name for p in (tmp_path / "exports" / "backups").glob("*.mid")])
        return batch(steps, **kw)

    monkeypatch.setattr(L, "batch", spy)
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    bk = Path(out["backup"])
    assert bk.parent == tmp_path / "exports" / "backups" and bk.name.startswith("Drum Manual clip 20")
    assert seen == [[bk.name]]  # the backup existed when the notes changed, and nothing else was written
    mf = read_midi(bk)
    got = sorted((n["pitch"], round(n["start"] * 960)) for n in mf.tracks[0].notes)
    assert got == sorted((r[1], round(r[3] * 960)) for r in before) and mf.first_bpm == pytest.approx(BPM)
    # without ./exports: the user's Documents folder
    monkeypatch.chdir(tmp_path / "exports")
    ai2, mi2, _mc2, _ = _set(stack, wav, ev, midi_track="Kit Manual", audio_track="Kit Stem")
    out = tool(midi_clip={"track": mi2, "arrangement": 0}, audio_track=ai2)
    assert Path(out["backup"]).parent == tool_align.BACKUP_HOME and Path(out["backup"]).is_file()


def test_refuses_session_clip(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev)
    stack.song.tracks[mi].clip_slots[0].create_clip(4.0)
    assert "Session View" in tool.fails(midi_clip={"track": mi, "slot": 0}, audio_track=ai)
    ref = srv._live.call("find", target={"clip": {"track": mi, "slot": 0}})["$obj"]
    assert "Session View" in tool.fails(midi_clip={"$obj": ref}, audio_track=ai)


def test_refuses_tempo_automation(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev)
    before = _state(mc)
    stack.song.master_track.mixer_device.song_tempo.automation_state = 1
    assert "tempo is automated" in tool.fails(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    assert _state(mc) == before


def test_refuses_looping_audio(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev)
    c = stack.song.tracks[ai].arrangement_clips[0]
    c.looping, c.loop_start, c.loop_end = True, 0.0, 8.0
    c._arrangement_end = 40.0  # the 8-beat loop plays five times under the MIDI
    msg = tool.fails(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    assert "audio clip on 'Drum Stem' loops" in msg
    c.looping, c._arrangement_end = False, None
    mc.looping, mc.loop_start, mc.loop_end, mc._arrangement_end = True, 0.0, 8.0, 40.0  # a looping MIDI clip
    assert "MIDI clip 'Drum Manual clip' loops" in tool.fails(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)


def test_refuses_not_midi_and_no_audio_under_it(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev)
    assert "not a MIDI clip" in tool.fails(midi_clip={"track": ai, "arrangement": 0}, audio_track=ai)
    assert "isn't an audio track" in tool.fails(midi_clip={"track": mi, "arrangement": 0}, audio_track=mi)
    far = stack.song.create_audio_track(-1)
    far.name = "Later"
    far.create_audio_clip(wav, 200.0)
    msg = tool.fails(midi_clip={"track": mi, "arrangement": 0}, audio_track="Later")
    assert "no audio clip on 'Later' under the MIDI clip" in msg and "bars 1–11" in msg


def test_picks_largest_overlap(tool, stack, kit, tmp_path):
    wav, ev = kit
    rng = np.random.default_rng(3)
    noise = S.write(tmp_path / "noise.wav", (0.05 * rng.standard_normal(2 * S.SR44)).astype(np.float32))
    ai, mi, mc, truth = _set(stack, wav, ev, audio_at=4.0, midi_at=0.0, midi_len=44.0)
    stack.song.tracks[ai].create_audio_clip(noise, 0.0)  # 2 s = beats 0–4: overlaps the MIDI first, but least
    assert [c.file_path for c in stack.song.tracks[ai].arrangement_clips] == [noise, wav]
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    p = out["parts"][0]
    assert p["audio"] == "Drum Stem: drums.wav" and p["method"] == "onset"
    err = np.array([(n.start_time - truth[n.note_id]) * SPB for n in mc._notes])
    assert np.median(np.abs(err)) < 0.003


def _capture(monkeypatch):
    got = []
    real = pipeline.align_pairs

    def spy(pairs, **kw):
        got.extend(pairs)
        return real(pairs, **kw)

    monkeypatch.setattr(pipeline, "align_pairs", spy)
    return got


def test_drum_rack_means_drums(tool, stack, kit, monkeypatch):
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev, midi_track="Part 1", audio_track="Stem")
    rack = Device("Drum Rack", class_name="DrumGroupDevice",
                  pads=[DrumPad(36, "Kick 909", [Chain("Kick 909")]), DrumPad(38, "Snare", [Chain("Snare")]),
                        DrumPad(40, "Empty")])
    stack.song.tracks[mi].devices.append(rack)
    got = _capture(monkeypatch)
    p = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True)["parts"][0]
    assert p["kind"] == "drums" and "Drum Rack" in p["kind_reason"]
    assert got[0].has_drum_rack and got[0].pad_names == {36: "Kick 909", 38: "Snare"}  # pads with something on them
    assert [got[0].midi_track_name, got[0].audio_track_name, got[0].file_name] == ["Part 1", "Stem", "drums.wav"]
    notes = got[0].notes  # in song beats, in his midi_notes order
    assert [(n.beat, n.dur_beats, n.pitch) for n in notes] == sorted((n.beat, n.dur_beats, n.pitch) for n in notes)


def test_names_decide_kind(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev, midi_track="Bass Manual", audio_track="Stem")
    p = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True)["parts"][0]
    assert p["kind"] == "pitched" and "'Bass Manual clip' says pitched" in p["kind_reason"]
    ai, mi, mc, _ = _set(stack, wav, ev, midi_track="Part 2", audio_track="Kick Stem")
    p = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True)["parts"][0]
    assert p["kind"] == "drums" and "'Kick Stem' says drums" in p["kind_reason"]
    p = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True, kind="pitched")["parts"][0]
    assert p["kind"] == "pitched" and p["kind_reason"] == "you said so"


def test_edge_notes_held_and_flagged(tool, stack, kit):
    wav, ev = kit
    first, last = ev[0][0], ev[-1][0]
    start = (first + 0.012) / SPB  # the clip starts 12 ms after the first attack, and ends 10 ms before the last one
    length = (last - 0.010) / SPB - start
    ai, mi, mc, truth = _set(stack, wav, ev, midi_at=start, midi_len=length)
    # the first and last hits' notes sit just inside the clip's edges
    edge = [e for e in ev if e[0] in (first, last)]
    mc._notes = [n for n in mc._notes if truth[n.note_id] not in (first / SPB, last / SPB)]
    ids = mc.add_new_notes([MidiNoteSpecification(p, 0.0 if t == first else length - 0.004, 0.2, 100)
                            for t, p, _ in edge])
    truth.update({i: t / SPB for i, (t, _p, _L) in zip(ids, edge)})
    n_first, n_last = sum(e[0] == first for e in edge), sum(e[0] == last for e in edge)
    before = {n.note_id: n.start_time for n in mc._notes}
    dry = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True)["parts"][0]
    held = [f["message"] for f in dry["flags"] if f["code"] == "held_at_edge"]
    assert len(held) == 2 and all("would move" in m and "would be held" in m for m in held), held
    assert not any(w in f["message"] for f in dry["flags"] for w in ("were held", "was held", "were left", "was changed"))
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    p = out["parts"][0]
    assert p["method"] == "onset" and (p["moved"], p["max_ms"]) == (dry["would_move"], dry["max_ms"])
    assert dry["moved"] == 0 and dry["lengths_changed"] == 0  # a dry run proposes; it moves nothing
    moves = [abs(n.start_time - before[n.note_id]) * SPB * 1000 for n in mc._notes]  # where the notes ended up
    moved = [m for m in moves if m >= 0.1]
    assert p["moved"] == len(moved) and p["max_ms"] == pytest.approx(max(moved), abs=0.051)
    assert p["median_ms"] == pytest.approx(float(np.median(moved)), abs=0.051)
    msgs = [f["message"] for f in out["parts"][0]["flags"] if f["code"] == "held_at_edge"]
    assert any(m.startswith(f"{n_first} note") and "before the clip's start" in m for m in msgs), msgs
    assert any(m.startswith(f"{n_last} note") and "after the clip's end" in m for m in msgs), msgs
    for n in mc._notes:
        assert 0.0 <= n.start_time < length
        if n.note_id in ids and truth[n.note_id] == first / SPB:
            assert n.start_time == 0.0
        if n.note_id in ids and truth[n.note_id] == last / SPB:
            assert n.start_time == pytest.approx(length - tool_align.EDGE_BEATS)


def test_reports_the_basis(tool, stack, kit, monkeypatch):
    """Each part says where the note-by-note pass started (basis), the share of its notes already on an attack (its
    position's check, placement_on_attack) and whether the song map was implausible. The placement z against wrong
    offsets gates nothing and misleads (it stays in the pipeline's stats only). With the song map failing, a clip
    that sits on its audio is aligned from where it is (basis "identity", flag own_placement)."""
    wav, ev = kit
    ai, mi, mc, truth = _set(stack, wav, ev)
    p = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True)["parts"][0]
    assert p["basis"] == "identity" and p["map_implausible"] is False  # in place: a tie, the clip's own kept
    assert p["placement_on_attack"] >= 0.9
    assert not [k for k in p if "_z" in k], p
    real = pipeline.fit.fit_song

    def failing(parts, *a, **k):
        m = real(parts, *a, **k)
        for q in m.parts:
            q.update(verdict="fail", strength=3.0, beat_margin=1.0)
        return m

    monkeypatch.setattr(pipeline.fit, "fit_song", failing)
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    p = out["parts"][0]
    assert out["changed"] and p["method"] == "onset" and p["basis"] == "identity" and p["confidence"] == "medium"
    assert p["map_implausible"] is None  # a failed fit isn't checked for plausibility
    assert any(f["code"] == "own_placement" and "the alignment started from where it sits" in f["message"]
               for f in p["flags"])
    err = np.array([(n.start_time - truth[n.note_id]) * SPB for n in mc._notes])
    assert np.median(np.abs(err)) < 0.003


def test_dry_run_words_the_pipelines_hold_texts():
    """A dry run says what would happen, also for the pipeline's own texts of a part left as it was. The local-mode
    note (own_placement) is true whatever came of it: moved or left as it was, written, refused or a dry run."""
    for text in (pipeline.HOLD_TEXT, pipeline.LOOSE_TEXT, pipeline.NO_BETTER_TEXT):
        dry = tool_align._would(text, True)
        assert "would be" in dry and " was " not in dry.replace("as it was", ""), dry
    for text in (pipeline.OWN_FAILED, pipeline.OWN_OUTSIDE):
        for dry_run in (False, True):
            out = tool_align._would(text, dry_run)
            assert "the alignment started from where it sits" in out and "aligned" not in out, out
            assert " was " not in out and "moved" not in out, out


def test_dry_run_changes_nothing(tool, stack, kit, tmp_path):
    wav, ev = kit
    (tmp_path / "exports").mkdir()
    ai, mi, mc, _ = _set(stack, wav, ev)
    before = _state(mc)
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True)
    assert out["changed"] is False and out["backup"] is None
    assert out["parts"][0]["method"] == "onset" and out["parts"][0]["would_move"] > 0  # what it would do
    assert out["parts"][0]["moved"] == 0 and out["parts"][0]["kept"] == len(before)  # and what it did
    assert _state(mc) == before
    assert not list(tmp_path.rglob("*.mid"))


def test_several_pairs_fitted_together(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, truth = _set(stack, wav, ev)
    ai2, mi2, mc2, truth2 = _set(stack, wav, ev, midi_track="Kit Manual", audio_track="Kit Stem", seed=8)
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai,
               pairs=[{"midi_clip": {"track": mi2, "arrangement": 0}, "audio_track": ai2}])
    assert [p["clip"] for p in out["parts"]] == ["Drum Manual clip", "Kit Manual clip"]
    assert all(Path(p["backup"]).is_file() for p in out["parts"]) and out["backup"] == out["parts"][0]["backup"]
    for clip, tr in ((mc, truth), (mc2, truth2)):
        assert np.median(np.abs([(n.start_time - tr[n.note_id]) * SPB for n in clip._notes])) < 0.003
    assert "named twice" in tool.fails(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai,
                                       pairs=[{"midi_clip": {"track": mi, "arrangement": 0}, "audio_track": ai2}])


def test_missing_notes_are_reported(tool, stack, kit):
    """A note gone after the write, with no held or overlapping same-key neighbour: missing, not a merge."""
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev)
    n0 = len(mc._notes)
    real = mc.apply_note_modifications

    def dropping(vec):
        real(vec)
        mc._notes = mc._notes[:-1]

    mc.apply_note_modifications = dropping
    flags = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)["parts"][0]["flags"]
    msg = [f["message"] for f in flags if f["code"] == "notes_missing"]
    assert msg and msg[0].startswith("1 note of this clip is missing") and f"it has {n0 - 1} notes, it had {n0}" in msg[0]
    assert not any(f["code"] == "notes_merged" for f in flags)


def test_live_merge_is_reported(tool, stack, kit, monkeypatch):
    """A length that runs over the next note on its key (his FIXBIAS lengths can), and Live joins the two: merged."""
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev)
    n0 = len(mc._notes)
    real = pipeline.align_pairs

    def overlapping(pairs, **kw):
        res = real(pairs, **kw)
        notes = {n.id: n for n in pairs[0].notes}
        placed = sorted((q for q in res[0].placed if q.how != "kept"), key=lambda q: q.beat)
        for a in placed:
            b = next((q for q in placed if q.beat > a.beat and notes[q.id].pitch == notes[a.id].pitch), None)
            if b is not None:
                a.dur_beats = b.beat - a.beat + 0.1  # runs 50 ms into the next hit on its key
                return res
        raise AssertionError("no same-key pair")

    def merging(vec, _real=mc.apply_note_modifications):  # Live joins a note into the one before it on its key
        _real(vec)
        keep, last = [], {}
        for n in sorted(mc._notes, key=lambda n: n.start_time):
            prev = last.get(n.pitch)
            if prev is not None and prev.start_time + prev.duration > n.start_time + 1e-9:
                continue
            keep.append(n)
            last[n.pitch] = n
        mc._notes = keep

    monkeypatch.setattr(pipeline, "align_pairs", overlapping)
    mc.apply_note_modifications = merging
    flags = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)["parts"][0]["flags"]
    msg = [f["message"] for f in flags if f["code"] == "notes_merged"]
    assert msg and msg[0].startswith("Live joined 1 note") and f"has {n0 - 1} notes, it had {n0}" in msg[0]


def test_unverified_mp3_is_flagged(tool, stack, kit, tmp_path):
    import soundfile as sf
    wav, ev = kit
    x, sr = sf.read(wav)
    mp3 = tmp_path / "drums 48k.mp3"
    sf.write(mp3, x[::1], 48000, format="MP3", subtype="MPEG_LAYER_III")  # 48 kHz MPEG-1: not the verified kind
    ai, mi, mc, _ = _set(stack, str(mp3), [(t * 44100 / 48000, p, L) for t, p, L in ev])
    p = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True)["parts"][0]
    assert {"code": "mp3_unverified", "message": tool_align.UNVERIFIED_MP3} in p["flags"]


def test_warped_mp3_lands_on_the_attacks(tool, stack, kit, tmp_path):
    """Review Focus 4, end to end: an MP3 (Live plays it 2,257 samples later than it decodes) on a warped clip at beat
    4 whose markers change the tempo twice (0.55, 0.5, 0.4 s per beat). MIDI made in place in Live — each attack's song
    beat through the markers from its Live time (file time + pad), ±0.06 beats — comes back on the attacks."""
    import soundfile as sf
    wav, ev = kit
    x, _sr = sf.read(wav)
    mp3 = tmp_path / "drums.mp3"
    sf.write(mp3, x, 44100, format="MP3", subtype="MPEG_LAYER_III")  # 44.1 kHz MPEG-1 + LAME header, 22 s
    pad = 2257 / 44100
    beats, secs = [0.0, 8.0, 24.0, 48.0], [0.0, 4.4, 12.4, 22.0]  # clip beat ↔ Live seconds of the file
    s = stack.song
    a = s.create_audio_track(-1)
    a.name = "Drum Stem"
    c = a.create_audio_clip(str(mp3), 4.0)
    c._warp_markers = list(zip(beats, secs))
    c.end_marker = c.loop_end = 44.0
    m = s.create_midi_track(-1)
    m.name = "Drum Manual"
    mc = m.create_midi_clip(4.0, 44.0)
    mc.looping = False
    rng = np.random.default_rng(4)
    at = [(p, 4.0 + float(np.interp(t + pad, secs, beats))) for t, p, _ in ev]  # the attacks' song beats
    at = [(p, b) for p, b in at if b < 4.0 + 44.0 - 0.1]
    ids = mc.add_new_notes([MidiNoteSpecification(p, b - 4.0 + rng.uniform(-0.06, 0.06), 0.2, 100) for p, b in at])
    truth = dict(zip(ids, (b for _p, b in at)))

    def spb(b):  # seconds per beat at song beat b (the markers' local slope)
        cb = b - 4.0
        return float(np.interp(cb + 1e-3, beats, secs) - np.interp(cb, beats, secs)) / 1e-3

    before = np.array([(4.0 + n.start_time - truth[n.note_id]) * spb(truth[n.note_id]) for n in mc._notes])
    out = tool(midi_clip={"track": list(s.tracks).index(m), "arrangement": 0}, audio_track="Drum Stem")
    p = out["parts"][0]
    assert p["method"] == "onset" and p["audio"] == "Drum Stem: drums.mp3"
    # the header Live's 2,257 was measured on, but 22 s is outside the lengths it was measured on (0.1 s files with
    # this header measured 2,833): the tool uses 2,257 and says it isn't verified
    assert any(f["code"] == "mp3_unverified" for f in p["flags"])
    err = np.array([(4.0 + n.start_time - truth[n.note_id]) * spb(truth[n.note_id]) for n in mc._notes])
    assert np.median(np.abs(before)) > 0.010 and np.median(np.abs(err)) < 0.003
    assert abs(np.median(err)) < 0.002  # no pad (51 ms) or marker error left over


def test_start_marker_both_directions(tool, stack, kit, monkeypatch):
    """A MIDI clip at beat 8 whose start marker is at clip beat 3: notes go in at song beat 8 + (start − 3) and come
    back in clip time; a note before the marker doesn't play, so it is left alone."""
    wav, ev = kit
    ai, mi, mc, truth = _set(stack, wav, ev, audio_at=8.0, midi_at=8.0, midi_len=36.0)
    for n in mc._notes:
        n.start_time += 3.0
    mc.start_marker, mc.end_marker, mc.loop_start, mc.loop_end = 3.0, 39.0, 3.0, 39.0
    hidden = mc.add_new_notes([MidiNoteSpecification(50, 1.0, 0.5, 90)])[0]
    got = _capture(monkeypatch)
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    p = out["parts"][0]
    beats = {n.id: n.beat for n in got[0].notes}
    assert hidden not in beats and len(beats) == len(truth)
    assert np.median(np.abs([(beats[i] - truth[i]) * SPB for i in truth])) > 0.008  # sloppy, in song beats
    err = [(8.0 + n.start_time - 3.0 - truth[n.note_id]) * SPB for n in mc._notes if n.note_id in truth]
    assert np.median(np.abs(err)) < 0.003 and p["method"] == "onset"
    assert next(n for n in mc._notes if n.note_id == hidden).start_time == 1.0
    assert any(f["code"] == "outside_clip" and f["message"].startswith("1 note") for f in p["flags"])


def test_looping_clip_that_doesnt_wrap(tool, stack, kit, tmp_path):
    """A looping MIDI clip that plays from its start marker (2) before its loop start (4) and never wraps: notes in
    2–4 are aligned too, and the backup holds them."""
    wav, ev = kit
    (tmp_path / "exports").mkdir()
    ai, mi, mc, truth = _set(stack, wav, ev, midi_len=36.0)
    for n in mc._notes:
        n.start_time += 2.0
    mc.looping, mc.start_marker, mc.loop_start, mc.loop_end = True, 2.0, 4.0, 40.0  # 36 beats in the arrangement
    assert mc.end_time == 36.0
    before = sorted((n.pitch, round((n.start_time - 2.0) * 960)) for n in mc._notes)
    early = [n.note_id for n in mc._notes if n.start_time < 4.0]
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    err = {n.note_id: (n.start_time - 2.0 - truth[n.note_id]) * SPB for n in mc._notes}
    assert np.median(np.abs(list(err.values()))) < 0.003 and np.median(np.abs([err[i] for i in early])) < 0.003
    mf = read_midi(out["backup"])  # from the start marker: every note the tool could change
    assert sorted((n["pitch"], round(n["start"] * 960)) for n in mf.tracks[0].notes) == before
    # loop start before the start marker: the backup starts at the loop start
    r = tool_align._Read(0, dict(looping=True, start_marker=6.0, loop_start=0.0, name="x"), "", False, {},
                         [{"id": 1, "pitch": 60, "start": 0.5, "duration": 1.0, "velocity": 100}], [], "", {}, None,
                         "", False, None)
    mf = read_midi(tool_align._backup(r, tmp_path / "b.mid", BPM, (4, 4)))
    assert [n["start"] for n in mf.tracks[0].notes] == [0.5]


@pytest.fixture(scope="module")
def kit40(tmp_path_factory):
    """A 40 s random kit on which the map's verdict is "check" wherever its MIDI sits."""
    d = tmp_path_factory.mktemp("kit40")
    x, ev = S.kit(40.0, seed=11)
    return S.write(d / "kit40.wav", x), [(t, p, 0.1) for t, p, _ in ev]


def test_far_off_midi_is_left_alone(tool, stack, kit40, tmp_path):
    """MIDI dragged 1, 2 or 10 s late (with its clip) from the audio it was made from, under a fit that is only fair
    (verdict check): nothing changes, nothing is backed up, and the report says how far off it sits and what to do."""
    wav, ev = kit40
    (tmp_path / "exports").mkdir()
    for k, off in enumerate((1.0, 2.0, 10.0)):
        ai, mi, mc, _ = _set(stack, wav, ev, midi_track=f"Drums {k}", audio_track=f"Stem {k}", midi_at=off / SPB,
                             midi_len=80.0, displace=off)
        before = _state(mc)
        out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
        p = out["parts"][0]
        assert out["changed"] is False and out["backup"] is None and _state(mc) == before, off
        assert p["method"] == "original" and p["confidence"] == "medium" and p["moved"] == 0, off
        assert f"the MIDI sits about {round(off / SPB * 4) / 4:g} beats after where the audio plays it" in p["why"], p["why"]
        assert "nothing was changed: move the clip there, then align again" in p["why"]
        assert any(f["code"] == "far_off" for f in p["flags"]) and "refused" not in p
    assert not list((tmp_path / "exports").rglob("*.mid"))


def _repeating(tmp_path):
    """A 2-bar pattern (4 s at 120 BPM) played 9 times from 0.5 s: (wav, [(t, pitch, 0.1)])."""
    x1, ev1 = S.kit(4.5, seed=21, start=0.5)
    pat = x1[int(0.5 * S.SR44):int(4.5 * S.SR44)]
    x = np.concatenate([np.zeros(int(0.5 * S.SR44), np.float32)] + [pat] * 9)
    return S.write(tmp_path / "loop.wav", x), [(t + 4.0 * k, q, 0.1) for k in range(9) for t, q, _ in ev1 if t < 4.5]


def test_far_off_midi_under_a_confident_fit_is_refused(tool, stack, tmp_path):
    """Repeating material, the MIDI dragged a bar late with its clip: the map is confident (verdict OK) and would move
    every note 4 beats back, piling notes at the clip's start. The part is refused: nothing is written or backed up,
    and the report gives what it would have done and says to move or extend the clip first."""
    wav, ev = _repeating(tmp_path)
    (tmp_path / "exports").mkdir()
    ai, mi, mc, _ = _set(stack, wav, ev, midi_at=4.0, midi_len=72.0, displace=2.0)
    before = _state(mc)
    dry = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai, dry_run=True)["parts"][0]
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    p = out["parts"][0]
    assert p["confidence"] == "high" and p["method"] != "original"
    assert out["changed"] is False and out["backup"] is None and _state(mc) == before
    assert not list((tmp_path / "exports").rglob("*.mid"))
    assert p["refused"].startswith("Nothing was changed in this clip: it would move notes by up to 4")
    assert "more than half a beat" in p["refused"] and p["refused"].endswith("move or extend the clip first, then align again.")
    assert {"code": "refused", "message": p["refused"]} in p["flags"]
    # P10: what it would have done, as a dry run reports it, and that it did none of it
    assert p["max_ms"] > 1900 and p["would_move"] > 0.9 * len(before)
    assert (p["would_move"], p["max_ms"], p["median_ms"]) == (dry["would_move"], dry["max_ms"], dry["median_ms"])
    assert p["moved"] == 0 and p["lengths_changed"] == 0 and p["kept"] == len(before)
    assert dry["refused"].startswith("Nothing would be changed in this clip: it would move notes by up to 4")
    assert all("would" in f["message"] for f in p["flags"] if f["code"] == "held_at_edge")


def test_refused_when_many_notes_would_leave_the_clip(tool, stack, kit, monkeypatch):
    """More than max(2, 1 % of the notes) pushed past one edge of the clip by small moves: refused, nothing written."""
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev, audio_at=8.0, midi_at=8.0, midi_len=36.0)
    extra = mc.add_new_notes([MidiNoteSpecification(p, 0.05, 0.2, 100) for p in (37, 39, 41)])
    before = _state(mc)
    real = pipeline.align_pairs

    def pushed(pairs, **kw):
        res = real(pairs, **kw)
        for q in res[0].placed:
            if q.id in extra:
                q.beat, q.how = 8.0 - 0.1, "onset"  # 0.15 beats earlier: past the clip's start
        return res

    monkeypatch.setattr(pipeline, "align_pairs", pushed)
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    p = out["parts"][0]
    assert out["changed"] is False and _state(mc) == before
    assert "3 notes past the clip's start" in p["refused"] and "move or extend the clip first" in p["refused"]


def test_refusal_thresholds():
    """Half a beat is the most any note may move; max(2, 1 % of the notes) the most pushed past either edge (notes that
    already sit on the edge and stay there don't count)."""
    def plan(n, pushes=0, move=0.0, at_edge=0):
        notes = [(i, 36 + i % 3, 0.02 + 0.07 * i, 0.05) for i in range(n)]  # clip beats; the clip is 4–40 in the song
        notes[:at_edge] = [(i, 50 + i, 0.0, 0.05) for i in range(at_edge)]
        placed = [(i, "onset", 4.0 + t + 0.01, d) for i, _p, t, d in notes]
        for k in range(at_edge, at_edge + pushes):
            placed[k] = (k, "onset", 3.9, notes[k][3])  # under 0.5 beats earlier, but before the clip's start
        for k in range(at_edge):
            placed[k] = (k, "onset", 3.95, notes[k][3])  # on the edge already: held where it is
        if move:
            placed[-1] = (n - 1, "onset", 4.0 + notes[-1][2] - move, notes[-1][3])
        return tool_align._plan(_fake_read(notes, end=40.0), _fake_result(placed), 120.0)
    assert plan(100).refused is None
    assert plan(100, move=0.5).refused is None and "more than half a beat" in plan(100, move=0.51).refused
    assert plan(100, pushes=2).refused is None and plan(100, pushes=2).held
    assert "would push 3 notes past the clip's start" in plan(100, pushes=3).refused
    assert plan(300, pushes=3).refused is None and plan(300, pushes=4).refused  # 1 % of 300 = 3
    assert plan(100, pushes=2, at_edge=3).refused is None  # three already on the edge: not pushed


def test_backup_holds_muted_notes(tool, stack, kit, tmp_path):
    """The tool can move a muted note, so the backup has it too (a .mid can't mark it muted, so it is a plain note
    there); export_midi still leaves muted notes out."""
    from audial_live.midi_io import MidiTrack, write_midi
    wav, ev = kit
    (tmp_path / "exports").mkdir()
    ai, mi, mc, _ = _set(stack, wav, ev)
    muted = [n for n in mc._notes[::7]]
    for n in muted:
        n.mute = True
    before = sorted((n.pitch, round(n.start_time * 960)) for n in mc._notes)
    out = tool(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
    assert out["changed"]
    moved = {n.note_id for n in mc._notes if (n.pitch, round(n.start_time * 960)) not in before}
    assert moved & {n.note_id for n in muted}  # the tool moved muted notes …
    mf = read_midi(out["backup"])
    assert sorted((n["pitch"], round(n["start"] * 960)) for n in mf.tracks[0].notes) == before  # … and backed them up
    notes = [{"pitch": 60, "start": 0.0, "duration": 1.0, "velocity": 100, "mute": True},
             {"pitch": 62, "start": 1.0, "duration": 1.0, "velocity": 100}]
    mf = read_midi(write_midi(tmp_path / "export.mid", [MidiTrack("x", notes)], bpm=BPM))
    assert [n["pitch"] for n in mf.tracks[0].notes] == [62]  # export_midi's own behaviour


def _fake_read(notes, start=4.0, end=12.0, sm=0.0):
    info = dict(start_time=start, end_time=end, start_marker=sm, loop_start=sm, loop_end=sm + end - start,
                looping=False, name="Part")
    ns = [{"id": i, "pitch": p, "start": t, "duration": d, "velocity": 100} for i, p, t, d in notes]
    return tool_align._Read(0, info, "", False, {}, ns, ns, "", {}, None, "", False, None)


def _fake_result(placed):
    from types import SimpleNamespace

    from audial_live.align.types import Placed
    return SimpleNamespace(placed=[Placed(i, None, None, how, b, d) for i, how, b, d in placed])


def test_held_notes_capped_and_stacked_ones_kept():
    """At 120 BPM (5 ms = 0.01 beat): a held note ends 5 ms before the next note on its key (at least 20 ms); held
    notes that would land on another note on their key keep their original timing."""
    r = _fake_read([(1, 36, 0.02, 0.5), (2, 36, 0.10, 0.2),    # 1 held at the start, 2 follows on its key
                    (3, 38, 0.03, 0.1), (4, 38, 0.05, 0.1),    # both held at the start: they'd stack
                    (5, 40, 0.00, 0.2), (6, 40, 0.04, 0.2),    # 6 held onto 5, which didn't move
                    (7, 42, 7.90, 0.5)])                       # held at the end
    res = _fake_result([(1, "onset", 3.98, 0.5), (2, "onset", 4.08, 0.2), (3, "onset", 3.97, 0.1),
                        (4, "onset", 3.99, 0.1), (5, "kept", 4.0, 0.2), (6, "onset", 3.95, 0.2),
                        (7, "onset", 12.02, 0.5)])
    plan = tool_align._plan(r, res, 120.0)
    ch = {c["id"]: c for c in plan.changes}
    assert ch[1] == {"id": 1, "start": 0.0, "duration": pytest.approx(0.07)}  # 4.08 − 4.0 − 0.01
    assert ch[2] == {"id": 2, "start": pytest.approx(0.08)}
    assert 3 not in ch and 4 not in ch and 5 not in ch and 6 not in ch and plan.stacked == 3
    assert ch[7]["start"] == pytest.approx(8.0 - tool_align.EDGE_BEATS) and plan.held == {1: "start", 7: "end"}
    # the 20 ms floor: the next note on the key 10 ms after the edge
    r = _fake_read([(1, 36, 0.02, 0.5), (2, 36, 0.10, 0.2)])
    plan = tool_align._plan(r, _fake_result([(1, "onset", 3.98, 0.5), (2, "onset", 4.02, 0.2)]), 120.0)
    assert {c["id"]: c for c in plan.changes}[1]["duration"] == pytest.approx(0.04)
    # the report counts them where they end up
    part = tool_align._part(r, SimpleRes(), plan, dry_run=False)
    assert part["moved"] == 2 and part["max_ms"] == pytest.approx(40.0, abs=0.05)  # note 2: 0.10 → 0.02 beats


class SimpleRes:
    flags, kind, kind_reason, method, method_reason, confidence, stats = [], "drums", "", "onset", "", "high", {}


def test_clip_changed_while_analysing(tool, stack, kit, monkeypatch, tmp_path):
    wav, ev = kit
    (tmp_path / "exports").mkdir()
    ai, mi, mc, _ = _set(stack, wav, ev)
    real = pipeline.align_pairs
    for change in ("note", "marker"):
        edited = []

        def meanwhile(pairs, _change=change, _edited=edited, **kw):
            res = real(pairs, **kw)
            with stack.lock:
                if _change == "note":
                    mc._notes[3].start_time += 0.25  # the producer nudges a note
                else:
                    mc.start_marker = mc.loop_start = 1.0
                _edited.append((_state(mc), mc.start_marker))
            return res

        monkeypatch.setattr(pipeline, "align_pairs", meanwhile)
        assert tool_align.CHANGED in tool.fails(midi_clip={"track": mi, "arrangement": 0}, audio_track=ai)
        assert (_state(mc), mc.start_marker) == edited[0]  # the producer's edit stands; nothing else was written
        assert not list((tmp_path / "exports").rglob("*.mid"))


def test_refuses_when_tempo_state_unreadable(tool, stack, kit):
    wav, ev = kit
    ai, mi, mc, _ = _set(stack, wav, ev)
    del stack.song.master_track.mixer_device.song_tempo
    assert "couldn't check whether the tempo is automated" in tool.fails(midi_clip={"track": mi, "arrangement": 0},
                                                                          audio_track=ai)


def test_tool_definition_under_1500_chars():
    tools = asyncio.run(srv.mcp.list_tools())
    t = next(t for t in tools if t.name == TOOL)
    assert len(json.dumps(t.model_dump(exclude_none=True))) < 1500
    assert t.annotations.read_only_hint is False and t.annotations.destructive_hint is False
