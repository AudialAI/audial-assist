"""Align MIDI to audio for one song: the design's steps 3–7 on data already read from Live (Task 5 reads and writes).

For every pair (a MIDI clip and the audio it was made from):
1. each note's start in analysis seconds of the audio file (ClipTime); notes outside the audio are left exactly as
   they are and reported;
2. the kind of part (kind.part_kind) and its envelopes: drum bands (kind.drum_band, his House2 filters), or per pitch
   (dsp.pitch_env), or one single-voice envelope (dsp.MONO, window 160) when the audio's names say bass / vocals and
   the MIDI is one note at a time;
3. the song map: all pairs fitted together with their weights (fit.fit_song); a note's prediction is
   map(x) + the part's dt;
4. the note-by-note pass (drums.refine / pitched.refine) → the "onset" candidate;
5. the measured uniform correction (`correction`, controller ruling): the onset detector's lag, independent of
   where the map put any part — over the drum and single-voice parts' notes placed on an attack, the median of
   (attack found by the per-note pass − the nearest flux peak, dsp.onset_env z > 1.5, within ±50 ms). The map + dt
   puts notes on the flux; this moves them onto the attacks. Per-pitch parts never measure it (their envelope's own
   lag); with fewer than 8 such notes, pitched.FIXBIAS → the "uniform" candidate (`uniform_candidate`): the part's
   own measured shift, map-free (its notes' current times + the median offset to their nearest flux peaks + the
   correction, current lengths) when 8 or more notes have a flux peak within ±50 ms, else map + dt + correction;
6. per-pitch parts: the note-by-note result re-anchored per window class to the part's own flux peaks plus the
   correction (pitched.reanchor), which removes his harmonic envelope's lag, keeps his note-to-note timing, and
   doesn't depend on where the map put the part;
7. validation (validate.judge) picks "onset", "uniform" or "original" per part; lengths follow the winner.
Results come back in song beats through the same ClipTime.

Where step 4 starts (product, the author's local mode, 2026-11-26): before the song map, each part's current position is
checked: it passes ("real") when at least validate.REAL_ON_ATTACK of its notes over the audio already sit on an attack
(validate.placement_passes) and at least 8 notes sit over the audio. Its z against wrong offsets
(validate.placement_z; a drum part's on its kick and snare bands, validate.drum_placement_z) is reported only. The map
is unusable for a part when there is none, its verdict is fail, or it is implausible (map_implausible: notes over half
a beat outside the audio). Usable and the position failing: the map path, unchanged (_refine, with its far-off
arbiter). Usable and passing: the pass from both placements, each validated, and the one finding more attacks is kept
(on a tie the notes' own, basis "identity"), unless the map's evidence says the clip sits far off (as _refine's
arbiter). Unusable and passing: the pass from where the notes are (local mode, flag own_placement); when validation
finds nothing better, the clip is left as it was (flag no_better_fit, a neutral reason). Neither: the clip is held
(basis "none", flag no_fit_no_placement). The pad is ClipTime's on every path.

mode="fit2" is his method as he ran it, for parity: his song map (fit.fit_song mode="fit2"); his per-note passes
exactly (drums/pitched mode="fit2") on his inputs — drums on the MIDI as placed in Live seconds from the clip start
(his refine_drums uses no map: t = beat·SPB, i.e. analysis + pad), pitched on his linear map + DT (refine_pitched
takes SPB OFF DT, even when fit2 finds drift); the uniform candidate his FIXBIAS path, "the song map plus a uniform
correction" (linear map + DT + FIXBIAS, with his FIXBIAS lengths for pitched parts); no re-anchoring, no placement
check and no identity basis. Validation still picks per part.

Each audio file is decoded once (`Audio.load`, decode.load_native); its 20 kHz mono and envelopes are derived from
that load and cached on the object, so pairs that share a file share the work.
"""
from __future__ import annotations

import math
import os
import statistics as stt
from dataclasses import dataclass, field

import numpy as np

from . import decode, drums, dsp, fit, kind, pitched, validate
from .timemap import ClipTime
from .types import Note, Placed

SOURCE_MIN = validate.MIN_ONSETS  # the detector lag needs at least this many source notes, else FIXBIAS
DRUM_WEIGHT, PITCHED_WEIGHT = 2.0, 1.0  # his songs.json: drums weighted most
MONO_WIN = 160  # his single-voice envelope window (samples at 20 kHz)
WEAK_Z, OFF_MS = 2.0, 25.0  # his weak/off residual windows (fit2: z < 2 or |resid| > 25 ms) → "check these bars"
LOOSE_STRENGTH = 2 * fit.LUCK  # a failed fit this strong (far above luck: unrelated audio measured ≤ 8.6) with a clear
#                                beat margin failed on its timing z alone: the right audio, the MIDI's timing too loose
LOOSE_TEXT = ("the MIDI's timing is too loose for a confident fit: the audio matches it overall, but its notes are "
              "spread too widely around the audio's attacks to place them, so nothing was changed")
# Local mode (the author's rule, 2026-11-26): the map is implausible for a part when it puts more than max(2, 1 %) of the
# notes that sit over the audio more than half a beat before its start or after its end (as tools/align.py's edges).
IMPLAUSIBLE_MIN, IMPLAUSIBLE_FRAC = 2, 0.01
HOLD_TEXT = ("neither the song's tempo fit nor the clip's current position lines up with this audio, so nothing was "
             "changed: move the clip onto its audio (or check it's the right audio) and run it again")
OWN_TEXT = ("enough of the clip's notes are already near the audio's attacks, so the alignment started from where "
            "it sits")  # true whatever came of it (moved or left as it was; written, refused or a dry run)
OWN_FAILED = f"the song's tempo fit didn't hold for this part, but {OWN_TEXT}"
OWN_OUTSIDE = f"the song's tempo fit would put this part's notes outside the audio, but {OWN_TEXT}"
# local mode, and validation kept the notes where they are: the position isn't called wrong (not the hold text)
NO_BETTER_TEXT = "aligning from the clip's current position didn't find a better fit, so it was left as it was"
MOVED_S = 1e-4  # s: a start that changed by less is not counted as moved
LENGTH_S = 1e-3  # s: a length that changed by less is not counted as changed


