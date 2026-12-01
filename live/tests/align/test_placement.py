"""The clip's current placement as a basis (product mode, "local mode"): its position passes its check when enough of
its notes already sit on an attack (validate.placement_passes); the pipeline starts the note-by-note pass from there
when the song map fails or is implausible, compares it with the map when both are usable, and holds the clip only when
neither lines up. validate.placement_z (where the MIDI sits against deliberately wrong offsets) is reported only."""
import numpy as np
import pytest
import synth_audio as S

from audial_live.align import drums, dsp, pipeline, validate
from audial_live.align.pipeline import Audio, PairInput, align_pairs


def _env(attacks, dur):
    """A flux envelope (5 ms frames) with clear peaks (z 4) at the given times, -0.3 elsewhere."""
    e = np.zeros(int(dur / dsp.HS), np.float32) - 0.3
    for t in attacks:
        i = int(round(t / dsp.HS))
        e[i - 1:i + 2] = (1.5, 4.0, 1.5)
    return e


def _mono20(x, sr=S.SR44):
    return dsp.resample(dsp.downmix(x), sr, dsp.SR)


# A clear placement score, for the tests of the z statistic itself (the retired gate's bar; z gates nothing now)
CLEAR_Z = 2.5


def test_placement_constants():
    """The gate is the on-attack share (the author, 2026-11-26: "A"); z keeps its offsets and window but no threshold."""
    assert validate.PLACEMENT_SHIFTS_S == (0.7, 1.3, 1.9) and validate.PLACEMENT_PEAK_MS == 40
    assert validate.REAL_ON_ATTACK == 0.3 and not hasattr(validate, "REAL_Z")


def test_placement_check_is_the_on_attack_share(tmp_path):
    """The clip's current position passes its check when at least REAL_ON_ATTACK (30 %) of its notes over the audio
    have a flux peak within ±50 ms (validate.measure's share) and at least 8 notes sit over the audio. Wrong audio
    fails: noise and silence have no flux peaks, and a chords stem on the drums' own 8th grid meets only ~16 % of the
    notes. Seven notes fail whatever their share. A dense kit displaced onto its own grid (one beat) passes too: no
    onset check can tell (the accepted cost)."""
    x, ev = S.kit(30.0, seed=5)
    t = np.array([n.beat * 0.5 for n in S.midi([(q, p, 0.1) for q, p, _ in ev], seed=6)])
    own = Audio.load(S.write(tmp_path / "drums.wav", x)).flux()
    ok, share = validate.placement_passes(t, own)
    assert ok and share == validate.measure(t, validate.peaks(own))["frac"] >= 0.9
    assert validate.placement_passes(t + 0.5, own)[0]
    few = validate.placement_passes(t[:7], own)
    assert not few[0] and few[1] >= 0.9
    assert validate.placement_passes(t[:8], own)[0]
    rng = np.random.default_rng(3)
    wrong = {"noise": (rng.standard_normal(int(30 * S.SR44)) * 0.1).astype(np.float32),
             "silent": np.zeros(int(30 * S.SR44), np.float32), "keys": S.tones(S.chords(25, seed=9), 30.0)}
    for name, y in wrong.items():
        ok, share = validate.placement_passes(t, Audio.load(S.write(tmp_path / f"{name}.wav", y)).flux())
        assert not ok and share < validate.REAL_ON_ATTACK, (name, share)
    assert validate.placement_passes(np.zeros(0), own) == (False, 0.0)


def test_placement_check_counts_late_and_early_alike(tmp_path):
    """The check's ±50 ms is centred where the flux peaks for a note placed on its attack (FLUX_LEAD_MS before it), so a
    clip 45 ms late passes as one 45 ms early does. Uncentred, it counted notes from ~68 ms early to only ~32 ms late,
    and a hand-placed clip a little late with a failed map was held as not lining up."""
    x, ev = S.kit(30.0, seed=5)
    t = np.array([n.beat * 0.5 for n in S.midi([(q, p, 0.1) for q, p, _ in ev], seed=6)])
    own = Audio.load(S.write(tmp_path / "drums.wav", x)).flux()
    late, early = validate.placement_passes(t + 0.045, own), validate.placement_passes(t - 0.045, own)
    assert late[0] and early[0], (late, early)
    assert abs(late[1] - early[1]) < 0.15, (late, early)
    assert validate.placement_passes(t + 0.075, own)[1] < late[1]
    assert validate.placement_passes(t - 0.075, own)[1] < early[1]


