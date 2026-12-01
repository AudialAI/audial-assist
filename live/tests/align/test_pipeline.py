"""The whole alignment for a song (pipeline.align_pairs) on synthetic stems written as 44.1 kHz WAV files: sloppy MIDI
(±30 ms, lengths ×0.5 / ×1.8) in, notes in song beats out. Review Focus 1–3 live here."""
import math

import numpy as np
import pytest
import synth_audio as S

from audial_live.align import decode, dsp, kind, pipeline, pitched, validate
from audial_live.align.pipeline import Audio, PairInput, align_pairs, apply, correction, correction_sources
from audial_live.align.types import Note

BPM = 120.0
SPB = 60.0 / BPM


def _audio(tmp_path, name, x):
    return Audio.load(S.write(tmp_path / f"{name}.wav", x))


def _err(result, notes, events):
    """Song-time error (s) of each placed note against the attack it was made from."""
    truth = {n.id: e[0] for n, e in zip(notes, events)}
    return np.array([q.beat * SPB - truth[q.id] for q in result.placed])


def _unchanged(result, notes):
    return all(q.beat == n.beat and q.dur_beats == n.dur_beats and q.how == "kept" for q, n in zip(result.placed, notes))


@pytest.fixture(scope="module")
def drums_wav(tmp_path_factory):
    d = tmp_path_factory.mktemp("drums")
    x, ev = S.kit(30.0, seed=5)
    return Audio.load(S.write(d / "Drums.wav", x)), [(t, p, 0.1) for t, p, _ in ev], x


def test_drums_end_to_end(drums_wav):
    audio, ev, _ = drums_wav
    notes = S.midi(ev, seed=6)
    r = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Beat 1",
                               has_drum_rack=True)])[0]
    assert r.kind == "drums" and "Drum Rack" in r.kind_reason and r.envelope == "drum bands"
    assert r.method == "onset" and "clear attack" in r.method_reason
    assert r.confidence in ("high", "medium") and r.changed
    err = _err(r, notes, ev)
    assert np.median(np.abs(err)) < 0.003
    assert r.stats["by_how"]["onset"] > 0.9 * len(notes)
    assert r.moved + r.kept == len(notes) and r.moved > 0.9 * len(notes)
    assert 0 < r.median_ms <= r.max_ms < 60 and r.lengths_changed > 0.8 * len(notes)
    assert r.beyond == 0 and not any(f["code"] in ("low_confidence", "beyond_audio") for f in r.flags)
    assert {"verdict", "z", "beat_margin", "dt_ms", "spans_audio", "song_z", "scale", "drift"} <= set(r.fit)
    assert r.stats["correction_source"] == "Beat 1"
    # the clip sits on its audio and the map is usable: the pass ran from both; the map's result has no more hits
    # than the clip's own beyond the counting slack (here a tie), so the clip's own is kept
    assert r.stats["placement_real"] and set(r.stats["bases"]) == {"map", "identity"}
    b = r.stats["bases"]
    assert b["map"]["hits"] <= b["identity"]["hits"] + validate.slack(len(notes))
    assert r.stats["basis"] == "identity"
    assert {"original", "uniform", "onset"} == set(r.stats["measures"])


def test_single_voice_path(tmp_path):
    ev = S.melody(70, seed=3)
    audio = _audio(tmp_path, "bass", S.tones(ev, ev[-1][0] + 2.0))
    notes = S.midi(ev, seed=4, group=False, scale=(0.5, 1.2))  # one note at a time (no overlaps over 10 ms)
    for name, filt in (("Bass", "bass"), ("Lead Vox", "vocals")):
        r = align_pairs([PairInput(notes=notes, clip=S.clip(audio.duration), audio=audio, tempo=BPM,
                                   midi_clip_name="Line", audio_track_name=name)])[0]
        assert r.kind == "pitched" and r.envelope == f"single voice ({filt})"
    r = align_pairs([PairInput(notes=notes, clip=S.clip(audio.duration), audio=audio, tempo=BPM, midi_clip_name="Line",
                               audio_clip_name="bass (3)")])[0]
    assert r.envelope == "single voice (bass)" and r.method == "onset"
    assert np.median(np.abs(_err(r, notes, ev))) < 0.003  # the 160-sample band envelope is near the attack


def test_mono_filter_words():
    """The single-voice filter comes from the audio's names: whole words, any case, the first name with one decides."""
    for names, want in ((["Bass"], "bass"), (["", "bass (3).mp3"], "bass"), (["Basses"], "bass"), (["SUB_BASS"], "bass"),
                        (["Vocals"], "vocals"), (["Lead Vox"], "vocals"), (["voice 2"], "vocals"), (["BG Vocal"], "vocals"),
                        (["Vox", "Bass"], "vocals"), (["Bass Drum"], None), (["bass drums"], None), (["Bassline"], None),
                        (["Voxel"], None), (["Other", "stems.wav"], None), ([], None)):
        assert kind.mono_filter(names) == want, names


def test_single_line_on_shared_stem_uses_pitch_env(tmp_path):
    ev = S.melody(70, seed=3)
    audio = _audio(tmp_path, "other", S.tones(ev, ev[-1][0] + 2.0))
    notes = S.midi(ev, seed=4, group=False, scale=(0.5, 1.2))
    for names in (dict(audio_track_name="Other"), dict(audio_track_name="Bass Drum"), dict(file_name="stems.wav")):
        r = align_pairs([PairInput(notes=notes, clip=S.clip(audio.duration), audio=audio, tempo=BPM,
                                   midi_clip_name="Bass Line", **names)])[0]
        assert r.kind == "pitched" and r.envelope == "per-pitch harmonics", names
    # a bass stem, but the MIDI plays chords: per pitch too
    ch = S.chords(30, seed=2, low=True)
    audio = _audio(tmp_path, "bass2", S.tones(ch, ch[-1][0] + 2.0))
    notes = S.midi(ch, seed=4)
    r = align_pairs([PairInput(notes=notes, clip=S.clip(audio.duration), audio=audio, tempo=BPM,
                               midi_clip_name="Keys", audio_track_name="Bass")])[0]
    assert r.envelope == "per-pitch harmonics"