@dataclass(eq=False)
class Audio:
    """One decoded audio file (decode.load_native), shared by every pair that uses it. x: (frames, channels) float32
    at the file's rate sr; fmt: ffmpeg's sample format (for his band filters). Envelopes are computed on first use."""
    x: np.ndarray
    sr: int
    fmt: str
    path: str = ""
    _cache: dict = field(default_factory=dict, repr=False)

    @classmethod
    def load(cls, path: str) -> Audio:
        x, sr, fmt = decode.load_native(path)
        return cls(x, int(sr), fmt, str(path))

    @property
    def duration(self) -> float:
        """Seconds of audio in the file (analysis time runs from 0 to this)."""
        return len(self.x) / float(self.sr)

    def mono(self) -> np.ndarray:
        """The 20 kHz mono analysis signal (= decode.load of the same file)."""
        if "mono" not in self._cache:
            self._cache["mono"] = dsp.resample(dsp.downmix(self.x), self.sr, dsp.SR)
        return self._cache["mono"]

    def flux(self) -> np.ndarray:
        """His onset envelope (core.c env, 5 ms frames)."""
        if "flux" not in self._cache:
            self._cache["flux"] = dsp.onset_env(self.mono())
        return self._cache["flux"]

    def band(self, chain: list[tuple[str, float]], win: int) -> np.ndarray:
        """His `ffmpeg -af <chain> -ac 1 -ar 20000 | bandenv WIN` (1 ms frames), at the file's own rate and format."""
        key = ("band", tuple(chain), int(win))
        if key not in self._cache:
            sig = dsp.band_signal(self.x, self.sr, chain, self.fmt) if chain else self.mono()
            self._cache[key] = dsp.band_env(sig, win)
        return self._cache[key]

    def pitch(self, pitches: list[int]) -> dict[int, np.ndarray]:
        """His pitchenv (2 ms frames), per pitch."""
        have = self._cache.setdefault("pitch", {})
        need = [p for p in dict.fromkeys(int(p) for p in pitches) if p not in have]
        if need:
            have.update(dsp.pitch_env(self.mono(), need))
        return {int(p): have[int(p)] for p in pitches}


@dataclass(eq=False)
class PairInput:
    """One MIDI clip and the audio to align it to, as read from Live.

    notes: the MIDI clip's notes (Live's note ids), start and length in song beats.
    clip: the audio clip's time model (ClipTime.from_info of the audio clip, with its file's pad).
    audio: the decoded file (Audio.load; pass the same object to every pair that uses that file).
    tempo: the song tempo (BPM); time_sig: (numerator, denominator) for bar lengths and bar numbers.
    midi_clip_name, midi_track_name, audio_track_name, audio_clip_name, file_name: the names that decide the kind (in
      that order, kind.part_kind) and the single-voice filter (the audio's three, kind.mono_filter); file_name defaults
      to the audio file's base name.
    has_drum_rack: a Drum Rack on the MIDI track (→ drums).
    pad_names: drums: MIDI pitch → the Drum Rack pad's name (its band, kind.drum_band).
    kind: "drums" | "pitched" when the request says so, else None (decided from the signals above).
    weight: the part's weight in the song fit; None → 2 for drums, 1 for pitched (his songs.json)."""
    notes: list[Note]
    clip: ClipTime
    audio: Audio
    tempo: float
    time_sig: tuple[int, int] = (4, 4)
    midi_clip_name: str = ""
    midi_track_name: str = ""
    audio_track_name: str = ""
    audio_clip_name: str = ""
    file_name: str = ""
    has_drum_rack: bool = False
    pad_names: dict[int, str] = field(default_factory=dict)
    kind: str | None = None
    weight: float | None = None


@dataclass
class PairResult:
    """What the alignment did to one pair, for writing and reporting.

    name: the MIDI clip's name (or its track's).
    placed: one Placed per input note, in the input's order: new start / length in song beats, and how it was placed.
    changed: any note's start or length differs from the input (False → write nothing).
    kind, kind_reason: drums | pitched, and which signal decided it.
    envelope: what the note-by-note pass listened to: "drum bands" | "per-pitch harmonics" | "single voice (bass)" |
      "single voice (vocals)" ("" when it didn't run).
    method: the candidate that won — "onset" (note by note) | "uniform" (one correction for the part) | "original";
      method_reason: why, in plain words.
    confidence: "high" (fit verdict OK) | "medium" (check; or the clip's own placement, the map unusable) | "low"
      (fail, or no fit; or held).
    fit: the part's song-map report — verdict, z, beat_margin, strength, dt_ms, spans_audio, first_note_s,
      last_note_s (analysis s), audio_span_s (the analysis seconds the audio clip plays) and audio_len_s (its length),
      onsets — and the song's: song_z, song_beat_margin, scale, offset_ms, drift, searched.
      Empty when there was nothing to fit.
    moved / kept: notes whose start changed / didn't; median_ms / max_ms: how far the moved notes moved (song time,
      None when none moved); lengths_changed: notes whose length changed by 1 ms or more; beyond: notes outside the
      audio, left unchanged.
    flags: things to tell the producer, each {"code", "message", …data}: "beyond_audio" (count, ids), "check_bars"
      (bars: [[first, last], …] where the fit is weak or off), "not_spanning" (first_note_s, last_note_s,
      audio_len_s, audio_span_s: the notes don't reach both ends of what the audio clip plays, so the recording may
      not be fully transcribed), "too_few_notes" (onsets), "low_confidence" (fit2: nothing changed: wrong or silent
      audio?), "no_fit_no_placement" (product's, instead: neither the map nor the clip's own position lines up, so
      nothing was changed), "too_loose" (nothing changed: the fit failed on its timing z alone, with a strength and
      beat margin that say it is the right audio), "correction_refused" (a correction the evidence didn't support),
      "own_placement" (on_attack: the map was unusable but the clip's position passed its check, so the pass
      started from where it is), "no_better_fit" (why: validation's reason; in local mode nothing found a better fit
      than where the notes are, so nothing was changed: a neutral outcome, the position isn't called wrong),
      "shift_not_trusted" (move_ms: the map wanted to move the part by over half a beat without verdict
      OK, or the MIDI's own placement found more attacks, so the note-by-note pass started from there), "far_off"
      (beats: the map's big move wasn't certain, the placement near
      the MIDI found clearly fewer attacks than the map's, so the MIDI sits about that far from where the audio plays
      it — negative = late — and nothing was changed), "placement_unsure" (beats: the same big move, but neither
      placement found its attacks: nothing was changed).
    stats: the detail — notes, by_how ({onset, uniform, kept}), correction_ms (the run's detector lag, or FIXBIAS),
      correction_source (the source pairs' names joined by " + ", or "FIXBIAS"), correction_sources (their indices in
      the call), correction_notes (the lags pooled), detector_lag_ms (this pair's own, when it is eligible),
      uniform_from ("flux" | "map" | "none": how the uniform candidate was placed), flux_shift_ms and flux_notes
      (the part's median offset to its nearest flux peaks, and how many notes had one), flux_vs_map_ms, basis
      ("map" | "identity", when the note-by-note pass ran; "far" | "unsure" | "none" when it didn't, see _refine and
      _choose) and map_move_ms, conf_identity and conf_map (when the pass ran from both: the share of note groups
      the pass put on an attack from the MIDI's own placement and from the map's), bases (then: per basis, its
      validated winner, hits and start_move_ms), placement_on_attack and placement_real (product: the share of the
      notes on an attack where they sit, and whether the position passed its check, the gate), placement_z,
      placement_z_from ("flux", or the drum band it came from) and placement_z_bands (drums: the z of every band with 8
      notes or more; reported only), map_implausible (None when the map wasn't checked), far_beats, shift_ms (the
      overall correction of the "uniform" candidate), measures (validate's per candidate: hits, frac, mad_ms,
      med_ms), move_ms, onsets, groups_confident, refine (the pass's own stats)."""
    name: str
    placed: list[Placed]
    changed: bool
    kind: str
    kind_reason: str
    envelope: str
    method: str
    method_reason: str
    confidence: str
    fit: dict
    moved: int
    kept: int
    median_ms: float | None
    max_ms: float | None
    lengths_changed: int
    beyond: int
    flags: list[dict]
    stats: dict