def test_placement_z_on_and_off_the_attacks():
    """Notes on the envelope's peaks (even 20–35 ms off, within the ±40 ms search) score far above the six wrong-offset
    baselines; notes at random times, or 0.3 s from the attacks, don't. (This envelope peaks on its attacks: lead 0.)"""
    rng = np.random.default_rng(1)
    attacks = np.sort(rng.uniform(1.0, 58.0, 150))
    env = _env(attacks, 60.0)

    def z(t):
        return validate.placement_z(env, t, lead_ms=0)

    assert z(attacks) >= 2 * CLEAR_Z
    for off in (0.02, -0.035):
        assert z(attacks + off) >= CLEAR_Z, off
    assert abs(z(np.sort(rng.uniform(1.0, 58.0, 150)))) < 1.5
    assert z(attacks + 0.3) < CLEAR_Z


def test_placement_z_on_audio():
    """On a rendered stem (chords on an 8th grid) the sloppy MIDI made from it is clearly real; moved 0.3 s it isn't."""
    ev = S.chords(40, seed=4)
    env = dsp.onset_env(_mono20(S.tones(ev, ev[-1][0] + 2.0)))
    t = np.array([e[0] for e in ev])
    jit = np.random.default_rng(2).uniform(-0.03, 0.03, len(t))
    assert validate.placement_z(env, t + jit) >= CLEAR_Z
    assert validate.placement_z(env, t + jit + 0.3) < CLEAR_Z


def test_placement_z_degenerate_inputs():
    """No notes, one note, a flat envelope (zero spread of the baselines), notes whose shifted times leave the audio:
    a finite z, 0 when there is nothing to tell."""
    env = _env([1.0, 2.0, 3.0], 5.0)
    assert validate.placement_z(env, np.zeros(0)) == 0.0
    assert np.isfinite(validate.placement_z(env, np.array([2.0])))
    assert validate.placement_z(np.zeros(1000, np.float32), np.arange(1.0, 4.0, 0.25)) == 0.0
    assert validate.placement_z(np.zeros(0, np.float32), np.array([1.0, 2.0])) == 0.0
    near_end = np.array([3.0, 4.0, 4.5, 4.9])  # +0.7 … +1.9 s leaves the 5 s audio for most of them
    assert np.isfinite(validate.placement_z(env, near_end))
    assert np.isfinite(validate.placement_z(env, np.array([-0.5, 0.2, 7.0])))  # outside the audio: dropped


# --- the pipeline (product mode)

T = 128.0  # at 120 BPM a 16th-note kit's ±1.9 s baselines land on its own grid (z ≈ 2.4 in place); 128 is off it
PAD = 2257 / 44100  # an MP3's: Live plays it this much later than the decode


@pytest.fixture(scope="module")
def kit128(tmp_path_factory):
    d = tmp_path_factory.mktemp("kit128")
    x, ev = S.kit(30.0, bpm=T, seed=5)
    return Audio.load(S.write(d / "drums.wav", x)), [(t, p, 0.1) for t, p, _ in ev]


def _drawn(ev, off, *, seed=6, jitter=0.01, scale=1.0):
    """MIDI drawn in Live over the MP3 (Live time = attack + pad), `off` s from the attacks (±jitter), at `scale` × the
    audio's tempo."""
    return S.midi([(t * scale, p, L) for t, p, L in ev], bpm=T, seed=seed, jitter=jitter, offset=PAD + off)


def _pair(audio, notes):
    return PairInput(notes=notes, clip=S.clip(30.0, bpm=T, pad=PAD), audio=audio, tempo=T, midi_clip_name="Drums",
                     has_drum_rack=True)