def test_never_adds_or_removes(tmp_path, drums_wav):
    """Property: whatever comes in, the same notes come out — ids, pitches, velocities, count, order; lengths > 0;
    a "kept" note exactly as it was."""
    rng = np.random.default_rng(0)
    kit_audio, kit_ev, _ = drums_wav
    ch = S.chords(25)
    keys = _audio(tmp_path, "keys", S.tones(ch, 30.0))
    noise = _audio(tmp_path, "noise", (rng.standard_normal(int(20 * S.SR44)) * 0.05).astype(np.float32))
    for trial in range(8):
        pairs = []
        for _ in range(int(rng.integers(1, 3))):
            audio = [kit_audio, keys, noise][int(rng.integers(3))]
            n = int(rng.integers(0, 120))
            if rng.random() < 0.5 and audio is kit_audio:  # made from the audio
                src = [kit_ev[int(i)] for i in np.sort(rng.choice(len(kit_ev), min(n, len(kit_ev)), replace=False))]
                notes = S.midi(src, seed=trial)
            else:  # anything, partly outside the clip, with duplicates and tiny lengths
                beats = rng.uniform(-8, 80, n)
                if n > 4:
                    beats[1] = beats[0]
                notes = [Note(id=int(i * 3 + 7), pitch=int(rng.integers(30, 90)), velocity=float(rng.integers(1, 128)),
                              beat=float(b), dur_beats=float(rng.choice([1e-3, 0.1, 0.5, 3.0]))) for i, b in enumerate(beats)]
            clip = S.clip(audio.duration, start_beat=float(rng.choice([0.0, 4.0])), start_marker=float(rng.choice([0.0, 1.0])))
            pairs.append(PairInput(notes=notes, clip=clip, audio=audio, tempo=BPM, kind=rng.choice([None, "drums", "pitched"]),
                                   midi_clip_name=str(rng.choice(["Kick", "Keys", "Part"])), audio_track_name="Bass"))
        for p, r in zip(pairs, align_pairs(pairs)):
            assert len(r.placed) == len(p.notes)
            assert [q.id for q in r.placed] == [n.id for n in p.notes]
            out = apply(p.notes, r)
            assert [(n.id, n.pitch, n.velocity) for n in out] == [(n.id, n.pitch, n.velocity) for n in p.notes]
            for q, n in zip(r.placed, p.notes):
                assert q.how in ("onset", "uniform", "kept")
                assert np.isfinite(q.beat) and np.isfinite(q.dur_beats) and q.dur_beats > 0
                if q.how == "kept":
                    assert q.beat == n.beat and q.dur_beats == n.dur_beats
            assert r.moved + r.kept == len(p.notes)
            assert r.changed == any(q.beat != n.beat or q.dur_beats != n.dur_beats for q, n in zip(r.placed, p.notes))


def _pad(seed=1, dur=40.0, attack=0.25):
    """Legato triads with slow swells; the stem also carries a quiet click (5–9 kHz, above the pad's harmonics) at
    each change, so the song map can place it — but there are no clear attacks in the pad itself."""
    rng = np.random.default_rng(seed)
    ev, t = [], 1.0
    tri = [(60, 64, 67), (62, 65, 69), (57, 60, 64), (59, 62, 67), (55, 59, 62)]
    while t < dur - 3:
        gap = 0.25 * rng.integers(2, 8)
        for p in tri[rng.integers(len(tri))]:
            ev.append((t, p, gap + 0.3))
        t += gap
    x = S.tones(ev, dur, floor=3e-3, attack=attack, seed=seed).astype(np.float64)
    L = int(0.03 * S.SR44)
    for t0 in sorted({e[0] for e in ev}):
        i = int(round(t0 * S.SR44))
        n = S._band(rng.standard_normal(L), S.SR44, 5000, 9000)
        x[i:i + L] += 0.05 * n / np.max(np.abs(n)) * np.exp(-np.arange(L) / (0.004 * S.SR44))
    return x.astype(np.float32), ev


def test_soft_part_keeps_uniform(tmp_path):
    for seed in (0, 1):
        x, ev = _pad(seed)
        audio = _audio(tmp_path, f"pad{seed}", x)
        notes = S.midi(ev, seed=seed + 3)
        r = align_pairs([PairInput(notes=notes, clip=S.clip(40.0), audio=audio, tempo=BPM, midi_clip_name="Pad")])[0]
        assert r.kind == "pitched"
        assert r.fit["verdict"] != "fail"  # the map placed it …
        assert r.stats["groups_confident"] < validate.GROUPS_CONFIDENT  # … but the pad has no clear attacks
        assert r.method in ("uniform", "original")
        assert not any(q.how == "onset" for q in r.placed)
        if r.method == "uniform":
            assert all(q.how == "uniform" for q in r.placed) and "clear attack" in r.method_reason


def test_uniform_is_the_parts_own_shift(tmp_path):
    """Sloppy pad MIDI (soft attacks, ±30 ms jitter, 25 ms late): the uniform candidate is the part's own measured
    shift — its notes' current times + their median offset to the nearest flux peaks + the correction — not the
    map's. It lands within ±5 ms of the MIDI's actual offset (25 ms + its median jitter). Alone, the correction is his
    FIXBIAS (no drums): the ~4 ms left is FIXBIAS against this stem's own detector lag."""
    for seed in (0, 1, 2):
        x, ev = _pad(seed)
        audio = _audio(tmp_path, f"pad{seed}", x)
        notes = S.midi(ev, seed=seed + 3, offset=0.025)
        truth = {n.id: e[0] for n, e in zip(notes, ev)}
        jitter = np.median([n.beat * SPB - truth[n.id] for n in notes]) - 0.025
        (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(40.0), audio=audio, tempo=BPM, midi_clip_name="Pad")])
        assert r.method == "uniform" and r.stats["uniform_from"] == "flux" and r.stats["flux_notes"] >= 8, seed
        ideal = -(0.025 + jitter)  # the shift that puts the MIDI's median on the attacks
        assert abs(r.stats["shift_ms"] / 1000 - ideal) < 0.005, seed
        assert abs(np.median(_err(r, notes, ev))) < 0.005, seed
        assert all(q.dur_beats == pytest.approx(n.dur_beats, abs=1e-9) for q, n in zip(r.placed, notes))  # lengths kept


def test_uniform_falls_back_to_the_map(tmp_path):
    """Fewer than 8 notes with a flux peak within ±50 ms: the uniform candidate is the map path (map + dt +
    correction), or no move when the map wasn't trusted; mode="fit2" is always his map path."""
    t = np.arange(20) * 0.5 + 1.0
    L = np.full(20, 0.2)
    pred = t + 0.020
    peaks = t[:5] - 0.010  # five notes have a peak: too few
    for pk in (np.zeros(0), peaks):
        u, lu, st = pipeline.uniform_candidate(t, L, pred, L * 1.01, 0.0146, pk)
        assert st["uniform_from"] == "map" and np.allclose(u, pred + 0.0146) and np.allclose(lu, L * 1.01)
    u, _, st = pipeline.uniform_candidate(t, L, pred, L, 0.0146, np.zeros(0), basis="identity")
    assert st["uniform_from"] == "none" and np.allclose(u, t)
    all_peaks = t - 0.010
    u, lu, st = pipeline.uniform_candidate(t, L, pred, L * 1.01, 0.0146, all_peaks)
    assert st["uniform_from"] == "flux" and np.allclose(u, t - 0.010 + 0.0146) and np.allclose(lu, L)
    # the flux placement 160 ms from a trusted map's: the map path; without a trusted map, the (capped) flux shift
    u, _, st = pipeline.uniform_candidate(t, L, t + 0.15, L, 0.0146, all_peaks)
    assert st["uniform_from"] == "map" and st["flux_vs_map_ms"] == pytest.approx(-160.0)
    u, _, st = pipeline.uniform_candidate(t, L, t + 0.15, L, 0.0146, all_peaks, basis="identity")
    assert st["uniform_from"] == "flux"
    u, _, st = pipeline.uniform_candidate(t, L, pred, L, 0.0146, all_peaks, mode="fit2")
    assert st["uniform_from"] == "map" and np.allclose(u, pred + 0.0146)
    # a pad whose MIDI is 120 ms late: no flux peak near its notes, so the map (which finds the 120 ms) places it
    x, ev = _pad(0)
    audio = _audio(tmp_path, "pad_late", x)
    notes = S.midi(ev, seed=3, offset=0.12)
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(40.0), audio=audio, tempo=BPM, midi_clip_name="Pad")])
    assert r.stats["flux_notes"] < 8 and r.stats["uniform_from"] == "map"
    assert r.method == "uniform" and abs(np.median(_err(r, notes, ev))) < 0.015