def _eligible(r: dict) -> bool:
    """A correction source is a drum part or a single-voice part: their envelopes (drum bands, the 160-sample band
    envelope) place attacks within a few ms; the per-pitch envelope's lag would carry into the correction."""
    return r.get("kind") == "drums" or str(r.get("envelope", "")).startswith("single voice")


def detector_lags(attacks: np.ndarray, flux_env: np.ndarray) -> np.ndarray:
    """Per attack (s, found by the per-note pass): attack − the nearest flux peak (validate.peaks, z > 1.5) within
    ±50 ms; attacks without one are left out."""
    a = np.asarray(attacks, dtype=np.float64)
    pk = validate.peaks(flux_env)
    if not len(a) or not len(pk):
        return np.zeros(0)
    i = np.clip(np.searchsorted(pk, a), 1, max(len(pk) - 1, 1)) if len(pk) > 1 else np.zeros(len(a), dtype=np.intp)
    left, right = pk[np.maximum(i - 1, 0)], pk[i]
    near = np.where(np.abs(left - a) <= np.abs(right - a), left, right)
    d = a - near
    return d[np.abs(d) <= validate.NEAR]


def correction_sources(results: list[dict | None]) -> list[int]:
    """Indices of the parts whose lags count: drums, or pitched on the single-voice envelope. results: per part, None
    or {"kind", "envelope", "lags"} (lags: detector_lags of the part's notes placed on an attack)."""
    return [i for i, r in enumerate(results) if r and _eligible(r) and len(r.get("lags", ()))]


def correction(results: list[dict | None]) -> float:
    """The measured uniform correction (s): the median detector lag over every eligible part's lags, pooled;
    pitched.FIXBIAS when there are fewer than SOURCE_MIN of them."""
    lags = [float(v) for i in correction_sources(results) for v in results[i]["lags"]]
    return float(np.median(lags)) if len(lags) >= SOURCE_MIN else pitched.FIXBIAS


# An uncertain big move: the MIDI's own placement counts only when ≥ 90 % of its note groups find an attack from there.
# Measured on synthetic parts: in place with ±20–40 ms jitter 94–100 % (drums, chords, single voice; one instrument of
# a full kit too); displaced by half a beat to 20 beats 41–82 % (the attacks a dense pattern happens to have there);
# in place with ±50 ms jitter 81–88 %, too loose to tell from displaced, so left alone ("unsure").
PLACED_CONF = 0.9


def _sits_far(conf_identity: float, conf_map: float) -> bool:
    """The map's uncertain big move is right and the MIDI sits far off: its placement finds PLACED_CONF of the note
    groups' attacks and the MIDI's own clearly fewer."""
    return conf_map >= PLACED_CONF and conf_identity < conf_map / fit.FULL_GAIN


def _quarter_beats(beats: float) -> str:
    q = max(0.25, round(abs(beats) * 4) / 4)
    return f"{q:g} beat{'' if q == 1 else 's'}"


def far_text(beats: float) -> str:
    """Why a part that sits far from where the audio plays it was left alone. beats: where the audio plays it − where
    the MIDI sits (song beats; negative = the MIDI is late), shown to the nearest quarter beat."""
    return (f"the MIDI sits about {_quarter_beats(beats)} {'after' if beats < 0 else 'before'} where the audio plays "
            "it, so nothing was changed: move the clip there, then align again")


def unsure_text(beats: float, conf: float) -> str:
    """Why a part was left alone when neither the map's big move nor the MIDI's own placement is convincing."""
    return (f"the fit can't tell where this MIDI belongs: the song map suggests moving it about {_quarter_beats(beats)} "
            f"{'earlier' if beats < 0 else 'later'} but isn't certain, and where it sits only {conf:.0%} of its note "
            "groups find an attack, so nothing was changed: check that the clip sits over the audio it was made from")


FLUX_MIN = validate.MIN_ONSETS  # the part's own flux shift needs this many notes with a flux peak within ±50 ms
FLUX_ITER = 6  # re-centre the ±50 ms window on the running estimate (a fixed window truncates shifts near its width)
FLUX_MAX = 0.060  # s: the MIDI was made in place; a larger own shift isn't trusted (the map path takes it)
FLUX_AGREE = 0.040  # s: with a trusted map, the flux placement must agree with the map's this closely (median)


def flux_shift(t: np.ndarray, peaks: np.ndarray) -> tuple[float | None, int]:
    """The part's own placement against the audio, map-free: the median of (nearest flux peak − note) over the notes
    with a peak within ±50 ms of (note + the estimate so far), starting from 0 and re-centred until it settles.
    Returns (shift s or None, notes with a peak); None also when the shift passes FLUX_MAX."""
    t = np.asarray(t, dtype=np.float64)
    pk = np.asarray(peaks, dtype=np.float64)
    if not len(t) or not len(pk):
        return None, 0
    est, n = 0.0, 0
    for _ in range(FLUX_ITER):
        c = t + est
        i = np.clip(np.searchsorted(pk, c), 1, max(len(pk) - 1, 1)) if len(pk) > 1 else np.zeros(len(t), dtype=np.intp)
        left, right = pk[np.maximum(i - 1, 0)], pk[i]
        near = np.where(np.abs(left - c) <= np.abs(right - c), left, right)
        ok = np.abs(near - c) <= validate.NEAR
        n = int(ok.sum())
        if not n:
            return None, 0
        new = float(np.median(near[ok] - t[ok]))
        if abs(new) > FLUX_MAX:
            return None, n
        if abs(new - est) < 1e-4:
            est = new
            break
        est = new
    return est, n