def _err(r, notes, ev):
    """Song-time error (s) of each placed note against its attack as Live plays it (attack + pad)."""
    truth = {n.id: e[0] + PAD for n, e in zip(notes, ev)}
    return np.array([q.beat * 60 / T - truth[q.id] for q in r.placed])


def _map(monkeypatch, how):
    """The song map as `how` makes it: "fail" (every part's verdict fail, strength and margin of wrong audio), "none"
    (no fit at all), "past_end" (a confident map that puts every note 40 s later, past the audio), "shift2" (a confident
    map two beats later)."""
    real = pipeline.fit.fit_song

    def fit_song(parts, *a, **k):
        if how == "none":
            raise ValueError("no alignment candidates")
        m = real(parts, *a, **k)
        if how == "fail":
            for p in m.parts:
                p.update(verdict="fail", strength=3.0, beat_margin=1.0)
        else:
            m.offset += {"past_end": 40.0, "shift2": 2 * 60 / T}[how]
            m.anchors = None
            for p in m.parts:
                p["verdict"] = "OK"
        return m

    monkeypatch.setattr(pipeline.fit, "fit_song", fit_song)


def _codes(r):
    return {f["code"]: f["message"] for f in r.flags}


def test_map_plausibility_rule():
    """Implausible: more than max(2, 1 %) of the notes land over half a beat before the audio's start or after its
    end."""
    half = 0.25
    m = np.linspace(0.0, 30.0, 300)
    assert not pipeline.map_implausible(m, 30.0, half)
    for k, want in ((3, False), (4, True)):  # 1 % of 300 = 3
        late = m.copy()
        late[-k:] = 30.3
        early = m.copy()
        early[:k] = -0.3
        assert pipeline.map_implausible(late, 30.0, half) == want == pipeline.map_implausible(early, 30.0, half), k
    near = m.copy()
    near[-10:], near[:10] = 30.2, -0.2  # within half a beat of either end
    assert not pipeline.map_implausible(near, 30.0, half)
    few = np.linspace(0.0, 10.0, 50)
    few[:2] = -5.0
    assert not pipeline.map_implausible(few, 10.0, half)  # two notes are always allowed
    few[2] = 15.0
    assert pipeline.map_implausible(few, 10.0, half)


@pytest.mark.parametrize("how", ["fail", "none"])
def test_failed_map_starts_from_the_clips_placement(kit128, monkeypatch, how):
    """The song map fails (or there is none), but the clip sits on its audio (drawn ~30 ms early, ±10 ms, over an
    MP3): local mode — the note-by-note pass from where the notes are, the uniform candidate, validation as usual. The
    notes land on the attacks through the MP3 pad both ways. mode="fit2" keeps his rule: a failed fit changes
    nothing."""
    audio, ev = kit128
    notes = _drawn(ev, -0.03)
    assert np.median(np.abs([n.beat * 60 / T - (e[0] + PAD) for n, e in zip(notes, ev)])) > 0.02  # off before
    _map(monkeypatch, how)
    (r,) = align_pairs([_pair(audio, notes)])
    assert r.stats["placement_real"] and r.stats["placement_on_attack"] >= validate.REAL_ON_ATTACK
    assert r.stats["basis"] == "identity" and "placement_z" in r.stats  # z: reported only
    assert r.method == "onset" and r.changed and r.confidence == "medium"
    assert {"original", "uniform", "onset"} == set(r.stats["measures"])
    assert np.median(np.abs(_err(r, notes, ev))) < 0.003
    codes = _codes(r)
    assert "the alignment started from where it sits" in codes["own_placement"]
    assert not {"low_confidence", "too_loose", "no_fit_no_placement", "shift_not_trusted"} & set(codes)
    (r2,) = align_pairs([_pair(audio, notes)], mode="fit2")
    assert r2.method == "original" and not r2.changed and "low_confidence" in _codes(r2)
    assert "placement_z" not in r2.stats