def test_flux_shift_capped_and_not_a_neighbour(tmp_path):
    """A dense 16th-note part: 30 ms late, its own flux shift recovers it; one 16th + 30 ms late, every note finds
    its neighbour's peak at a plausible shift, which disagrees with the map (that found the real offset): the map
    path. A shift past 60 ms is never the part's own."""
    x, ev = S.kit(30.0, seed=5)
    audio = _audio(tmp_path, "dense", x)
    hats = [(t, p, 0.1) for t, p, _ in ev if p == S.HAT]
    for off, want in ((0.030, "flux"), (SPB / 4 + 0.030, "map")):
        notes = S.midi(hats, seed=2, offset=off, jitter=0.01)
        (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Hats",
                                      kind="drums")])
        assert r.stats["uniform_from"] == want, off
        if want == "flux":  # the uniform candidate removes the 30 ms (± the jitter's median and the lag's)
            assert abs(r.stats["shift_ms"] + 30.0) < 5.0
        else:
            assert abs(r.stats["flux_vs_map_ms"]) > 100  # the neighbour, one 16th from the map's placement
            assert abs(r.stats["shift_ms"] + 155.0) < 6.0  # the map path takes the real offset
    # the cap: 9 of 20 notes have a peak 45 ms early, all have one 90 ms early. The first pass finds −45 ms; centred
    # there, the median walks to −90 ms: past 60 ms, so no own shift
    t = np.arange(20) * 0.5 + 1.0
    peaks = np.sort(np.concatenate([t[:9] - 0.045, t - 0.090]))
    assert pipeline.flux_shift(t, peaks) == (None, 20)
    assert pipeline.flux_shift(t, t - 0.045)[0] == pytest.approx(-0.045)


def test_few_notes_keep_original(drums_wav):
    """Review Focus 2: 5 notes are too little evidence; the timing is kept and the result says so."""
    audio, ev, _ = drums_wav
    notes = S.midi(ev[10:15], seed=2)
    r = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Fill",
                               has_drum_rack=True)])[0]
    assert r.method == "original" and not r.changed and _unchanged(r, notes)
    assert "onsets" in r.method_reason and r.moved == 0
    codes = [f["code"] for f in r.flags]
    assert "too_few_notes" in codes and "low_confidence" not in codes


def test_notes_beyond_audio_untouched(tmp_path):
    """Review Focus 3: MIDI longer than the audio clip (and starting before it): those notes are left exactly as they
    are and reported; the rest are aligned; nothing is stretched to fit."""
    x, ev = S.kit(32.0, seed=7)
    ev = [(t, p, 0.1) for t, p, _ in ev]
    audio = _audio(tmp_path, "drums20", x[:int(20 * S.SR44)])  # the stem stops at 20 s
    clip = S.clip(20.0, start_beat=4.0, start_marker=2.0)  # the clip plays the file from 2 s, at beat 4 (= 2 s)
    notes = S.midi(ev, seed=8)
    r = align_pairs([PairInput(notes=notes, clip=clip, audio=audio, tempo=BPM, midi_clip_name="Drums",
                               has_drum_rack=True)])[0]
    outside = [n for n in notes if not (4.0 <= n.beat <= clip.end_time and n.beat * SPB < 20.0)]
    assert len(outside) > 20 and r.beyond == len(outside)
    by = {q.id: q for q in r.placed}
    for n in outside:
        q = by[n.id]
        assert q.how == "kept" and q.t is None and q.beat == n.beat and q.dur_beats == n.dur_beats
    f = next(f for f in r.flags if f["code"] == "beyond_audio")
    assert f["count"] == len(outside) and sorted(f["ids"]) == sorted(n.id for n in outside)
    assert r.method == "onset"
    inside = [n for n in notes if n not in outside]
    truth = {n.id: e[0] for n, e in zip(notes, ev)}
    err = np.array([by[n.id].beat * SPB - truth[n.id] for n in inside])
    assert np.median(np.abs(err)) < 0.003
    assert max(by[n.id].beat for n in inside) * SPB < 20.0 + 0.05  # nothing pulled past the audio


def test_wrong_audio_changes_nothing(tmp_path, drums_wav):
    """Review Focus 1: the part isn't in the audio, or the audio is silent → low confidence, nothing changes, said:
    neither the fit nor the clip's current position lines up (no_fit_no_placement; mode="fit2": low_confidence)."""
    _, ev, _ = drums_wav
    notes = S.midi(ev, seed=6)
    rng = np.random.default_rng(3)
    ch = S.chords(25, seed=9)
    cases = {"noise": (rng.standard_normal(int(30 * S.SR44)) * 0.1).astype(np.float32),
             "silent": np.zeros(int(30 * S.SR44), np.float32),
             "keys": S.tones(ch, 30.0)}
    for name, x in cases.items():
        audio = _audio(tmp_path, name, x)
        r = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                   has_drum_rack=True)])[0]
        assert not r.changed and _unchanged(r, notes), name
        assert r.method == "original" and r.moved == 0 and r.confidence == "low", name
        assert any(f["code"] == "no_fit_no_placement" and "right audio" in f["message"] for f in r.flags), name
        assert not any(f["code"] == "low_confidence" for f in r.flags), name


def test_loose_midi_is_not_called_wrong_audio(drums_wav, monkeypatch):
    """A fit that fails only on its timing z while its strength (far above luck) and beat margin are high: the audio
    is the right one and the MIDI's timing too loose to place. When the clip's own position fails its check too
    (here: forced, REAL_ON_ATTACK = inf), nothing changes, said so, not "is it the right audio?". Strength in the range of
    luck, or a margin near 1, is still the wrong-audio message. When the clip sits on its audio, its own placement
    is aligned (local mode), whatever the failed fit."""
    audio, ev, _ = drums_wav
    notes = S.midi(ev, seed=6)
    real = pipeline.fit.fit_song
    share = validate.REAL_ON_ATTACK
    monkeypatch.setattr(validate, "REAL_ON_ATTACK", math.inf)

    def failing(z, strength, margin):
        def fit_song(parts, *a, **k):
            m = real(parts, *a, **k)
            m.parts[0].update(verdict="fail", z=z, strength=strength, beat_margin=margin)
            return m
        return fit_song

    for (z, strength, margin), loose in (((1.4, 30.0, 2.5), True), ((1.9, 2 * pipeline.fit.LUCK, 1.2), True),
                                          ((1.4, 8.6, 2.5), False), ((1.4, 30.0, 1.1), False)):
        monkeypatch.setattr(pipeline.fit, "fit_song", failing(z, strength, margin))
        (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                      has_drum_rack=True)])
        assert r.method == "original" and not r.changed and r.confidence == "low"
        codes = {f["code"]: f["message"] for f in r.flags}
        if loose:
            assert "no_fit_no_placement" not in codes and "right audio" not in r.method_reason
            assert "too loose for a confident fit" in codes["too_loose"] and codes["too_loose"] == r.method_reason
        else:
            assert "too_loose" not in codes and "check it's the right audio" in codes["no_fit_no_placement"]
    monkeypatch.setattr(validate, "REAL_ON_ATTACK", share)
    for z, strength, margin in ((1.4, 30.0, 2.5), (1.4, 8.6, 2.5)):
        monkeypatch.setattr(pipeline.fit, "fit_song", failing(z, strength, margin))
        (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                      has_drum_rack=True)])
        assert r.stats["basis"] == "identity" and r.method == "onset" and r.changed and r.confidence == "medium"
        assert {"too_loose", "low_confidence", "no_fit_no_placement"}.isdisjoint(f["code"] for f in r.flags)
        assert np.median(np.abs(_err(r, notes, ev))) < 0.003