def uniform_candidate(t_o: np.ndarray, L_o: np.ndarray, pred: np.ndarray, durs: np.ndarray, corr: float,
                      peaks: np.ndarray, *, basis: str = "map", mode: str = "product"
                      ) -> tuple[np.ndarray, np.ndarray, dict]:
    """The "uniform" candidate: one shift for the whole part, its current lengths.

    Product (controller ruling): the part's own measured shift, map-free — its notes' current analysis times t_o +
    the median of (nearest flux peak within ±50 ms − note) over the notes that have one (flux_shift) + corr (the
    detector lag), with the current lengths L_o — when at least FLUX_MIN notes have a peak, the shift is within
    FLUX_MAX, and (with a trusted map) it agrees with the map's placement within FLUX_AGREE: on a dense part, a MIDI
    one 16th off finds its neighbours' peaks at a plausible shift on the first pass, which only the map can tell.
    Otherwise the map path: pred (map + dt) + corr with the mapped lengths, or, when the map wasn't trusted (basis
    "identity"), no move at all. mode="fit2": his, map + dt + FIXBIAS (corr); the pipeline then takes a pitched
    part's lengths from his FIXBIAS path (pitched.refine). Returns (starts, lengths, stats: uniform_from "flux" |
    "map" | "none", flux_shift_ms, flux_notes, flux_vs_map_ms)."""
    sh, hits = flux_shift(t_o, peaks)
    st = dict(uniform_from="map", flux_shift_ms=None if sh is None else round(sh * 1000, 2), flux_notes=hits)
    if mode == "product" and sh is not None and hits >= FLUX_MIN:
        gap = float(np.median(t_o + sh - pred)) if len(t_o) else 0.0
        st["flux_vs_map_ms"] = round(gap * 1000, 1)
        if basis == "identity" or abs(gap) <= FLUX_AGREE:  # a neighbouring attack's peak would disagree with the map
            st["uniform_from"] = "flux"
            return t_o + sh + corr, L_o, st
    if basis == "identity" and mode == "product":
        st["uniform_from"] = "none"
        return t_o, L_o, st
    return pred + corr, durs, st


def map_implausible(mapped: np.ndarray, audio_len: float, half: float) -> bool:
    """The song map can't be right for this part: more than max(IMPLAUSIBLE_MIN, IMPLAUSIBLE_FRAC) of its notes
    (`mapped`: where the map + dt puts the notes that sit over the audio, analysis s) land more than `half` (half a
    beat) before the audio's start or after its end (`audio_len` s)."""
    m = np.asarray(mapped, dtype=np.float64)
    out = int(np.sum((m < -half) | (m > audio_len + half)))
    return out > max(IMPLAUSIBLE_MIN, IMPLAUSIBLE_FRAC * len(m))


def apply(notes: list[Note], result: PairResult) -> list[Note]:
    """The notes as the result would leave them: same ids, pitches, velocities and order; new starts and lengths."""
    by = {p.id: p for p in result.placed}
    return [Note(n.id, n.pitch, n.velocity, by[n.id].beat, by[n.id].dur_beats) for n in notes]


# --- internals

@dataclass(eq=False)
class _Pair:
    inp: PairInput
    name: str
    kind: str
    kind_reason: str
    x: np.ndarray  # per note: analysis start (NaN outside the audio)
    x_end: np.ndarray  # per note: analysis end (no clip limit)
    inside: np.ndarray  # bool per note
    beat_s: float  # analysis seconds per song beat (the clip's average)
    weight: float
    span: tuple[float, float]  # analysis seconds the audio clip plays (its markers), within the file
    fit: dict = field(default_factory=dict)
    song: fit.SongMap | None = None
    pred: np.ndarray | None = None
    durs: np.ndarray | None = None
    cand: list[tuple[float, float, str]] | None = None
    rstats: dict | None = None
    envelope: str = ""
    basis: str = ""  # "map" (song map + dt) | "identity" (the MIDI's own placement; the map's big move wasn't certain)
    #                  | "far" / "unsure" (the map's big move wasn't certain, and the pass couldn't start from the MIDI)
    far: float | None = None  # "far" / "unsure": where the map puts the part − where the MIDI sits (median, s)
    near: dict | None = None  # conf_identity / conf_map, when the map's big move wasn't certain
    map_move: float = 0.0  # s: the largest move the map + dt would make
    groups: list[list[int]] | None = None  # pitched: chord groups (indices into the inside notes)
    lags: np.ndarray | None = None  # eligible parts: detector lag of each note placed on an attack (s)
    envs: dict | None = None  # pitched: the envelopes the pass used, and their hop (s)
    hop: float = 0.0
    map_pred: np.ndarray | None = None  # the map's placement (map + dt) and lengths, for the uniform candidate; the
    map_durs: np.ndarray | None = None  # pass's own input (pred) differs from it only in fit2 drums (his raw input)
    # product, local mode (module doc):
    place_z: float | None = None  # validate.placement_z of the notes where they sit (None: not measured)
    place_from: str = ""  # … from the flux ("flux"), or a drum part's best band ("low" | "mid")
    place_bands: dict | None = None  # drums: the z of every band with enough notes (validate.drum_placement_z)
    on_attack: float | None = None  # … the share of them with a flux peak within ±50 ms (validate.measure)
    real: bool = False  # its position passes its check (validate.placement_passes: on_attack, ≥ MIN_ONSETS notes)
    implausible: bool | None = None  # the map would put notes outside the audio (map_implausible; None: not checked)
    local: bool = False  # the identity basis because the map was unusable (failed, missing or implausible)
    bases: list[_Basis] | None = None  # both starting points, when the placement is real and the map usable


@dataclass(eq=False)
class _Basis:
    """One starting point of the note-by-note pass and what the pass gave from there: "map" (song map + dt) or
    "identity" (the notes where they sit). pred / durs: the pass's input; map_pred / map_durs: the uniform candidate's
    placement (the same, in product mode)."""
    name: str
    pred: np.ndarray
    durs: np.ndarray
    map_pred: np.ndarray
    map_durs: np.ndarray
    cand: list
    rstats: dict

    @classmethod
    def of(cls, s: _Pair) -> _Basis:
        return cls(s.basis, s.pred, s.durs, s.map_pred, s.map_durs, s.cand, s.rstats)


def _secs(ct: ClipTime, beats: np.ndarray) -> np.ndarray:
    """Analysis seconds of song beats through the clip's time model, not limited to the clip (note ends)."""
    return np.asarray(ct._live_secs(np.asarray(beats, dtype=np.float64)), dtype=np.float64) - ct.pad


def _prepare(p: PairInput) -> _Pair:
    notes = p.notes
    beats = np.array([n.beat for n in notes], dtype=np.float64)
    ends = np.array([n.beat + n.dur_beats for n in notes], dtype=np.float64)
    x = np.asarray(p.clip.to_analysis(beats), dtype=np.float64) if len(notes) else np.zeros(0)
    x = np.where((x >= 0) & (x < p.audio.duration), x, np.nan)
    x_end = _secs(p.clip, ends) if len(notes) else np.zeros(0)
    inside = np.isfinite(x)
    file_name = p.file_name or os.path.basename(p.audio.path)
    names = [p.midi_clip_name, p.midi_track_name, p.audio_track_name, p.audio_clip_name, file_name]
    k, why = kind.part_kind(p.kind, p.has_drum_rack, names, [n.pitch for n in notes], [n.dur_beats for n in notes],
                            starts=[n.beat for n in notes], bpm=p.tempo)
    c = p.clip
    span = c.end_time - c.start_time
    beat_s = float(_secs(c, np.array([c.end_time]))[0] - _secs(c, np.array([c.start_time]))[0]) / span if span > 0 else 0
    if not beat_s > 0:
        beat_s = 60.0 / p.tempo
    w = p.weight if p.weight is not None else (DRUM_WEIGHT if k == "drums" else PITCHED_WEIGHT)
    a0, a1 = (float(v) for v in _secs(c, np.array([c.start_time, c.end_time])))
    span = (max(0.0, a0), min(p.audio.duration, a1))
    return _Pair(p, p.midi_clip_name or p.midi_track_name or "MIDI", k, why, x, x_end, inside, beat_s, float(w), span)