def test_implausible_map_starts_from_the_clips_placement(kit128, monkeypatch):
    """A confident map that would put the notes 40 s later, past the end of the audio: implausible, so local mode. The
    map's span and bar flags (about where it put the notes) aren't reported."""
    audio, ev = kit128
    notes = _drawn(ev, -0.03)
    _map(monkeypatch, "past_end")
    (r,) = align_pairs([_pair(audio, notes)])
    assert r.fit["verdict"] == "OK" and r.stats["map_implausible"] is True
    assert r.stats["basis"] == "identity" and r.method == "onset" and r.confidence == "medium"
    assert np.median(np.abs(_err(r, notes, ev))) < 0.003
    codes = _codes(r)
    assert "outside the audio" in codes["own_placement"]
    assert not {"not_spanning", "check_bars", "shift_not_trusted", "no_fit_no_placement"} & set(codes)


@pytest.fixture(scope="module")
def sparse(tmp_path_factory):
    """Isolated snare hits, one a second: audio a dense kit part wasn't made from."""
    x, _ = S.hits(S.SNARE, n=31, gap=1.0)
    return Audio.load(S.write(tmp_path_factory.mktemp("sparse") / "hits.wav", x))


@pytest.mark.parametrize("how", ["fail", "none", "past_end"])
def test_no_fit_and_no_placement_holds_the_clip(kit128, sparse, monkeypatch, how):
    """The map is unusable and the clip's position fails its check too (the kit part over sparse hits: fewer than
    30 % of its notes near an attack): nothing changes, and the report says what to do. (A dense kit displaced on its
    own stem usually passes its check: test_placement_check_is_the_on_attack_share.)"""
    _, ev = kit128
    notes = _drawn(ev, -0.03)
    _map(monkeypatch, how)
    (r,) = align_pairs([_pair(sparse, notes)])
    assert r.stats["placement_on_attack"] < validate.REAL_ON_ATTACK and not r.stats["placement_real"]
    assert r.stats["basis"] == "none"
    assert r.method == "original" and not r.changed and r.confidence == "low"
    assert all(q.how == "kept" and q.beat == n.beat and q.dur_beats == n.dur_beats for q, n in zip(r.placed, notes))
    codes = _codes(r)
    msg = codes["no_fit_no_placement"]
    assert msg.startswith("neither the song's tempo fit nor the clip's current position lines up with this audio")
    assert "move the clip onto its audio (or check it's the right audio) and run it again" in msg and msg == r.method_reason
    assert not {"low_confidence", "too_loose", "own_placement", "not_spanning", "check_bars", "no_better_fit"} & set(codes)


def test_low_z_on_its_attacks_is_aligned_from_where_it_is(tmp_path, monkeypatch):
    """z gates nothing. A house kit at 126 BPM drawn 20 ms early: the ±1.9 s offsets land within 40 ms of four beats,
    so even its kick band scores a low z (under the retired gate's 2.5, which held it), but nearly every note sits on
    an attack, so its position passes its check: with the map failing it is aligned from where it is (local mode)."""
    bpm = 126.0
    x, ev = S.house_kit(30.0, bpm=bpm, seed=0)
    audio = Audio.load(S.write(tmp_path / "house126.wav", x))
    notes = S.midi([(t, p, 0.1) for t, p in ev], bpm=bpm, jitter=0.01, seed=6, offset=-0.02)
    _map(monkeypatch, "fail")
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0, bpm=bpm), audio=audio, tempo=bpm,
                                  midi_clip_name="Drums", has_drum_rack=True)])
    assert r.stats["placement_z"] < CLEAR_Z and r.stats["placement_on_attack"] >= 0.9 and r.stats["placement_real"]
    assert r.stats["basis"] == "identity" and r.method == "onset" and r.changed and r.confidence == "medium"
    truth = {n.id: e[0] for n, e in zip(notes, ev)}
    assert np.median(np.abs([q.beat * 60 / bpm - truth[q.id] for q in r.placed])) < 0.003
    assert "own_placement" in _codes(r) and "no_fit_no_placement" not in _codes(r)