def test_correction_is_measured(tmp_path, drums_wav):
    """The uniform correction is the onset detector's lag (attack found − nearest flux peak), pooled over the drum and
    single-voice parts' notes on an attack; per-pitch parts never count; under 8 such notes, his FIXBIAS."""
    r = lambda kind, env, lags: dict(kind=kind, envelope=env, lags=np.asarray(lags))  # noqa: E731
    rs = [r("drums", "drum bands", [0.018] * 20), r("pitched", "single voice (bass)", [0.012] * 10)]
    assert correction_sources(rs) == [0, 1] and correction(rs) == pytest.approx(0.018)  # pooled: 20 + 10 notes
    rs = [r("pitched", "per-pitch harmonics", [0.03] * 50), r("pitched", "single voice (vocals)", [0.011] * 9), None]
    assert correction_sources(rs) == [1] and correction(rs) == pytest.approx(0.011)
    rs = [r("pitched", "per-pitch harmonics", [0.03] * 50), r("drums", "drum bands", [0.02] * 7)]
    assert correction(rs) == pitched.FIXBIAS == 0.0146  # 7 notes: too few
    d_audio, d_ev, _ = drums_wav
    ch = S.chords(25, seed=4)
    k_audio = _audio(tmp_path, "keys", S.tones(ch, 30.0))
    d_notes, k_notes = S.midi(d_ev, seed=6), S.midi(ch, seed=7)
    rd, rk = align_pairs([
        PairInput(notes=d_notes, clip=S.clip(30.0), audio=d_audio, tempo=BPM, midi_clip_name="Drums", has_drum_rack=True),
        PairInput(notes=k_notes, clip=S.clip(30.0), audio=k_audio, tempo=BPM, midi_clip_name="Keys")])
    assert rd.stats["correction_source"] == rk.stats["correction_source"] == "Drums"
    assert rk.stats["correction_sources"] == [0] and rk.stats["correction_notes"] > 100
    assert rk.stats["correction_ms"] == pytest.approx(rd.stats["detector_lag_ms"], abs=0.01)
    assert "detector_lag_ms" not in rk.stats  # a per-pitch part doesn't measure it
    # keys alone: nothing eligible, so his 14.6 ms
    (rk1,) = align_pairs([PairInput(notes=k_notes, clip=S.clip(30.0), audio=k_audio, tempo=BPM, midi_clip_name="Keys")])
    assert rk1.envelope == "per-pitch harmonics"
    assert rk1.stats["correction_source"] == "FIXBIAS" and rk1.stats["correction_ms"] == 14.6
    # a single-voice line alone measures its own
    ev = S.melody(70, seed=3)
    b_audio = _audio(tmp_path, "bass", S.tones(ev, ev[-1][0] + 2.0))
    (rb,) = align_pairs([PairInput(notes=S.midi(ev, seed=4, group=False, scale=(0.5, 1.2)), clip=S.clip(b_audio.duration),
                                   audio=b_audio, tempo=BPM, midi_clip_name="Line", audio_track_name="Bass")])
    assert rb.envelope == "single voice (bass)" and rb.stats["correction_source"] == "Line"
    assert rb.stats["correction_ms"] == rb.stats["detector_lag_ms"]


def test_correction_is_the_detector_lag(drums_wav, monkeypatch):
    """Wherever the map puts the drums (here also 30 ms early or late), the correction is the detector's lag as
    measured directly on the signal (true attack − nearest flux peak; his half-rise point sits ~1 ms before a burst)."""
    audio, ev, _ = drums_wav
    notes = S.midi(ev, seed=6)
    direct = float(np.median(pipeline.detector_lags(np.array([e[0] for e in ev]), audio.flux())))
    assert 0.012 < direct < 0.025
    real = pipeline.fit.fit_song
    got = {}
    for shift in (0.0, 0.03, -0.03):
        def fit_song(parts, *a, shift=shift, **k):
            m = real(parts, *a, **k)
            m.offset += shift  # the map misplaces the part by tens of ms
            m.anchors = None
            return m
        monkeypatch.setattr(pipeline.fit, "fit_song", fit_song)
        (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                      has_drum_rack=True)])
        got[shift] = r.stats["correction_ms"] / 1000
        assert abs(got[shift] - direct) < 0.0025, shift
    assert max(got.values()) - min(got.values()) < 0.0005


def test_keys_with_drums_land_on_the_attacks(tmp_path, drums_wav):
    """Drums + keys: the drums' detector lag corrects the keys, re-anchored on their own flux peaks: their median
    error is within ±3 ms of the true attacks, seed after seed."""
    d_audio, d_ev, _ = drums_wav
    d_notes = S.midi(d_ev, seed=6)
    for seed in (4, 5, 7):
        ch = S.chords(25, seed=seed)
        k_audio = _audio(tmp_path, f"keys{seed}", S.tones(ch, 30.0))
        k_notes = S.midi(ch, seed=seed + 3)
        _, rk = align_pairs([
            PairInput(notes=d_notes, clip=S.clip(30.0), audio=d_audio, tempo=BPM, midi_clip_name="Drums", has_drum_rack=True),
            PairInput(notes=k_notes, clip=S.clip(30.0), audio=k_audio, tempo=BPM, midi_clip_name="Keys")])
        assert rk.method == "onset" and rk.stats["refine"]["reanchor"]["anchor"] == "flux", seed
        assert abs(np.median(_err(rk, k_notes, ch))) < 0.003, seed


def test_pitched_lag_removed_in_product(tmp_path):
    """Per-pitch keys: his method (mode="fit2") leaves every note early by his envelope's lag; the product re-anchors
    them per window class to their own flux peaks plus the correction (here his FIXBIAS: no drums)."""
    errs = {}
    for seed in (4, 6):
        ch = S.chords(25, seed=seed)
        audio = _audio(tmp_path, f"keys{seed}", S.tones(ch, 30.0))
        notes = S.midi(ch, seed=seed + 3)
        for mode in ("product", "fit2"):
            (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Keys")],
                               mode=mode)
            assert r.method == "onset" and r.stats["correction_ms"] == 14.6
            e = _err(r, notes, ch)
            errs[(seed, mode)] = float(np.median(e))
            for g in pitched.groups_of([n.beat for n in notes]):  # chords still move together
                assert len({r.placed[k].beat for k in g}) == 1
            if mode == "product":
                assert set(r.stats["refine"]["reanchor"]["groups"]) >= {"1024"}
            else:
                assert "reanchor" not in r.stats["refine"]
        assert -0.025 < errs[(seed, "fit2")] < -0.010  # his: ~16 ms early on clean tones
        assert abs(errs[(seed, "product")]) < 0.003  # on the flux peaks + FIXBIAS: no lag