def _beats_per_bar(ts: tuple[int, int]) -> float:
    num, den = ts
    return num * 4.0 / den


def _fit(ps: list[_Pair], mode: str) -> fit.SongMap | None:
    if not ps:
        return None
    beat_s = float(np.median([s.beat_s for s in ps]))
    bar_s = beat_s * _beats_per_bar(ps[0].inp.time_sig)
    # fit2: his audio length is the envelope's (frames × 5 ms, fit2's env_for); it sets his coarse spb grid
    parts = [fit.Part(s.name, s.x[s.inside], s.inp.audio.flux(), s.weight,
                      len(s.inp.audio.flux()) * dsp.HS if mode == "fit2" else s.inp.audio.duration,
                      None if mode == "fit2" else s.span) for s in ps]
    try:
        return fit.fit_song(parts, bar_s=bar_s, beat_s=beat_s, mode=mode)
    except ValueError:
        return None


def _runner(s: _Pair, idx: np.ndarray, mode: str):
    """The note-by-note pass for this part's notes inside the audio (sets its envelope): run(pred, durs) → (cand,
    rstats), for the notes' predicted analysis starts and lengths."""
    p = s.inp
    notes = [p.notes[i] for i in idx]
    pitches = [n.pitch for n in notes]
    if s.kind == "drums":
        band_of = {q: kind.drum_band(q, p.pad_names.get(q)) for q in set(pitches)}
        bands = {b: p.audio.band(dsp.BANDS[b][0], dsp.BANDS[b][1]) for b in set(band_of.values())}
        s.envelope = "drum bands"
        anchor = s.x[idx] if mode == "product" else None
        return lambda pred, durs: drums.refine(pred, durs, pitches, bands, band_of, mode=mode, anchor=anchor)
    s.groups = groups = pitched.groups_of([n.beat for n in notes])
    filt = kind.mono_filter([p.audio_track_name, p.audio_clip_name, p.file_name or os.path.basename(p.audio.path)])
    if filt and kind.is_single_voice(notes, bpm=p.tempo):
        env = p.audio.band(dsp.MONO[filt], MONO_WIN)
        envs, hop = {q: env for q in set(pitches)}, drums.HOP
        s.envelope = f"single voice ({filt})"
    else:
        envs, hop = p.audio.pitch(pitches), dsp.PITCH_HOP / dsp.SR
        s.envelope = "per-pitch harmonics"
    s.envs, s.hop = envs, hop
    return lambda pred, durs: pitched.refine(pred, durs, pitches, groups, envs, hop, mode=mode)


def _refine(s: _Pair, song: fit.SongMap, mode: str) -> None:
    """The prediction and the note-by-note candidate for the notes inside the audio.

    The prediction is the song map plus the part's dt, unless the map would move a note by more than half a beat
    without verdict OK. Then the pass runs from both placements, the map's and the MIDI's own (as his drum pass reads
    it), and the share of note groups that find an attack in the part's own envelopes decides:
    - "identity" — the MIDI's own placement finds at least PLACED_CONF of them and no fewer than the map's / FULL_GAIN.
      On repeating material the map can't tell the right placement from one a beat or a bar away (a tie; its beat
      margin is ≈ 1, verdict check), and a part that is one instrument of the stem (kicks on a full kit) can put the
      map on the other instruments' attacks; the MIDI was made in place, so its own placement is the better start.
      Validation still runs.
    - "far" — the map's placement finds PLACED_CONF of them and the MIDI's own clearly fewer: the MIDI sits far from
      where the audio plays it, and from where it sits the pass would snap its notes onto the wrong bar's attacks.
    - "unsure" — neither: nothing to start from.
    With "far" or "unsure" there is no candidate and the part keeps its timing. (Not in mode="fit2", which follows his
    map.)"""
    idx = np.flatnonzero(s.inside)
    dt = s.fit["dt_ms"] / 1000
    x, x_end = s.x[idx], s.x_end[idx]
    run = _runner(s, idx, mode)
    if mode == "fit2":  # his flow: refine_drums reads the MIDI as placed (no map); refine_pitched his linear map + DT
        lin = lambda v: song.offset + song.scale * v + dt  # noqa: E731
        s.basis, s.map_move = "map", 0.0
        s.map_pred, s.map_durs = lin(x), np.maximum(lin(x_end) - lin(x), 1e-4)  # his FIXBIAS path: map + uniform
        if s.kind == "drums":  # his t = beat·SPB: Live seconds from the clip start, i.e. analysis + pad
            s.pred, s.durs = x + s.inp.clip.pad, np.maximum(x_end - x, 1e-4)
        else:
            s.pred, s.durs = s.map_pred, s.map_durs
        s.cand, s.rstats = run(s.pred, s.durs)
        return
    pred = song.map(x) + dt
    durs = np.maximum(song.map(x_end) + dt - pred, 1e-4)
    s.map_move = move = float(np.max(np.abs(pred - x)))
    s.basis, s.pred, s.durs = "map", pred, durs
    if move > validate.BIG_MOVE_BEATS * s.beat_s and s.fit["verdict"] != "OK":
        own = run(x.copy(), np.maximum(x_end - x, 1e-4))
        at_map = run(pred, durs)
        ci, cm = own[1]["groups_confident"], at_map[1]["groups_confident"]
        s.near = dict(conf_identity=round(ci, 3), conf_map=round(cm, 3))
        if ci >= PLACED_CONF and ci >= cm / fit.FULL_GAIN:
            s.basis, s.pred, s.durs = "identity", x.copy(), np.maximum(x_end - x, 1e-4)
            s.map_pred, s.map_durs = s.pred, s.durs
            s.cand, s.rstats = own
            return
        s.basis = "far" if _sits_far(ci, cm) else "unsure"
        s.far, s.pred, s.durs = float(np.median(pred - x)), None, None
        return
    s.map_pred, s.map_durs = s.pred, s.durs
    s.cand, s.rstats = run(s.pred, s.durs)