def test_pitched_local_mode(tmp_path, monkeypatch):
    """Local mode on pitched parts, end to end, under the verdict "OK" it passes validation: chords on the per-pitch
    envelope (re-anchored to the part's own flux peaks plus the correction) and a bass line on the single-voice
    envelope, each drawn ~20 ms off (either way) with the map failing, land on their attacks."""
    _map(monkeypatch, "fail")
    ch = S.chords(30, seed=4)
    keys = Audio.load(S.write(tmp_path / "keys.wav", S.tones(ch, 30.0)))
    ev = S.melody(70, seed=3)
    bass = Audio.load(S.write(tmp_path / "bass.wav", S.tones(ev, ev[-1][0] + 2.0)))
    for name, audio, events, kw, env in (
            ("keys", keys, ch, dict(midi_clip_name="Keys"), "per-pitch harmonics"),
            ("bass", bass, ev, dict(midi_clip_name="Line", audio_track_name="Bass"), "single voice (bass)")):
        for off in (-0.02, 0.02):
            notes = (S.midi(events, seed=2, jitter=0.01, offset=off) if name == "keys" else
                     S.midi(events, seed=4, group=False, scale=(0.5, 1.2), jitter=0.01, offset=off))
            (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(audio.duration), audio=audio, tempo=120.0, **kw)])
            assert r.kind == "pitched" and r.envelope == env, (name, off)
            assert r.stats["basis"] == "identity" and r.stats["placement_real"] and r.confidence == "medium", (name, off)
            assert r.method == "onset" and r.changed and "own_placement" in _codes(r), (name, off)
            if name == "keys":
                assert r.stats["refine"]["reanchor"]["anchor"] == "flux", off
            truth = {n.id: e[0] for n, e in zip(notes, events)}
            err = np.array([q.beat * 0.5 - truth[q.id] for q in r.placed])
            assert np.median(np.abs(err)) < 0.003, (name, off, np.median(np.abs(err)))


def test_local_mode_without_a_better_fit_leaves_the_clip(kit128, monkeypatch):
    """Local mode, and validation finds nothing better than where the notes are (drawn exactly on the attacks, as
    Live plays them): the clip is left as it was, with a neutral reason and flag no_better_fit, not the hold text (its
    position isn't called wrong); validation's own reason is kept with the flag."""
    audio, ev = kit128
    notes = _drawn(ev, 0.0, jitter=0.0)
    _map(monkeypatch, "fail")
    (r,) = align_pairs([_pair(audio, notes)])
    assert r.stats["basis"] == "identity" and r.method == "original" and not r.changed
    assert all(q.how == "kept" and q.beat == n.beat and q.dur_beats == n.dur_beats for q, n in zip(r.placed, notes))
    assert r.confidence == "medium"
    codes = _codes(r)
    assert r.method_reason == pipeline.NO_BETTER_TEXT == codes["no_better_fit"]
    assert r.method_reason == ("aligning from the clip's current position didn't find a better fit, so it was left "
                               "as it was")
    flag = next(f for f in r.flags if f["code"] == "no_better_fit")
    assert "under 3 ms" in flag["why"]
    assert "own_placement" in codes
    assert not {"no_fit_no_placement", "low_confidence", "too_loose", "correction_refused"} & set(codes)
    assert "neither" not in r.method_reason