def test_results_in_song_beats(tmp_path, drums_wav):
    """An MP3-like pad and a clip that starts mid-song from a trimmed start: the aligned notes land on the attacks
    in song beats (beat = start_time + (analysis + pad − start_marker) · tempo / 60)."""
    _, ev, x = drums_wav
    pad = 2257 / 44100
    audio = _audio(tmp_path, "d", x)
    clip = S.clip(30.0, start_beat=32.0, start_marker=0.0, pad=pad)
    truth = [32.0 + (t + pad) * BPM / 60 for t, _, _ in ev]
    rng = np.random.default_rng(2)
    notes = [Note(id=k, pitch=p, velocity=100.0, beat=b + rng.uniform(-0.06, 0.06), dur_beats=0.2)
             for k, (b, (_, p, _)) in enumerate(zip(truth, ev))]
    (r,) = align_pairs([PairInput(notes=notes, clip=clip, audio=audio, tempo=BPM, midi_clip_name="Drums",
                                  has_drum_rack=True)])
    assert r.method == "onset"
    err = np.array([q.beat - b for q, b in zip(r.placed, truth)]) * SPB
    assert np.median(np.abs(err)) < 0.003


def test_mp3_and_its_live_render_side_by_side(tmp_path, drums_wav):
    """One song, two files: an MP3 stem (Live plays it 51 ms after its decode) and a WAV that Live rendered from such
    an MP3 (consolidated: the pad is in the file, so Live plays the WAV as is). The two MIDI clips share one timing
    error (30 ms early in Live time). Each pair's own pad puts both on their attacks, by the same move in song time."""
    _, ev, x = drums_wav
    pad = 2257 / 44100
    rendered = np.concatenate([np.zeros(round(pad * S.SR44), np.float32), x])  # what Live plays, pad included
    mp3_like = _audio(tmp_path, "drums_mp3", x)
    wav = _audio(tmp_path, "drums_render", rendered)
    kick = [e for e in ev if e[1] == S.KICK]
    hats = [e for e in ev if e[1] == S.HAT]
    notes = {k: S.midi(part, seed=i, jitter=0.005, offset=pad - 0.03) for i, (k, part) in
             enumerate((("kick", kick), ("hats", hats)))}
    rs = align_pairs([PairInput(notes=notes["kick"], clip=S.clip(30.0, pad=pad), audio=mp3_like, tempo=BPM,
                                kind="drums", midi_clip_name="Kick"),
                      PairInput(notes=notes["hats"], clip=S.clip(30.0 + pad), audio=wav, tempo=BPM, kind="drums",
                                midi_clip_name="Hats")])
    moves = []
    for r, (k, part) in zip(rs, (("kick", kick), ("hats", hats))):
        truth = {n.id: e[0] + pad for n, e in zip(notes[k], part)}  # Live time of each attack, both files
        err = np.array([q.beat * SPB - truth[q.id] for q in r.placed])
        assert r.changed and np.median(np.abs(err)) < 0.003, (k, np.median(err))
        moves.append(np.median([(q.beat - n.beat) * SPB for q, n in zip(r.placed, notes[k])]))
    assert abs(moves[0] - moves[1]) < 0.003 and abs(moves[0] - 0.03) < 0.005, moves


def test_audio_decoded_once(tmp_path, drums_wav, monkeypatch):
    """Two pairs on one file share its decode and envelopes; the 20 kHz mono is decode.load's."""
    _, ev, x = drums_wav
    path = S.write(tmp_path / "shared.wav", x)
    loads, envs = [], []
    real_native, real_env = decode.load_native, dsp.onset_env
    monkeypatch.setattr(decode, "load_native", lambda p: loads.append(p) or real_native(p))
    monkeypatch.setattr(dsp, "onset_env", lambda s: envs.append(1) or real_env(s))
    audio = Audio.load(path)
    kick = [e for e in ev if e[1] == S.KICK]
    hats = [e for e in ev if e[1] == S.HAT]
    rs = align_pairs([PairInput(notes=S.midi(kick, seed=1), clip=S.clip(30.0), audio=audio, tempo=BPM, kind="drums",
                                midi_clip_name="Kick"),
                      PairInput(notes=S.midi(hats, seed=2), clip=S.clip(30.0), audio=audio, tempo=BPM, kind="drums",
                                midi_clip_name="Hats")])
    assert len(loads) == 1 and len(envs) == 1
    assert all(r.method == "onset" for r in rs)
    mono, _ = decode.load(path)
    assert np.array_equal(audio.mono(), mono)


def test_flags_span_and_bars(tmp_path):
    x, ev = S.kit(48.0, seed=21)
    ev = [(t, p, 0.1) for t, p, _ in ev]
    # the MIDI covers the first 40 % of the stem only
    audio = _audio(tmp_path, "long", x)
    part = [e for e in ev if e[0] < 19.0]
    r = align_pairs([PairInput(notes=S.midi(part, seed=2), clip=S.clip(48.0), audio=audio, tempo=BPM,
                               midi_clip_name="Drums", has_drum_rack=True)])[0]
    f = next(f for f in r.flags if f["code"] == "not_spanning")
    assert "may not be transcribed" in f["message"] and f["audio_len_s"] == pytest.approx(48.0, abs=0.1)
    # bars 11–14 (20–28 s) of the stem are another pattern: those bars are flagged, the opening isn't
    y, _ = S.kit(48.0, seed=22)
    x2 = x.copy()
    x2[int(20 * S.SR44):int(28 * S.SR44)] = y[int(20 * S.SR44):int(28 * S.SR44)]
    audio = _audio(tmp_path, "swapped", x2)
    r = align_pairs([PairInput(notes=S.midi(ev, seed=2), clip=S.clip(48.0), audio=audio, tempo=BPM,
                               midi_clip_name="Drums", has_drum_rack=True)])[0]
    f = next(f for f in r.flags if f["code"] == "check_bars")
    bars = {b for a, z in f["bars"] for b in range(a, z + 1)}
    assert {11, 12, 13, 14} <= bars and not bars & {1, 2, 3} and "check these bars" in f["message"]


def test_span_is_the_clips_not_the_files(tmp_path):
    """"Doesn't span the audio" is measured against what the audio clip plays (its markers), not the whole file: a
    48 s stem trimmed to its first 20 s is spanned by MIDI over those 20 s; one playing 10–30 s of the file is not
    spanned by MIDI over its first 8 s, and the message counts from the clip's start."""
    x, ev = S.kit(48.0, seed=21)
    ev = [(t, p, 0.1) for t, p, _ in ev]
    audio = _audio(tmp_path, "long", x)
    head = [e for e in ev if e[0] < 19.5]
    (r,) = align_pairs([PairInput(notes=S.midi(head, seed=2), clip=S.clip(20.0), audio=audio, tempo=BPM,
                                  midi_clip_name="Drums", has_drum_rack=True)])
    assert r.fit["spans_audio"] and not any(f["code"] == "not_spanning" for f in r.flags)
    assert r.fit["audio_span_s"] == [0.0, 20.0] and r.fit["audio_len_s"] == pytest.approx(20.0)
    # the clip plays the file from 10 s to 30 s, at song beat 0; the MIDI covers its first 8 s
    part = [(t - 10.0, p, L) for t, p, L in ev if 10.0 <= t < 18.0]
    (r,) = align_pairs([PairInput(notes=S.midi(part, seed=2), clip=S.clip(30.0, start_marker=10.0), audio=audio,
                                  tempo=BPM, midi_clip_name="Drums", has_drum_rack=True)])
    f = next(f for f in r.flags if f["code"] == "not_spanning")
    assert r.fit["audio_span_s"] == [10.0, 30.0] and f["audio_len_s"] == pytest.approx(20.0)
    assert "of the 20 s the audio clip plays" in f["message"] and f["message"].startswith("the MIDI covers 0–8 s")