def _refine_both(s: _Pair, song: fit.SongMap) -> None:
    """Product, the clip's position passes its check (s.real) and the map is usable: the note-by-note pass from both
    starting points, the map's and the notes' own; _finish keeps the one whose validated result finds more attacks.
    The run's correction is measured on the map's (as _refine), so it doesn't depend on which is kept.

    Except when the map would move the part by over half a beat without verdict OK and its evidence says the MIDI sits
    far off (_sits_far, _refine's arbiter): then nothing is changed (basis "far"). The check passes a dense part
    displaced onto other attacks of its stem, and from there the pass would tighten it onto the wrong ones."""
    idx = np.flatnonzero(s.inside)
    dt = s.fit["dt_ms"] / 1000
    x, x_end = s.x[idx], s.x_end[idx]
    run = _runner(s, idx, "product")
    pred = song.map(x) + dt
    durs = np.maximum(song.map(x_end) + dt - pred, 1e-4)
    own, own_durs = x.copy(), np.maximum(x_end - x, 1e-4)
    s.map_move = float(np.max(np.abs(pred - x)))
    at_own, at_map = run(own, own_durs), run(pred, durs)
    ci, cm = at_own[1]["groups_confident"], at_map[1]["groups_confident"]
    s.near = dict(conf_identity=round(ci, 3), conf_map=round(cm, 3))
    if s.map_move > validate.BIG_MOVE_BEATS * s.beat_s and s.fit["verdict"] != "OK" and _sits_far(ci, cm):
        s.basis, s.far = "far", float(np.median(pred - x))
        return
    s.bases = [_Basis("identity", own, own_durs, own, own_durs, *at_own), _Basis("map", pred, durs, pred, durs, *at_map)]
    s.basis, s.pred, s.durs, s.map_pred, s.map_durs = "map", pred, durs, pred, durs
    s.cand, s.rstats = at_map


def _local(s: _Pair, song: fit.SongMap | None) -> None:
    """Product, local mode: the map is unusable but the clip sits on its audio, so the pass starts from where the notes
    are (validation then runs as usual; the pad is ClipTime's, both ways)."""
    idx = np.flatnonzero(s.inside)
    x, x_end = s.x[idx], s.x_end[idx]
    run = _runner(s, idx, "product")
    s.local = True
    s.basis, s.pred, s.durs = "identity", x.copy(), np.maximum(x_end - x, 1e-4)
    s.map_pred, s.map_durs = s.pred, s.durs
    if song is not None and s.fit:  # what the unusable map wanted, for the report
        s.map_move = float(np.max(np.abs(song.map(x) + s.fit["dt_ms"] / 1000 - x)))
    s.cand, s.rstats = run(s.pred, s.durs)


def _choose(s: _Pair, song: fit.SongMap | None) -> None:
    """Product: where the note-by-note pass starts (module doc, "local mode"). The map is usable when it exists, its
    verdict for the part isn't fail, and it is plausible (map_implausible). Usable and the clip's position failing its
    check (s.real): the map path as it always was (_refine, with its far-off arbiter); usable and passing: both
    (_refine_both); unusable and passing: the clip's own placement (_local); neither: basis "none", the clip is held.
    With fewer than MIN_ONSETS onsets the pass doesn't run (validation keeps the timing)."""
    usable = song is not None and s.fit["verdict"] != "fail"
    if usable:
        x = s.x[s.inside]
        s.implausible = map_implausible(song.map(x) + s.fit["dt_ms"] / 1000, s.inp.audio.duration,
                                        validate.BIG_MOVE_BEATS * s.beat_s)
        usable = not s.implausible
    onsets = s.fit["onsets"] if s.fit else len(fit.onsets(s.x[s.inside], s.beat_s))
    if onsets < validate.MIN_ONSETS:
        return
    if usable and not s.real:
        _refine(s, song, "product")
    elif usable:
        _refine_both(s, song)
    elif s.real:
        _local(s, song)
    else:
        s.basis = "none"


def choose_basis(results: list[tuple[str, str, int]], n: int) -> int:
    """Which basis to keep, when the pass ran from more than one (index into results: (basis name, validated winner,
    hits of the winner) each; n: the notes over the audio). A basis whose validated result is "original" is the clip
    unchanged: it has no result and doesn't compete on hits. No result from any: the clip's own ("identity"; nothing
    changes). One: that one. Both: the map's only with more hits than the clip's own by more than validate's
    counting slack (validate.slack), else the clip's own (it was made in place)."""
    if len(results) == 1:
        return 0
    names = [r[0] for r in results]
    own = names.index("identity") if "identity" in names else 0
    real = [i for i, r in enumerate(results) if r[1] != "original"]
    if not real:
        return own
    if len(real) == 1:
        return real[0]
    other = next(i for i in real if i != own)
    return other if results[other][2] > results[own][2] + validate.slack(n) else own


def _evaluate(s: _Pair, b: _Basis, corr: float, mode: str, pk: np.ndarray, verdict: str) -> dict:
    """The candidates from one basis and validation's choice among them: the uniform candidate (his FIXBIAS path in
    fit2), the re-anchored per-pitch result (product), validate.judge; and, to compare bases, the chosen result's hits
    (notes with a flux peak within ±50 ms, validate.measure) and how far the basis itself moves the notes (mean
    absolute s; 0 for the identity basis)."""
    notes, idx = s.inp.notes, np.flatnonzero(s.inside)
    t_o = s.x[idx]
    L_o = s.x_end[idx] - t_o
    cand, rstats = b.cand, b.rstats
    t_s = np.array([c[0] for c in cand])
    t_u, L_u, ustats = uniform_candidate(t_o, L_o, b.map_pred, b.map_durs, corr, pk, basis=b.name, mode=mode)
    if mode == "fit2" and s.kind == "pitched":  # his FIXBIAS path: lengths capped before the next same-key note
        fx, _ = pitched.refine(b.pred, b.durs, [notes[i].pitch for i in idx], s.groups, s.envs, s.hop,
                               fixbias=pitched.FIXBIAS, mode="fit2")
        t_u, L_u = np.array([o[0] for o in fx]), np.array([o[1] for o in fx])
    if mode == "product" and s.envelope == "per-pitch harmonics":  # his envelope's lag out, per window class
        pitches = [notes[i].pitch for i in idx]
        cand, ra = pitched.reanchor(cand, b.pred, b.durs, pitches, s.groups, pk, corr, t_u)
        rstats = dict(rstats, reanchor=ra)
        t_s = np.array([c[0] for c in cand])
    j = validate.judge(t_s, t_u, t_o, s.inp.audio.flux(), verdict, rstats["groups_confident"], beat_s=s.beat_s)
    won = {"onset": t_s, "uniform": t_u}.get(j["winner"], t_o)
    return dict(basis=b, cand=cand, rstats=rstats, t_s=t_s, t_u=t_u, L_u=L_u, ustats=ustats, j=j,
                hits=validate.measure(won, pk)["hits"], move=float(np.mean(np.abs(b.pred - t_o))) if len(t_o) else 0.0)


