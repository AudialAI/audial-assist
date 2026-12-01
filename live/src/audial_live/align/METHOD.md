# Align MIDI to audio: the method, and where each step lives

The method is the author's (his private research copy, `reference/alignment/`, is not in this repository). This package is its numpy
port, so users install nothing (no ffmpeg, no compiler). The MCP tool is `align_midi_to_audio` in
`audial_live/tools/align.py`.

## His files → the port

| His step | His file | Port |
|---|---|---|
| decode: `ffmpeg -ac 1 -ar 20000` | (shell) | `decode.load` (mono 20 kHz), `decode.load_native` (file rate, for his filters); soundfile, macOS `afconvert` for M4A/AAC |
| Live's decode offset | `livepad.py` | `livepad.pad_for` / `live_pad` / `mp3_header` (reads the file's header, see below) |
| onset envelope, score, grid, coarse, DP warp | `core.c` | `dsp.onset_env`, `dsp.Stem` + `dsp.score`, `dsp.grid`, `dsp.coarse`, `dsp.dtw` |
| band energy, 1 ms hop | `bandenv.c` | `dsp.band_env` |
| per-pitch harmonic energy, 2 ms hop | `pitchenv.c` | `dsp.pitch_env` |
| sample cross-correlation | `xc.c` | `dsp.xcorr` |
| ffmpeg band filters of his House2 test run | (shell) | `dsp.BANDS` (drums), `dsp.MONO` (single voice), `dsp.band_signal` |
| song map | `fit2.py` | `fit.fit_song` |
| drum pass | `refine_drums.py` | `drums.refine` |
| pitched pass, `MONO=`, `FIXBIAS=` | `refine_pitched.py` | `pitched.refine`, `pitched.FIXBIAS` |
| part weights | `songs.json` | `pipeline.DRUM_WEIGHT` / `PITCHED_WEIGHT` (2 / 1), `PairInput.weight` |
| "validate every part" | README step 3 (by hand) | `validate.judge` / `validate.choose` |
| convert to Live time and apply | README step 4 | `timemap.ClipTime`, `tools/align.py` (notes edited in place by id, no re-import) |
| drums or pitched, which envelope | (his choice per part) | `kind.part_kind`, `kind.drum_band`, `kind.mono_filter`, `kind.is_single_voice` |

`pipeline.align_pairs(pairs, mode)` runs the steps in his order for one song: time model → kind → song map (all
pairs together) → note-by-note pass → correction → validation. Constants keep his names or say which of his
literals they are.

## Two modes

- `mode="fit2"`: his method as he ran it, decision for decision (parity, `scripts/align_parity.py`). His full
  search only, his frame and rounding, his passes on his inputs (drums on the MIDI as placed, pitched on his linear
  map + DT), the uniform candidate his FIXBIAS path. Validation still picks per part.