def test_choosing_between_the_two_bases():
    """pipeline.choose_basis (both bases ran; (name, validated winner, hits) each, notes over the audio n): a basis
    whose validated result is "original" is the clip unchanged, so it has no result and doesn't compete on hits;
    with no result from either, the clip's own (identity) is kept and nothing changes; with one result, that one; with
    two, the map's wins only with more hits than the clip's own by more than validate's counting slack (5 % of the
    notes, at least 1), else the clip's own."""
    pick = pipeline.choose_basis
    assert validate.slack(100) == 5 and validate.slack(10) == 1 and validate.slack(0) == 1
    assert pick([("map", "onset", 50)], 100) == 0
    assert pick([("identity", "original", 90), ("map", "original", 95)], 100) == 0
    assert pick([("map", "original", 95), ("identity", "original", 90)], 100) == 1
    assert pick([("identity", "uniform", 80), ("map", "original", 95)], 100) == 0  # "original" has no result
    assert pick([("identity", "original", 99), ("map", "onset", 60)], 100) == 1
    assert pick([("identity", "onset", 90), ("map", "onset", 95)], 100) == 0  # within the slack: the clip's own
    assert pick([("identity", "onset", 90), ("map", "uniform", 96)], 100) == 1
    assert pick([("identity", "onset", 96), ("map", "onset", 90)], 100) == 0
    assert pick([("identity", "onset", 8), ("map", "onset", 9)], 10) == 0  # slack 1
    assert pick([("identity", "onset", 8), ("map", "onset", 10)], 10) == 1


def test_real_placement_and_map_both_tried_map_better(kit128):
    """The clip sits on its audio but was drawn at a slightly wrong tempo (0.3 %: 90 ms late by the end): the pass
    runs from both, and the map's result finds more attacks, so the map is kept."""
    audio, ev = kit128
    notes = _drawn(ev, 0.0, scale=1.003)
    (r,) = align_pairs([_pair(audio, notes)])
    assert r.stats["placement_real"] and r.stats["map_implausible"] is False
    b = r.stats["bases"]
    assert set(b) == {"identity", "map"} and b["map"]["hits"] > b["identity"]["hits"]
    assert r.stats["basis"] == "map" and r.method == "onset"
    assert np.median(np.abs(_err(r, notes, ev))) < 0.003


def test_real_placement_and_map_both_tried_identity_better(kit128, monkeypatch):
    """The clip sits on its audio, and a confident map (verdict OK) says two beats later: from there no clear gain, so
    validation keeps nothing; from the clip's own placement the notes land on their attacks. The identity basis is
    kept, and the report says the map's move wasn't followed."""
    audio, ev = kit128
    notes = _drawn(ev, -0.02)
    _map(monkeypatch, "shift2")
    (r,) = align_pairs([_pair(audio, notes)])
    assert r.stats["placement_real"] and r.stats["map_implausible"] is False
    b = r.stats["bases"]
    assert b["map"]["winner"] == "original" and b["identity"]["winner"] == "onset"
    assert b["identity"]["hits"] >= b["map"]["hits"]  # (a tie: the original sits on the flux peaks too) …
    assert b["identity"]["start_move_ms"] == 0 < b["map"]["start_move_ms"]  # … and the identity basis moves nothing
    assert r.stats["basis"] == "identity" and r.method == "onset" and r.confidence == "high"
    assert np.median(np.abs(_err(r, notes, ev))) < 0.003
    assert "lines up at least as well with the audio" in _codes(r)["shift_not_trusted"]  # true on a tie too
    assert {"conf_identity", "conf_map"} <= set(r.stats)


def test_same_grid_wrong_audio_is_not_a_placement(tmp_path, monkeypatch):
    """Drum MIDI over the wrong stem (chords on the same 8th grid) scores a high relative z: its notes on the grid
    coincide with chord onsets and the wrong offsets fall off the grid (one reason z gates nothing). Only ~16 % of its
    notes have an attack near them, so its position fails its check (REAL_ON_ATTACK) and, with the map failing,
    nothing moves."""
    x, ev = S.kit(30.0, seed=5)
    notes = S.midi([(t, p, 0.1) for t, p, _ in ev], seed=6)
    keys = Audio.load(S.write(tmp_path / "keys.wav", S.tones(S.chords(25, seed=9), 30.0)))
    _map(monkeypatch, "fail")
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=keys, tempo=120.0, midi_clip_name="Drums",
                                  has_drum_rack=True)])
    assert r.stats["placement_z"] >= CLEAR_Z
    assert r.stats["placement_on_attack"] < validate.REAL_ON_ATTACK and not r.stats["placement_real"]
    assert r.method == "original" and not r.changed and r.stats["basis"] == "none"
    assert "no_fit_no_placement" in _codes(r)
    drums = Audio.load(S.write(tmp_path / "drums.wav", x))  # on its own stem: real
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=drums, tempo=120.0, midi_clip_name="Drums",
                                  has_drum_rack=True)])
    assert r.stats["placement_on_attack"] >= validate.REAL_ON_ATTACK and r.stats["basis"] == "identity"
    assert r.method == "onset"