def test_shift_not_trusted_starts_from_the_midi(drums_wav, monkeypatch):
    """Repeating material can leave the map unable to tell the MIDI's placement from one a beat or a bar away. A map
    that would move notes by more than half a beat without verdict OK isn't followed: the note-by-note pass starts
    from the MIDI's own placement. With verdict OK both candidates follow the map (the part's own flux shift
    disagrees with it, so it isn't used) and need a clear gain, else nothing moves."""
    audio, ev, _ = drums_wav
    notes = S.midi(ev, seed=6)
    real = pipeline.fit.fit_song

    def shifted(verdict):
        def fit_song(parts, *a, **k):
            m = real(parts, *a, **k)
            m.offset += 2 * SPB  # the map says: two beats later
            m.anchors = None
            m.parts[0]["verdict"] = verdict
            return m
        return fit_song

    monkeypatch.setattr(pipeline.fit, "fit_song", shifted("check"))
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                  has_drum_rack=True)])
    assert r.stats["basis"] == "identity" and r.stats["map_move_ms"] > 900
    assert any(f["code"] == "shift_not_trusted" for f in r.flags)
    assert r.method == "onset" and np.median(np.abs(_err(r, notes, ev))) < 0.003
    monkeypatch.setattr(pipeline.fit, "fit_song", shifted("OK"))
    monkeypatch.setattr(validate, "REAL_ON_ATTACK", math.inf)  # the map path (with the clip's position: test_placement)
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                  has_drum_rack=True)])
    assert r.stats["basis"] == "map"
    # the onset candidate follows the map; the part's own flux shift disagrees with that map, so the uniform
    # candidate takes the map path too; both would move notes by a period without a clear gain: nothing moves
    assert r.stats["uniform_from"] == "map" and abs(r.stats["flux_vs_map_ms"]) > 900
    assert r.method == "original" and not r.changed and "was not kept" in r.method_reason
    assert any(f["code"] == "correction_refused" for f in r.flags)


@pytest.fixture(scope="module")
def kit40(tmp_path_factory):
    """A 40 s random kit on which the map's verdict is "check" (beat margin ≈ 1.5, z ≈ 2.5) wherever the MIDI sits."""
    d = tmp_path_factory.mktemp("kit40")
    x, ev = S.kit(40.0, seed=11)
    return Audio.load(S.write(d / "kit40.wav", x)), [(t, p, 0.1) for t, p, _ in ev]


def test_far_off_midi_changes_nothing(kit40):
    """MIDI displaced by more than half a beat, under a fit that is only fair (verdict check): from the MIDI's own
    placement the note-by-note pass would snap every note onto the wrong bar's attacks (only 40–75 % of its note
    groups find one, against all of them from the map's). Nothing changes, and the result says how far off it sits.
    On this dense kit 40–66 % of the displaced notes still meet some attack, so the clip's position passes its check
    (validate.placement_passes) and the pass ran from both placements: the map's evidence still decides."""
    audio, ev = kit40
    for off in (0.3, 1.0, 3.0, 10.0):
        notes = S.midi(ev, seed=6, offset=off)
        (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(40.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                      has_drum_rack=True)])
        assert r.stats["placement_real"], off
        assert r.fit["verdict"] == "check" and r.confidence == "medium", off
        assert r.method == "original" and not r.changed and _unchanged(r, notes), off
        assert r.stats["basis"] == "far" and r.stats["conf_map"] >= pipeline.PLACED_CONF > r.stats["conf_identity"]
        f = next(f for f in r.flags if f["code"] == "far_off")
        assert abs(f["beats"] + off / SPB) < 0.15, off  # the audio plays it earlier
        q = max(0.25, round(abs(f["beats"]) * 4) / 4)
        assert f"the MIDI sits about {q:g} beats after where the audio plays it" in r.method_reason, r.method_reason
        assert "move the clip there, then align again" in r.method_reason and f["message"] == r.method_reason
        assert not {"shift_not_trusted", "not_spanning", "check_bars"} & {f["code"] for f in r.flags}
    # earlier than the audio: "before"
    notes = S.midi(ev, seed=6, offset=-1.0)
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(40.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                  has_drum_rack=True)])
    assert r.method == "original" and not r.changed and "about 2 beats before where" in r.method_reason


def test_far_off_on_the_map_path(kit40, monkeypatch):
    """The same displaced MIDI with its position failing the check (forced): the map path's arbiter (_refine) holds
    it as far off, as before local mode."""
    audio, ev = kit40
    monkeypatch.setattr(validate, "REAL_ON_ATTACK", math.inf)
    for off in (1.0, 3.0):
        notes = S.midi(ev, seed=6, offset=off)
        (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(40.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                      has_drum_rack=True)])
        assert not r.stats["placement_real"] and "bases" not in r.stats, off
        assert r.stats["basis"] == "far" and r.method == "original" and not r.changed and _unchanged(r, notes), off
        f = next(f for f in r.flags if f["code"] == "far_off")
        assert abs(f["beats"] + off / SPB) < 0.15 and f["message"] == r.method_reason, off


def test_placement_unsure_on_the_map_path(drums_wav, monkeypatch):
    """A fair map (verdict check) that would move the part two beats, and MIDI too loose (±50 ms) for its own
    placement to find PLACED_CONF of its attacks, while the map's finds even fewer; its position fails the check
    (forced): neither placement can be trusted, so nothing changes (placement_unsure), and the report says so."""
    audio, ev, _ = drums_wav
    notes = S.midi(ev, seed=6, jitter=0.05)
    real = pipeline.fit.fit_song

    def two_beats_later(parts, *a, **k):
        m = real(parts, *a, **k)
        m.offset += 2 * SPB
        m.anchors = None
        m.parts[0]["verdict"] = "check"
        return m

    monkeypatch.setattr(pipeline.fit, "fit_song", two_beats_later)
    monkeypatch.setattr(validate, "REAL_ON_ATTACK", math.inf)
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Drums",
                                  has_drum_rack=True)])
    assert not r.stats["placement_real"] and r.stats["basis"] == "unsure"
    assert r.stats["conf_identity"] < pipeline.PLACED_CONF and r.stats["conf_map"] < pipeline.PLACED_CONF
    assert r.method == "original" and not r.changed and _unchanged(r, notes) and r.confidence == "medium"
    f = next(f for f in r.flags if f["code"] == "placement_unsure")
    assert f["message"] == r.method_reason and r.method_reason.startswith("the fit can't tell where this MIDI belongs")
    assert "about 2 beats later" in r.method_reason and "check that the clip sits over the audio" in r.method_reason
    assert not {"far_off", "shift_not_trusted", "not_spanning", "check_bars"} & {f["code"] for f in r.flags}