def _bars(s: _Pair, song: fit.SongMap) -> list[list[int]]:
    """His weak or off residual windows that hold this pair's notes, as bar ranges (1-based, song bars). His windows
    are 8 s wide every 4 s; each one stands for its own 4 s here (centre ± 2 s), so one weak window marks ~2 bars."""
    at = s.map_pred if s.map_pred is not None else s.pred
    if at is None or not len(at):
        return []
    bpb = _beats_per_bar(s.inp.time_sig)
    lo_b, hi_b = min(n.beat for n in s.inp.notes), max(n.beat for n in s.inp.notes)
    out: list[list[int]] = []
    for w in song.windows:
        if not (w["z"] < WEAK_Z or abs(w["resid_ms"]) > OFF_MS):
            continue
        a, b = w["t"] - fit.WIN_STEP / 2, w["t"] + fit.WIN_STEP / 2
        if not np.any((at >= a) & (at < b)):
            continue
        ba, bb = (float(v) for v in s.inp.clip.to_beat(np.array([a, b])))
        ba, bb = max(ba, lo_b), min(bb, hi_b)
        r = [int(math.floor(ba / bpb)) + 1, int(math.floor((bb - 1e-9) / bpb)) + 1]  # bb is the window's open end
        if out and r[0] <= out[-1][1] + 1:
            out[-1][1] = max(out[-1][1], r[1])
        else:
            out.append(r)
    return out


def _bar_text(bars: list[list[int]]) -> str:
    return ", ".join(f"{a}" if a == b else f"{a}–{b}" for a, b in bars)


def _finish(s: _Pair, corr: float, src: tuple[str, list[int], int], song: fit.SongMap | None, mode: str
            ) -> PairResult:
    p, notes = s.inp, s.inp.notes
    n = len(notes)
    flags: list[dict] = []
    idx = np.flatnonzero(s.inside)
    beyond = n - len(idx)
    if beyond:
        ids = [notes[i].id for i in range(n) if not s.inside[i]]
        flags.append(dict(code="beyond_audio", count=beyond, ids=ids,
                          message=(f"{beyond} notes lie" if beyond != 1 else "1 note lies") + " outside the audio and "
                                  f"{'were' if beyond != 1 else 'was'} left unchanged"))
    verdict = s.fit.get("verdict", "fail")
    hold = s.basis == "none"  # product: neither the map nor the clip's own placement to start from
    stats: dict = dict(notes=n, correction_ms=round(corr * 1000, 2), correction_source=src[0],
                       correction_sources=list(src[1]), correction_notes=src[2])
    if s.place_z is not None:
        stats.update(placement_z=round(s.place_z, 2), placement_z_from=s.place_from,
                     placement_on_attack=round(s.on_attack, 3), placement_real=s.real, map_implausible=s.implausible)
        if s.place_bands is not None:
            stats["placement_z_bands"] = {b: round(v, 2) for b, v in s.place_bands.items()}
    far = s.far is not None  # "far" or "unsure": the pass had nothing to start from
    if s.near is not None:
        stats.update(s.near)
    if far:
        stats.update(basis=s.basis, map_move_ms=round(s.map_move * 1000, 1), far_beats=round(s.far / s.beat_s, 2))
    if hold:
        stats["basis"] = s.basis
    if s.lags is not None:
        stats["detector_lag_ms"] = round(float(np.median(s.lags)) * 1000, 2) if len(s.lags) else None
    # the candidates, for the notes inside the audio
    t_o = s.x[idx]
    L_o = s.x_end[idx] - t_o
    t_u, L_u = t_o, L_o
    if s.cand is not None:
        pk = validate.peaks(p.audio.flux())
        # local mode: the clip's own placement is real, so its candidates are admissible as under a confident fit
        # (a move over half a beat can't come from it; tools/align.py refuses one anyway)
        evals = [_evaluate(s, b, corr, mode, pk, "OK" if s.local else verdict) for b in (s.bases or [_Basis.of(s)])]
        e = evals[choose_basis([(v["basis"].name, v["j"]["winner"], v["hits"]) for v in evals], len(idx))]
        b = e["basis"]
        s.basis, s.pred, s.durs, s.map_pred, s.map_durs = b.name, b.pred, b.durs, b.map_pred, b.map_durs
        s.cand, s.rstats, t_u, L_u, j = e["cand"], e["rstats"], e["t_u"], e["L_u"], e["j"]
        stats.update(e["ustats"])
        stats.update(basis=s.basis, map_move_ms=round(s.map_move * 1000, 1))
        if len(evals) > 1:
            stats["bases"] = {v["basis"].name: dict(winner=v["j"]["winner"], hits=v["hits"],
                                                    start_move_ms=round(v["move"] * 1000, 2)) for v in evals}
        if s.basis == "identity" and not s.local and s.map_move > validate.BIG_MOVE_BEATS * s.beat_s:
            flags.append(dict(code="shift_not_trusted", move_ms=round(s.map_move * 1000),
                              message=f"the song map suggested moving this part by up to {s.map_move * 1000:.0f} ms "
                                      + ("but wasn't certain (repeating material?)" if verdict != "OK" else
                                         "but the MIDI's own placement lines up at least as well with the audio")
                                      + ", so the MIDI's own placement was the starting point"))
        if s.local:
            flags.append(dict(code="own_placement", on_attack=round(s.on_attack, 3),
                              message=OWN_OUTSIDE if s.implausible else OWN_FAILED))
        stats.update(groups_confident=round(s.rstats["groups_confident"], 3), refine=s.rstats)
    else:
        j = validate.judge(t_o, t_o, t_o, np.zeros(0), verdict, 0.0, beat_s=s.beat_s)
    method, why = j["winner"], j["reason"]
    no_better = s.local and method == "original" and j["onsets"] >= validate.MIN_ONSETS  # local mode, nothing better
    if not len(idx):
        method, why = "original", "no notes lie over the audio, so nothing was moved"
    elif far:
        method, why = "original", (far_text(s.far / s.beat_s) if s.basis == "far" else
                                   unsure_text(s.far / s.beat_s, s.near["conf_identity"]))
    elif hold:
        method, why = "original", HOLD_TEXT
    elif no_better:
        why = NO_BETTER_TEXT
    loose = (verdict == "fail" and bool(s.fit) and s.fit["strength"] >= LOOSE_STRENGTH
             and s.fit["beat_margin"] > fit.OK_MARGIN and not s.local)
    if loose and len(idx) and j["onsets"] >= validate.MIN_ONSETS:
        why = LOOSE_TEXT
    stats.update(shift_ms=j["shift_ms"], measures=j["measures"], move_ms=j["move_ms"], onsets=j["onsets"])
    if len(idx) and j["onsets"] < validate.MIN_ONSETS:
        flags.append(dict(code="too_few_notes", onsets=j["onsets"], message=why))
    elif far:
        flags.append(dict(code="far_off" if s.basis == "far" else "placement_unsure", beats=round(s.far / s.beat_s, 2),
                          message=why))
    elif len(idx) and verdict == "fail" and loose:
        flags.append(dict(code="too_loose", message=why))
    elif hold:
        flags.append(dict(code="no_fit_no_placement", message=why))
    elif no_better:  # validation's own reason, for the detail
        flags.append(dict(code="no_better_fit", message=why, why=j["reason"]))
    elif len(idx) and verdict == "fail" and not s.local:
        flags.append(dict(code="low_confidence", message="the audio doesn't match this MIDI with confidence (is it "
                          "the right audio, and not silent?), so nothing was changed"))
    elif method == "original" and j["shift_ms"] is not None and abs(j["shift_ms"]) >= validate.MIN_CORRECTION * 1000:
        flags.append(dict(code="correction_refused", message=why))
    # placement
    placed: list[Placed] = []
    pos = {int(i): k for k, i in enumerate(idx)}
    for i, nt in enumerate(notes):
        k = pos.get(i)
        if k is None:
            placed.append(Placed(nt.id, None, None, "kept", nt.beat, nt.dur_beats))
            continue
        if method == "original":
            placed.append(Placed(nt.id, float(t_o[k]), float(L_o[k]), "kept", nt.beat, nt.dur_beats))
            continue
        if method == "onset":
            t, L, how = s.cand[k]
        else:
            t, L, how = float(t_u[k]), float(L_u[k]), "uniform"
        b0, b1 = (float(v) for v in p.clip.to_beat(np.array([t, t + L])))
        placed.append(Placed(nt.id, float(t), float(L), how, b0, b1 - b0))
    # counts, in song time
    spb = 60.0 / p.tempo
    moves = [abs(q.beat - nt.beat) * spb for q, nt in zip(placed, notes)]
    moved_ms = [m * 1000 for m, q in zip(moves, placed) if q.how != "kept" and m >= MOVED_S]
    lengths = sum(1 for q, nt in zip(placed, notes) if abs(q.dur_beats - nt.dur_beats) * spb >= LENGTH_S)
    changed = any(q.beat != nt.beat or q.dur_beats != nt.dur_beats for q, nt in zip(placed, notes))
    stats["by_how"] = {h: sum(1 for q in placed if q.how == h) for h in ("onset", "uniform", "kept")}
    # the fit's report and its flags
    fr: dict = {}
    if s.fit:
        f = s.fit
        fr = dict(verdict=f["verdict"], z=f["z"], beat_margin=f["beat_margin"], strength=f["strength"],
                  dt_ms=f["dt_ms"], spans_audio=f["spans_audio"], first_note_s=f["first_note_s"],
                  last_note_s=f["last_note_s"], audio_len_s=f["audio_len_s"], audio_span_s=f["audio_span_s"],
                  onsets=f["onsets"])
        if song is not None:
            fr.update(song_z=round(song.z, 2), song_beat_margin=round(song.beat_margin, 3), scale=song.scale,
                      offset_ms=round(song.offset * 1000, 2), drift=song.drift, searched=song.searched)
        # a part left alone because it sits far off: that is what to fix first; an implausible map's span and bars
        # are about where it would have put the notes
        if verdict != "fail" and not far and not s.implausible:
            if not f["spans_audio"]:  # in seconds from where the audio clip starts playing
                a0 = f["audio_span_s"][0]
                flags.append(dict(code="not_spanning", first_note_s=f["first_note_s"], last_note_s=f["last_note_s"],
                                  audio_len_s=f["audio_len_s"], audio_span_s=f["audio_span_s"],
                                  message=f"the MIDI covers {f['first_note_s'] - a0:.0f}–{f['last_note_s'] - a0:.0f} s "
                                          f"of the {f['audio_len_s']:.0f} s the audio clip plays: part of the "
                                          "recording may not be transcribed"))
            bars = _bars(s, song) if song is not None else []
            if bars:
                flags.append(dict(code="check_bars", bars=bars,
                                  message=f"the fit is weak or off around bar{'s' if len(bars) > 1 or bars[0][0] != bars[0][1] else ''} "
                                          f"{_bar_text(bars)}: check these bars"))
    conf = {"OK": "high", "check": "medium"}.get(verdict, "low")
    if s.local or hold:  # the clip's own placement, checked: medium; held: low
        conf = "medium" if s.local else "low"
    return PairResult(name=s.name, placed=placed, changed=changed, kind=s.kind, kind_reason=s.kind_reason,
                      envelope=s.envelope, method=method, method_reason=why, confidence=conf, fit=fr,
                      moved=len(moved_ms), kept=n - len(moved_ms),
                      median_ms=round(stt.median(moved_ms), 1) if moved_ms else None,
                      max_ms=round(max(moved_ms), 1) if moved_ms else None, lengths_changed=lengths, beyond=beyond,
                      flags=flags, stats=stats)