- `mode="product"` (the tool) adds, each behind a named constant:
  - `pipeline`, the clip's current placement (the author's local mode, 2026-11-26), checked before any song-level
    search: its position passes its check when at least `REAL_ON_ATTACK` (30 %) of its notes over the audio already
    sit on an attack and at least 8 notes sit over the audio (`validate.placement_passes`: `validate.measure`'s
    share of notes with a flux peak within ±50 ms of where the flux peaks for a note on its attack, `FLUX_LEAD_MS`
    before it, so ±50 ms around the attack, early and late alike; measured: clips on their audio 42–88 %, the wrong
    audio 0–20 %). The song map is unusable for a
    part when it failed, is missing, or is implausible (`map_implausible`: it puts more than max(2, 1 %) of the notes
    over half a beat before the audio's start or after its end). Then, per part:
    - map usable, position failing: the map path below, unchanged;
    - map usable, position passing: the note-by-note pass from both (the map's and the notes' own placement), each
      judged by validation (`pipeline.choose_basis`): a basis whose validated result is "original" has no result;
      with one result, that one is kept; with two, the map's only when it finds more attacks (`validate.measure`
      hits) than the notes' own by more than validation's counting slack (5 % of the notes), else the notes' own
      (basis "identity"); with none, nothing changes. But when the map would move the part over half a beat without
      verdict OK and its evidence says the MIDI sits far off (the map path's arbiter below), nothing changes (flag
      `far_off`);
    - map unusable, position passing: local mode, the pass and the uniform candidate from where the notes are,
      judged as under a confident fit (flag `own_placement`; confidence medium); when validation finds nothing
      better, the clip is left as it was with a neutral reason (flag `no_better_fit`), not the hold text;
    - neither: the clip is held (basis "none", flag `no_fit_no_placement`: move the clip onto its audio, or check
      it's the right audio, and run it again).
    The pad goes through `ClipTime` both ways on every path. Limits: a part displaced onto other attacks of its own
    stem (a dense or repeating part a beat off) passes its check, and with the map unusable it is tightened in place
    and stays off (accepted: no onset check can tell).
    Reported only, gating nothing: the clip's onset score against the same score with every note moved by ±0.7,
    ±1.3, ±1.9 s, as a z (`validate.placement_z`: the best mean flux-envelope value at the notes, 5 ms steps, within
    ±40 ms of where the envelope peaks for a note on its attack, `FLUX_LEAD_MS`; a drum part's on its kick and snare
    bands' attack envelopes, `validate.drum_placement_z`, `BAND_LEAD_MS`, `PLACEMENT_BANDS`). It was the gate until
    2026-11-26 and was dropped (the author, "A"): offsets fixed in seconds land on a musical grid at some tempo (these
    within 20–40 ms of the 16ths near 120–125 BPM, ±1.9 s within 40 ms of four beats near 123–130 BPM), so clips
    that sat on their audio scored low (House2 drums 1.0, Afro drums 1.75 with 90 % of their notes on an attack),
    each tweak (drum bands, a centred window) moved the failure elsewhere, and drum MIDI over a chords stem on its
    grid scored 3.3. The tool reports per part `basis`, `placement_on_attack` and `map_implausible`; the pipeline's
    stats also `placement_real` (passed), `placement_z`, `placement_z_from` ("flux", or the drum band) and, for
    drums, `placement_z_bands` (diagnostics; not in the tool's report, as they would mislead a reader).
  - `fit`: the near search first (the MIDI was made in place: offset ±2 bars, scale ±3 % around 1, ½, 2), his full
    search only when that is weak (`NEAR_*`, `FULL_GAIN`); three guards against luck and false drift (`LUCK`,
    `DRIFT_HOLDOUT`, `MIN_BETTER_FRAC`).
  - `pipeline`: on the map path, when the map would move a part by more than half a beat without verdict OK, the
    note-by-note pass runs from the map's placement and from the MIDI's own, and the share of note groups that find an attack decides
    (`PLACED_CONF`, `FULL_GAIN`): the identity basis (a repeating-material tie, or one instrument of a full stem
    that misleads the map), "far" (the MIDI sits N beats from where the audio plays it: nothing changes, flag
    `far_off`), or "unsure" (neither: nothing changes, flag `placement_unsure`); a fit that fails on its z alone
    with a strength and margin far above luck is "too loose", not "wrong audio" (`LOOSE_STRENGTH`); "doesn't span
    the audio" is measured against what the audio clip plays (`Part.span`); the
    uniform correction measured as the onset detector's lag over drum and single-voice notes (`correction`,
    `FIXBIAS` when fewer than 8); the uniform candidate as the part's own map-free flux shift (`FLUX_MIN`,
    `FLUX_MAX`, `FLUX_AGREE`).
  - `pitched.reanchor`: his per-pitch envelope finds clean attacks early by a constant per window (10–18 ms at
    1024, 34–42 ms at 2048/4096); per window class it is replaced by the run's detector lag.
  - `drums`: notes without a confident attack follow the part's own shift (map-free); lengths never pass the next
    note on the same key (also in `pitched`, with same-key spacing).
  - `validate`: the rule in its module doc (onset / uniform / original; "no worse" within 5 % of the notes; a move
    over half a beat needs verdict OK and a clear gain).

## The time model (`timemap.ClipTime`)

song beat → clip beat (`start_time`, `start_marker`) → Live seconds in the file (warp markers when warped,
else the start marker and the tempo) → analysis seconds = Live seconds − pad. Every result goes back the same way.

- **Warp marker unit, verified on Live 12.4.16 (2026-11-26, read-only):** a marker's `sample` is **seconds** into
  the file; `Clip.beat_to_sample_time` is **samples**. Two warped MP3 clips in the author's test set
  (one with 2 markers; one with 3, one of them at a negative beat): the markers' piecewise-linear value at the
  start and end markers × 44100 equals `beat_to_sample_time` there (ratio 44100.000, also extrapolated past the last
  marker). `timemap.WARP_SAMPLE_SECONDS = 1.0` stays.
- **MP3 pad** (`livepad`): Live plays an MP3 with its encoder delay, the decoder's 529 samples and the Info frame;
  ffmpeg and soundfile drop them. The header decides, not the name:
  - the verified kind, MPEG-1 Layer III at 44.1 kHz with an Info/Xing frame (and LAME delay 576 when tagged):
    2257 / 44100 s (his measurement with Live's Crop);
  - any other MP3: LAME delay + 529 + one frame (1152 MPEG-1, 576 MPEG-2/2.5) from its LAME tag (LAME/Lavc/Lavf), or
    0 without one, and the tool flags "this MP3's timing in Live isn't verified; check it by ear";
  - not MPEG audio (an M4A named .mp3 has an `ftyp` box; WAV, AIFF, FLAC, OGG): 0. `decode` sends MP4 containers
    to afconvert whatever their name (soundfile's MP3 decoder would resync through them and return noise).

## The tool (`tools/align.py`)

1. Reads (existing ops only): `song.info`; `lom.get song.master_track.mixer_device.song_tempo automation_state`;
   the MIDI clip (`clip.info`, `notes.get` with ids), its track (`track.info` devices: a DrumGroupDevice and its
   pads' names); the audio track (`track.info` clips): the arrangement clip with the largest overlap with the MIDI
   clip, then its `clip.info` with warp markers and its file.
2. Refuses with a plain reason: a Session View clip; tempo automation anywhere (Live says only whether, not where);
   a looping audio clip that repeats under the MIDI, or a looping MIDI clip that repeats (both: the arrangement is
   longer than loop end − start marker, where playback wraps); not a MIDI clip; not an audio track; no audio clip
   under the MIDI clip; a missing file; duplicate note ids. A MIDI clip named as {"track", "beat"} is the one that
   starts at that beat to 3 decimals (the picker's request), else the one playing there.
3. Notes outside the part of the clip that plays are left alone (flag `outside_clip`); the rest go in, in song
   beats, in his `midi_notes` order (start, length, pitch, velocity).
4. Analysis in the server process (`pipeline.align_pairs`), in a worker thread, with progress every second.
5. A note that would start before the clip's start or after its end is held at that edge (`held_at_edge`; an
   arrangement clip can't grow earlier in place). The whole clip is refused instead — nothing written, reported as
   a dry run would report it plus `refused` — when its result moves any note by more than half a beat, or pushes
   more than max(2, 1 % of its notes) past one edge: "move or extend the clip first".
6. Backup first: `./exports/backups/<clip name> <YYYY-MM-DD HHMMSS>.mid` when `./exports` exists in the working
   folder (the set's folder when the app runs it), else `~/Documents/Audial/MIDI backups/`; written as
   `export_midi` writes a clip, but with its muted notes too (the tool can move them).
7. All changes in one round trip (one `notes.modify` per clip, in one batch; the app's turn closes after 30 s
   without a write), then one read back: if Live merged notes (his FIXBIAS lengths can overlap a same-key note
   under 25 ms away), the count changed and the part says so (`notes_merged`).

## Bringing in the author's update

1. Replace `reference/alignment/` with his new files (keep `REFERENCE.md`, update its date).
2. Port the diff into the module of the same name (table above); keep `mode="fit2"` his exactly.
3. `uv run --frozen pytest -q` (the C-parity tests compile his C at test time) and `scripts/align_parity.py` on his
   songs; update the numbers below.

## Parity on the author's House2 test song (2026-11-26, `scripts/align_parity.py`)

Material: the author's House2 test song, drums + six parts (guitar, two synths, a pad, bass, vocals) on four MP3 stems
(44.1 kHz, LAME-tagged, 6.5 min). Run: `uv run --frozen python scripts/align_parity.py --samples <his project's Samples
folder> --midi <his .mid files> --exports <his session's exports>` (137 s).
His set: tempo 122.00013732910156, MP3 pad 2257/44100. Times compared in analysis seconds; his outputs are 960-ppq
ticks (0.51 ms at 122 BPM), so ±0.26 ms is his rounding. Fresh runs of his scripts reproduce his saved aligned
outputs exactly, every part.

**Decoders** (port vs `ffmpeg -ac 1 -ar 20000`): the drum stem (MP3) same length (7,816,302 samples at 20 kHz), lag 0,
max |diff| 4e-6; an M4A from the same set (afconvert) lag 0, max |diff| 1e-6, 36 samples shorter at the end
(afconvert's AAC tail).

**Song map** (`fit2.py` vs `fit_song(mode="fit2")`, seven parts jointly, weights from songs.json):

| | spb | offset | z | margin | drift |
|---|---|---|---|---|---|
| his fit2.py | 0.4651117 | 0.127 | 10.1 | 1.37 | no |
| port, his frame (x = his beats) | 0.4651117 | 0.12700 | 10.1 | 1.37 | no |
| port through the pipeline (clip at 129 BPM) | 0.4651118 | 0.12700 | 10.1 | 1.37 | no |

Every part's dt, z, margin and verdict equal his (drums/guitar/pad/bass/vocals check, Synth 1 OK, Synth 2 fail).
Map difference over each part's onsets: 0.0 ms in his frame, ≤ 0.054 ms through the pipeline.
Fixed on the way: fit2 takes his audio length, the envelope's (frames × 5 ms = 390.815 s), not the file's
(390.8151 s). It sets his coarse spb grid; the file's length moved spb by 1e-7, the DP's last units by up to 0.25 s,
and his drift rule then counted a second "better" window (352 s: warp 0.714 vs threshold 0.697; his 0.650), drift on.
`pipeline._fit` passes `len(flux) × HS` in fit2 mode (test `test_fit2_audio_length_is_his_envelopes`).

**Note by note, mode="fit2"** (port vs his scripts on the same inputs; drums from his drum clip as it was before his pass, with
PAD 0, as he ran it before the pad was known). "his map": the port's passes fed his SPB/OFF/DT; "port": end to
end with the port's own map. Starts: median / p90 / max |difference| in ms; L = median length ratio.

| Part | method port / his | onset cand., his map | uniform cand., his map | winner (port map) vs his saved | L |
|---|---|---|---|---|---|
| Guitar | uniform / uniform | 70/70 ticks equal | 70/70 | 0.13 / 0.23 / 0.28 | 1.00 |
| Synth 1 | onset / onset | 1120/1120 | 1120/1120 | 0.13 / 0.23 / 0.26 | 1.00 |
| Synth Pad | uniform / uniform | 318/318 | 318/318 | 0.13 / 0.25 / 0.29 | 1.00 |
| Synth 2 | **original** / onset | 51/51 | 51/51 | (kept: verdict fail) | — |
| Bass (single voice) | uniform / uniform | 692/694 (2 notes 26.6 ms) | 694/694 | 0.13 / 0.24 / 0.30 | 1.00 |
| Vocals | uniform / uniform | 320/320 | 320/320 | 0.13 / 0.24 / 0.28 | 1.00 |
| Drums | onset / onset | 2608/2614 (max 1.96 ms) | — | 0.14 / 0.23 / 1.96 | 1.00 |

Tolerance (p90 ≤ 3 ms note by note, ≤ 2 ms uniform, length ratio within 5 %): met on every part. Methods: 6 of 7.
The miss, Synth 2: his own fit2 gave it verdict fail (z 1.4, margin 0.47) and he ran the note-by-note pass anyway;
validation's rule 1 keeps the original timing on a fail. The port's onset candidate for it is his output tick for
tick, so only that rule stands between them. Drum part bias and moved count equal his (14.6 ms, 2388).

**Product mode** (the tool's frame: stems un-warped at beat 64, real pad; the MIDI "made in place": his map applied,
drums moved by the pad into Live time). Signed median vs his saved outputs (+ = later than his):

| Part | joint (7 pairs): method, vs his | one pair at a time: method, vs his |
|---|---|---|
| Drums | onset, +0.03 ms (p90 0.23) | onset, +0.03 ms (p90 0.23) |
| Guitar | uniform, −0.08 ms | uniform, +0.32 ms |
| Synth 1 | onset, **+15.4 ms** (p90 15.7), lengths ×0.88 | onset, **+15.7 ms** (p90 24.5), lengths ×0.88 |
| Synth Pad | uniform, −0.77 ms | **original**: its fit alone wanted a ~100 s move, refused |
| Synth 2 | original (verdict fail) | original (verdict fail) |
| Bass | uniform, +1.4 ms (correction 14.2 ms, measured) | uniform, **−3.6 ms** (its own detector lag 9.2 ms) |
| Vocals | uniform, −0.37 ms | **original**: its fit alone moved it 3.5 s, refused |

- Synth 1 sits ~15 ms later than his: the product's re-anchoring takes out his per-pitch envelope's early lag
  (ruling 2026-11-26); his note-to-note timing stays (p90 of the difference 15.7 ms jointly). Lengths are measured
  ends, so they shorten by that shift. Which is right is an ear check.
- Bass alone measures its own detector lag (9.2 ms) instead of his 14.6 ms, so it lands 3.6 ms earlier than his.
- Vocals alone: its near fit was weak, the full search found a placement 3.5 s away (a repeated phrase); validation
  refused the move (safe), but the part then keeps its timing instead of getting his 14.6 ms correction.
- Joint with the drums 51 ms early, as his set had them before the pad was known: the drums still go note by note,
  but only 72 % of groups found their attack and p90 vs his is 33.9 ms; Synth 1's p90 grows to 64.9 ms. Parts of one
  run should share one placement.
- Local mode (2026-11-26) changes none of these timings (the script before and after: decoders, song map and
  every fit2 number identical; product starts and lengths identical). Placement z of the parts as made in place:
  guitar 6.9 and pad 4.1 (real: the pass ran from both bases, a tie, so the notes' own was kept, same result);
  drums 1.0, Synth 1 1.7, bass 1.2, vocals 0.9, Synth 2 −1.0 (not real: the map path). Synth 2 (fit fail) now
  reports `no_fit_no_placement`. Dense 16th-note parts near 120–125 BPM score low because the ±0.7 s (and at
  120 BPM ±1.9 s) wrong offsets land within 40 ms of their own 16th grid, so local mode can't confirm them.
- Drum bands and the centred window (2026-11-26, later the same day): again decoders, song map and every fit2
  number identical, and every product method and timing the same except the drums: judged on their bands they are
  real (kick band z 3.1; snare 1.9, hats 2.0, flux 1.2), so the pass ran from both bases (a tie, the notes' own
  kept) and the largest difference from his saved drums fell from 37 ms to 2 ms. Centred, pad 4.1 → 6.1, guitar
  6.9 → 6.6; the rest stay under 2.5. Limits: four-on-the-floor kicks at ~123–130 BPM can't be confirmed either
  (±1.9 s is within 40 ms of four beats there), and the centred window is the old score taken 18 ms earlier, so a
  clip that sits ~30 ms early could fall under the z gate (2.5) where it used to pass (the window moves onto the
  grid's late side).
- The on-attack gate (2026-11-26, last): decoders, song map and every fit2 number identical again. Synth 1, bass
  and vocals (on-attack 80 / 81 / 56 %; z 1.6 / 1.4 / 1.1) now pass their check, so both bases run: bass and vocals
  tie (same timing); Synth 1 alone and in the drums-early run keeps the notes' own placement (p90 vs his 24.5 → 16.1
  and 64.9 → 15.8 ms, as jointly); vocals alone, whose own fit wanted 3.5 s, now gets his uniform +14.6 ms (p90 vs
  his 0.2 ms) instead of keeping its timing. The drums 51 ms early pass too (47 %), and the map's result is kept.
  Synth 2 (22 %, fit fail) is still held.

**Read-only check of the tool's read path on the real set** (`Live(client="audial-check")`, dry run, nothing
written; his current clips, already aligned by him): the drums → original ("correction under 3 ms", fit OK
z 10.0); Bass → uniform −3.5 ms (its 9.2 ms lag vs his 14.6); Synth 1 → uniform +17.3 ms (his envelope's lag). The
stems read as un-warped MP3 clips at beat 64, pad 51.179 ms verified, tempo automation off.