def _repeating_kit(bars=16, seed=31):
    """One random 1-bar pattern (2 s at 120 BPM) played `bars` times from 0.5 s: [(t, pitch, 0.1)]."""
    x1, ev1 = S.kit(2.5, seed=seed, start=0.5)
    pat = x1[int(0.5 * S.SR44):int(2.5 * S.SR44)]
    x = np.concatenate([np.zeros(int(0.5 * S.SR44), np.float32)] + [pat] * bars)
    return x, [(t + 2.0 * k, q, 0.1) for k in range(bars) for t, q, _ in ev1 if t < 2.5]


def test_identity_basis_on_a_repeating_tie(tmp_path, monkeypatch):
    """Repeating material: a map one bar later (verdict check) finds the attacks as well as the MIDI's own placement.
    The clip's position passes its check, so the pass runs from both: from the map's placement validation refuses
    the bar's move (over half a beat without verdict OK), so that basis has no result ("original"), and the clip's own
    basis lands the notes on their attacks: it is kept (choose_basis). With the check failing (forced), the map
    path's arbiter decides instead: the MIDI's own placement finds PLACED_CONF of its note groups' attacks, so the
    pass starts from there. The MIDI leaves out the stem's last bar on purpose: with it, the map one bar later puts
    that bar past the audio's end, the map is implausible, and the part goes to local mode (or, with the check
    failing, is held) instead of the comparison this test is about."""
    x, ev = _repeating_kit()
    ev = [e for e in ev if e[0] < 30.5]
    audio = _audio(tmp_path, "loop", x)
    real = pipeline.fit.fit_song

    def a_bar_later(parts, *a, **k):
        m = real(parts, *a, **k)
        m.offset, m.scale = 4 * SPB, 1.0  # a bar later than the MIDI (the real fit may itself land a bar off here)
        m.anchors = None
        m.parts[0]["verdict"] = "check"
        return m

    monkeypatch.setattr(pipeline.fit, "fit_song", a_bar_later)
    share = validate.REAL_ON_ATTACK
    for seed in (6, 7, 8):
        notes = S.midi(ev, seed=seed)

        def run(notes=notes, seed=seed):
            (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(audio.duration), audio=audio, tempo=BPM,
                                          midi_clip_name="Drums", has_drum_rack=True)])
            assert r.stats["basis"] == "identity" and r.stats["map_implausible"] is False, seed
            assert any(f["code"] == "shift_not_trusted" for f in r.flags), seed
            assert not any(f["code"] == "far_off" for f in r.flags), seed
            assert r.method == "onset" and np.median(np.abs(_err(r, notes, ev))) < 0.003, seed
            return r

        monkeypatch.setattr(validate, "REAL_ON_ATTACK", share)
        r = run()
        b = r.stats["bases"]
        assert r.stats["placement_real"] and b["map"]["winner"] == "original" and b["identity"]["winner"] == "onset"
        monkeypatch.setattr(validate, "REAL_ON_ATTACK", math.inf)  # the check fails: the map path's arbiter
        r = run()
        assert not r.stats["placement_real"] and "bases" not in r.stats
        assert r.stats["conf_identity"] >= pipeline.PLACED_CONF


def test_fit2_uniform_is_his_fixbias_path(tmp_path):
    """mode="fit2": a pitched part's uniform candidate is his refine_pitched.py FIXBIAS path, lengths and all — on
    legato chords whose repeated keys abut (his cap 5 ms before the next same-key note, 20 ms floor)."""
    import shutil

    from test_refine import REF, _read_mid, _run, _write_mid
    if not REF.exists():
        pytest.skip("needs the owner's private reference scripts (reference/alignment, not in the public repo)")
    x, ev = _pad(1)
    audio = _audio(tmp_path, "pad_fit2", x)
    notes = S.midi(ev, seed=4, scale=None, offset=0.025)  # 25 ms late: his uniform correction wins
    notes = [Note(n.id, n.pitch, n.velocity, round(n.beat * 960) / 960, round(n.dur_beats * 960) / 960) for n in notes]
    (r,) = align_pairs([PairInput(notes=notes, clip=S.clip(40.0), audio=audio, tempo=BPM, midi_clip_name="Pad")],
                       mode="fit2")
    assert r.method == "uniform" and r.stats["correction_ms"] == 14.6  # his drift rule may fire; his pass is linear
    by = {}
    for n in notes:
        by.setdefault(n.pitch, []).append(n)
    assert any(a.beat + a.dur_beats > b.beat for ns in by.values() for a, b in zip(ns, ns[1:]))  # keys abut/overlap
    # his script on the same notes, envelopes and map (SPB = scale · s/beat, OFF = offset, DT = the part's dt)
    his = tmp_path / "src"
    shutil.copytree(REF, his)
    (his / "cache").mkdir()
    for p, e in audio.pitch(sorted({n.pitch for n in notes})).items():
        e.astype(np.float32).tofile(his / "cache" / f"p_{p}.db")
    _write_mid(tmp_path / "in.mid", [(n.beat, n.dur_beats, n.pitch, int(n.velocity)) for n in notes])
    spb, off, dt = r.fit["scale"] * SPB, r.fit["offset_ms"] / 1000, r.fit["dt_ms"] / 1000
    _run(his, "refine_pitched.py", tmp_path / "in.mid", tmp_path / "none.wav", tmp_path / "out.mid", "p", spb, off, dt,
         0.0, env={"FIXBIAS": "0.0146"})
    lspb = 60 / 122.00013732910156  # his output tempo
    got = sorted((round(q.t / lspb * 960), max(1, round((q.t + q.length) / lspb * 960)) - round(q.t / lspb * 960), n.pitch)
                 for q, n in zip(r.placed, notes))
    want = sorted((s0, L, p) for s0, L, p, _ in _read_mid(tmp_path / "out.mid"))
    assert len(got) == len(want)
    assert all(abs(a[0] - b[0]) <= 1 and abs(a[1] - b[1]) <= 1 and a[2] == b[2] for a, b in zip(got, want))
    capped = [q for q, n in zip(r.placed, notes) if q.length < n.dur_beats * SPB - 1e-6]
    assert capped  # his cap shortened the abutting notes