def align_pairs(pairs: list[PairInput], mode: str = "product") -> list[PairResult]:
    """Align every pair of one song (fitted together); one PairResult per pair, in order. mode: "product", or "fit2"
    for his method as he ran it (module doc)."""
    if mode not in ("product", "fit2"):
        raise ValueError(f"unknown mode {mode!r}")
    ps = [_prepare(p) for p in pairs]
    fitted = [s for s in ps if s.inside.any()]
    if mode == "product":  # the clip's current position, before any song-level search: its check (the gate) …
        for s in fitted:
            x, flux = s.x[s.inside], s.inp.audio.flux()
            s.real, s.on_attack = validate.placement_passes(x, flux)
            # … and its z against wrong offsets, reported only: a drum part's by band, on the drum pass's band
            # envelopes (cached on the audio, shared with the pass)
            if s.kind == "drums":
                p = s.inp
                bands = [kind.drum_band(p.notes[i].pitch, p.pad_names.get(p.notes[i].pitch))
                         for i in np.flatnonzero(s.inside)]
                s.place_z, s.place_from, s.place_bands = validate.drum_placement_z(
                    x, bands, lambda b, a=p.audio: a.band(*dsp.BANDS[b]), flux)
            else:
                s.place_z, s.place_from = validate.placement_z(flux, x), "flux"
    song = _fit(fitted, mode)
    for i, s in enumerate(fitted):
        s.song = song
        s.fit = dict(song.parts[i]) if song is not None else {}
        if mode == "product":
            _choose(s, song)
        elif song is not None and s.fit["verdict"] != "fail" and s.fit["onsets"] >= validate.MIN_ONSETS:
            _refine(s, song, mode)
    corr, src = pitched.FIXBIAS, ("FIXBIAS", [], 0)  # mode="fit2": his constant
    if mode == "product":
        srcs: list[dict | None] = []
        for s in ps:
            r = None
            if s.cand is not None and _eligible(dict(kind=s.kind, envelope=s.envelope)):
                s.lags = detector_lags(np.array([c[0] for c in s.cand if c[2] == "onset"]), s.inp.audio.flux())
                r = dict(kind=s.kind, envelope=s.envelope, lags=s.lags)
            srcs.append(r)
        idx = correction_sources(srcs)
        n_lags = sum(len(srcs[i]["lags"]) for i in idx)
        corr = correction(srcs)
        if n_lags >= SOURCE_MIN:
            src = (" + ".join(ps[i].name for i in idx), idx, n_lags)
    return [_finish(s, corr, src, s.song, mode) for s in ps]