# --- the window centred on each envelope's lead; drum parts judged by band (the author's option 1, 2026-11-26)

def _peak_lead_ms(env, hop, t):
    """Where the mean envelope over notes placed exactly on their attacks peaks, as a lead: ms before the attack."""
    e = np.asarray(env, np.float64)
    d = np.arange(-80, 61)
    m = []
    for v in d:
        k = (t + v / 1000) / hop
        i = np.floor(k).astype(np.intp)
        fr = k - i
        m.append(np.mean(e[i] * (1 - fr) + e[i + 1] * fr))
    return -int(d[int(np.argmax(m))])


def _audio(x):
    return Audio(np.stack([x, 0.9 * x], axis=1), S.SR44, "flt")


def test_placement_leads_are_the_measured_ones():
    """FLUX_LEAD_MS and BAND_LEAD_MS are where each envelope peaks for notes placed exactly on their attacks, measured
    on isolated kick, snare and hat hits (and a melody, for the flux): the flux 18 ms before the attack, each drum
    band's attack envelope (the rises of its band envelope) within a couple of ms of it."""
    flux, band = [], {b: [] for b in dsp.BANDS}
    own = {S.KICK: "low", S.SNARE: "mid", S.HAT: "high"}
    for pitch in (S.KICK, S.SNARE, S.HAT):
        x, t = S.hits(pitch)
        a = _audio(x)
        flux.append(_peak_lead_ms(a.flux(), dsp.HS, t))
        for b in (own[pitch], "full"):
            band[b].append(_peak_lead_ms(validate.attack_env(a.band(*dsp.BANDS[b])), drums.HOP, t))
    ev = S.melody(80, seed=3)
    flux.append(_peak_lead_ms(dsp.onset_env(_mono20(S.tones(ev, ev[-1][0] + 2.0))), dsp.HS,
                              np.array([e[0] for e in ev])))
    assert all(abs(v - validate.FLUX_LEAD_MS) <= 3 for v in flux), flux
    assert abs(np.median(flux) - validate.FLUX_LEAD_MS) <= 1, flux
    assert set(validate.BAND_LEAD_MS) == set(dsp.BANDS)
    for b, v in band.items():
        assert all(abs(w - validate.BAND_LEAD_MS[b]) <= 2 for w in v), (b, v)


def test_placement_window_is_centred_on_the_lead():
    """The flux peaks ~18 ms before an attack: with the ±40 ms window centred on the note, a clip 30 ms late scored
    far lower than one 30 ms early. Centred on the lead (the baselines too), early and late score about the same, and
    in place best. A drum band's attack envelope (1 ms frames) likewise."""
    for seed in (4, 5, 6):
        ev = S.melody(80, seed=seed)
        env = dsp.onset_env(_mono20(S.tones(ev, ev[-1][0] + 2.0)))
        t = np.array([e[0] for e in ev])
        early, at, late = (validate.placement_z(env, t + o) for o in (-0.03, 0.0, 0.03))
        assert late >= CLEAR_Z and abs(early - late) <= 0.15 * max(early, late), (seed, early, late)
        assert at > max(early, late), (seed, early, at, late)
    x, ev = S.kit(30.0, seed=5)
    e = validate.attack_env(_audio(x).band(*dsp.BANDS["low"]))
    t = np.array([q for q, p, _ in ev if p == S.KICK])
    early, late = (validate.placement_z(e, t + o, hop=drums.HOP, lead_ms=validate.BAND_LEAD_MS["low"])
                   for o in (-0.03, 0.03))
    assert late >= CLEAR_Z and abs(early - late) <= 0.15 * max(early, late), (early, late)