def test_fit2_drums_are_his_refine_drums(tmp_path):
    """mode="fit2": the drum pass is his refine_drums.py on his input — the MIDI as placed, in Live seconds from the
    clip start (analysis + pad; here an MP3's 2257 samples) — on the same envelopes, tick for tick."""
    import shutil

    from test_refine import REF, _read_mid, _run, _write_mid
    if not REF.exists():
        pytest.skip("needs the owner's private reference scripts (reference/alignment, not in the public repo)")
    T = 122.00013732910156  # his scripts' tempo: the song's, so his t = beat·60/T is the clip's Live seconds
    pad = 2257 / 44100
    x, ev = S.kit(30.0, bpm=T, seed=11)
    audio = _audio(tmp_path, "drums_mp3", x)
    clip = S.clip(30.0, bpm=T, pad=pad)
    raw = S.midi([(t, p, 0.1) for t, p, _ in ev], bpm=T, seed=12, offset=pad)  # made in Live: attack + pad
    _write_mid(tmp_path / "in.mid", [(n.beat, n.dur_beats, n.pitch, int(n.velocity)) for n in raw])
    notes = [Note(k, p, float(v), s0 / 960, L / 960) for k, (s0, L, p, v) in enumerate(_read_mid(tmp_path / "in.mid"))]
    pi = PairInput(notes=notes, clip=clip, audio=audio, tempo=T, midi_clip_name="Drums", has_drum_rack=True)
    ps = [pipeline._prepare(pi)]
    song = pipeline._fit(ps, "fit2")
    ps[0].fit = dict(song.parts[0])
    assert ps[0].fit["verdict"] != "fail" and ps[0].inside.all()
    pipeline._refine(ps[0], song, "fit2")
    assert np.allclose(ps[0].pred, [n.beat * 60 / T for n in notes])  # his t = b·SPB
    his = tmp_path / "src"
    shutil.copytree(REF, his)
    (his / "cache").mkdir()
    for b, (chain, win) in dsp.BANDS.items():
        audio.band(chain, win).astype(np.float32).tofile(his / "cache" / f"k_{b}.db")
    rep = _run(his, "refine_drums.py", tmp_path / "in.mid", tmp_path / "out.mid", "k", pad)
    spb = 60 / T
    ours = []
    for (t, L, _), n in zip(ps[0].cand, notes):
        s0 = round((t + pad) / spb * 960)
        ours.append((s0, max(s0 + 1, round((t + pad + L) / spb * 960)) - s0, n.pitch, int(n.velocity)))
    assert sorted(ours) == _read_mid(tmp_path / "out.mid")
    assert rep["moved_to_onset"] == ps[0].rstats["moved"]
    # his output beat, (t + PAD)·T/60 from the clip start, is ClipTime.to_beat of the pass's analysis time
    t = np.array([c[0] for c in ps[0].cand])
    assert np.allclose(clip.to_beat(t), (t + pad) * T / 60)


def test_fit2_drum_uniform_follows_the_map(drums_wav, monkeypatch):
    """mode="fit2": the drums' uniform candidate is his FIXBIAS path — the song map (linear map + dt) plus 14.6 ms —
    not the MIDI as placed: move the map 30 ms and the candidate moves 30 ms."""
    audio, ev, _ = drums_wav
    notes = S.midi(ev, seed=6)
    pi = PairInput(notes=notes, clip=S.clip(30.0), audio=audio, tempo=BPM, midi_clip_name="Drums", has_drum_rack=True)
    (r0,) = align_pairs([pi], mode="fit2")
    real = pipeline.fit.fit_song

    def later(parts, *a, **k):
        m = real(parts, *a, **k)
        m.offset += 0.030
        return m

    monkeypatch.setattr(pipeline.fit, "fit_song", later)
    (r1,) = align_pairs([pi], mode="fit2")
    assert r0.stats["uniform_from"] == r1.stats["uniform_from"] == "map" and r1.stats["correction_ms"] == 14.6
    assert r1.stats["shift_ms"] - r0.stats["shift_ms"] == pytest.approx(30.0, abs=0.01)
    mapped = r0.fit["offset_ms"] / 1000 + r0.fit["scale"] * np.array([n.beat * SPB for n in notes]) + r0.fit["dt_ms"] / 1000
    assert r0.stats["shift_ms"] == pytest.approx(np.median(mapped - np.array([n.beat * SPB for n in notes])) * 1000 + 14.6,
                                                 abs=0.01)


def test_drum_fallback_is_map_free(tmp_path, monkeypatch):
    """A song map tilted by its fit on sloppy MIDI (scale ≈ 1.002, ~60 ms over 30 s) used to leave the drum notes
    without a confident attack at prediction + bias, ~40 ms late, and the whole onset candidate was refused. Now they
    sit at their current time + the part's own measured shift: the onset candidate wins, and those notes are within
    ±5 ms of their MIDI times moved by the part's true shift."""
    T = 122.00013732910156
    pad = 2257 / 44100
    x, ev = S.kit(30.0, bpm=T, seed=11)
    audio = _audio(tmp_path, "tilt", x)
    clip = S.clip(30.0, bpm=T, pad=pad)
    notes = S.midi([(t, p, 0.1) for t, p, _ in ev], bpm=T, seed=12, offset=pad)
    pi = PairInput(notes=notes, clip=clip, audio=audio, tempo=T, midi_clip_name="Drums", has_drum_rack=True)
    monkeypatch.setattr(validate, "REAL_ON_ATTACK", math.inf)  # the map's pass (from the clip's own it isn't tilted)
    (r,) = align_pairs([pi])
    assert r.stats["basis"] == "map"
    assert abs(r.fit["scale"] - 1) > 0.001  # the tilted map of the case
    assert r.method == "onset" and r.stats["refine"]["fallback_shift_ms"] is not None
    truth = np.array([e[0] for e in ev])
    cur = np.asarray(clip.to_analysis(np.array([n.beat for n in notes])))
    true_shift = np.median(truth - cur)  # what moves the MIDI onto the attacks, on median
    weak = [k for k, q in enumerate(r.placed) if q.how == "uniform"]
    assert len(weak) >= 10
    for k in weak:
        assert abs(r.placed[k].t - (cur[k] + true_shift)) < 0.005
    on = [k for k, q in enumerate(r.placed) if q.how == "onset"]
    assert np.median(np.abs(np.array([r.placed[k].t for k in on]) - truth[on])) < 0.003
    # his drum pass (fit2) keeps his prediction + bias for those notes
    ps = [pipeline._prepare(pi)]
    song = pipeline._fit(ps, "fit2")
    ps[0].fit = dict(song.parts[0])
    pipeline._refine(ps[0], song, "fit2")
    assert ps[0].rstats["fallback_shift_ms"] is None


def test_fit2_audio_length_is_his_envelopes(drums_wav, monkeypatch):
    """fit2's audio length L is the envelope's (frames × 5 ms, his env_for), not the file's: it sets his coarse spb
    grid (on House2, the file's 390.8151 s against his 390.815 s moved spb by 1e-7 and flipped his drift rule)."""
    from audial_live.align import fit as fit_mod
    audio, ev, _ = drums_wav
    seen = []
    real = fit_mod.fit_song

    def spy(parts, *a, **kw):
        seen.append((kw.get("mode"), [p.audio_len for p in parts]))
        return real(parts, *a, **kw)

    monkeypatch.setattr(fit_mod, "fit_song", spy)
    audio = Audio(audio.x[:len(audio.x) - 37], audio.sr, audio.fmt, audio.path)  # not a whole number of 5 ms frames
    notes = S.midi(ev, seed=6)
    for mode in ("fit2", "product"):
        align_pairs([PairInput(notes=notes, clip=S.clip(audio.duration), audio=audio, tempo=BPM, kind="drums")],
                    mode=mode)
    assert seen[0] == ("fit2", [len(audio.flux()) * dsp.HS]) and seen[1] == ("product", [audio.duration])
    assert len(audio.flux()) * dsp.HS != audio.duration