HOUSE_T = 120.0  # four on the floor: the wrong offsets land 25–50 ms from its 16th grid but 100–200 ms from its beats


@pytest.fixture(scope="module")
def house120(tmp_path_factory):
    d = tmp_path_factory.mktemp("house120")
    x, ev = S.house_kit(30.0, bpm=HOUSE_T, seed=0)
    return Audio.load(S.write(d / "house.wav", x)), [(t, p, 0.1) for t, p in ev]


def _house(audio, events, off):
    notes = S.midi(events, bpm=HOUSE_T, jitter=0.01, seed=6, offset=off)
    return notes, PairInput(notes=notes, clip=S.clip(30.0, bpm=HOUSE_T), audio=audio, tempo=HOUSE_T,
                            midi_clip_name="Drums", has_drum_rack=True)


def test_drum_placement_is_judged_by_band(house120, monkeypatch):
    """A house kit at 120 BPM, drawn 20 ms early: the wrong offsets land 25–50 ms from the 16th grid, where its hats
    are, so the full-band flux can't tell the clip's placement from them (z < 2.5); its kicks (every beat) and
    snares (2 and 4) are 100–200 ms from them. A drum part's z is the best of its kick and snare bands', each on that
    band's notes and attack envelope; every band with 8 notes or more is reported (z is reported only). With the map
    failing, the clip is aligned from where it is (local mode). 0.3125 s off (2.5 16ths), no band lines up, and the
    notes land halfway between the 16ths, 62.5 ms from the attacks (its position fails its check): held. (0.3 s off
    is only 50 ms from the hats' grid, inside the check's centred ±50 ms: no onset check can tell that apart.)"""
    audio, ev = house120
    notes, pair = _house(audio, ev, -0.02)
    x = np.array([n.beat * 60 / HOUSE_T for n in notes])
    assert validate.placement_z(audio.flux(), x) < CLEAR_Z
    _map(monkeypatch, "fail")
    (r,) = align_pairs([pair])
    zb = r.stats["placement_z_bands"]
    assert set(zb) == {"low", "mid", "high"}
    best = max(("low", "mid"), key=zb.get)
    assert r.stats["placement_z_from"] == best and r.stats["placement_z"] == zb[best] >= CLEAR_Z
    assert r.stats["placement_real"] and r.stats["basis"] == "identity" and r.method == "onset"
    _, far = _house(audio, ev, 0.3125)
    (r,) = align_pairs([far])
    assert max(r.stats["placement_z_bands"].values()) < CLEAR_Z
    assert r.stats["placement_on_attack"] < validate.REAL_ON_ATTACK
    assert r.stats["basis"] == "none" and r.method == "original"


def test_drum_placement_falls_back_to_the_flux(house120):
    """Fewer than 8 notes in both the kick and the snare band (a hats part with 7 kicks): the full-band flux z."""
    audio, ev = house120
    keep = [e for e in ev if e[1] == S.HAT] + [e for e in ev if e[1] == S.KICK][:7]
    notes, pair = _house(audio, keep, -0.02)
    (r,) = align_pairs([pair])
    assert r.stats["placement_z_from"] == "flux" and set(r.stats["placement_z_bands"]) == {"high"}
    x = np.array([n.beat * 60 / HOUSE_T for n in notes])
    assert r.stats["placement_z"] == round(validate.placement_z(audio.flux(), x), 2)


def test_pitched_placement_is_the_flux(tmp_path):
    """Pitched parts keep the full-band flux (with the centred window); no bands."""
    ev = S.chords(30, seed=4)
    a = Audio.load(S.write(tmp_path / "keys.wav", S.tones(ev, 30.0)))
    notes = S.midi(ev, seed=2, jitter=0.01)
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=a, tempo=120.0, midi_clip_name="Keys")])
    assert r.stats["placement_z_from"] == "flux" and "placement_z_bands" not in r.stats
    x = np.array([n.beat * 0.5 for n in notes])
    assert r.stats["placement_z"] == round(validate.placement_z(a.flux(), x), 2)
