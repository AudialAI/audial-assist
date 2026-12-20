# Ableton Live quirks

Found and verified in Live 12. The short rules are in your instructions; this is the detail behind them.

## MP3s play later in Live than ffmpeg decodes them, by an amount the file decides

What happens
- When Live plays an MP3, it keeps the encoder/decoder padding at the start of the file. ffmpeg (and most libraries
  that honour the LAME/Xing "Info" gapless header) trims it.
- For the LAME-style songs and stems tested (44.1 kHz, with an Xing/Info frame, 108 s to 7 minutes long), Live's audio
  starts 2,257 samples later: 1,105 samples of encoder/decoder delay plus one silent 1,152-sample Info frame. That's
  51.18 ms at 44.1 kHz.
- 0.1 s sample-pack hits with the same header (the same encoder, delay and Info frame) start 2,833 samples later
  (64.24 ms). The header doesn't tell the two apart, and lengths in between weren't measured: don't apply either
  number to an MP3 outside the range it was measured on.
- So `import_audio` and `create_tracks` put an MP3 outside the measured range into Live as a gapless WAV beside it
  (the same audio, without the encoder's padding; silence that is part of the sound stays). It plays exactly where it
  was placed: don't shift its start marker to make up for padding.
- M4A/AAC files have no such offset: Live trims the AAC start padding the same way ffmpeg does. WAV and AIFF have
  none either.
- Live also keeps the end padding, so Live's `sample_length` for an MP3 is about 3,400–5,500 samples longer than
  ffmpeg's decoded length. Only the start part (2,257) affects timing.

Why it matters
- Any timing analysis done outside Live with ffmpeg (onset detection, beat or tempo fitting, aligning MIDI to audio,
  cross-correlating files) is 51 ms early compared with what Live actually plays and draws for MP3 audio.
- What the user hears: MIDI aligned "perfectly" to an MP3 stem plays about 0.05 s early in Live.
- Comparing an MP3 file with an M4A file (for example MP3 stems against an M4A full mix) gives a relative error of
  51 ms in Live, even if they line up exactly in ffmpeg.

What to do
- Convert between analysis time and Live time per source file:
  `live_time = ffmpeg_time + pad(file)`, where pad = 2257 / sample_rate for a long MP3 like those measured (verify any
  other encoder, rate or length, as below) and 0 for M4A/AAC/WAV/AIFF and for the gapless WAVs the tools place.
- Apply it to every MIDI-to-audio alignment and every comparison between audio files of different formats. Don't
  wait for the user to notice.
- Expect files of different formats inside one song to be offset in Live by the difference between their pads.

How it was verified (repeat this for any new codec, encoder, sample rate or length)
- Live keeps its own decode of every MP3 it has opened, as a WAV in its decoding cache (on a Mac,
  `~/Library/Caches/Ableton/Cache/Decoding/<file name>.wav`). Cross-correlating it with ffmpeg's decode of the source
  gives Live's offset for that file. Names repeat across folders, so check the match is exact.
- Live's `Clip.crop()` on an un-warped audio clip writes a WAV of Live's own decode (in `Samples/Processed/Crop/`).
  Cross-correlating that WAV with ffmpeg's decode of the source gives the exact offset (correlation 1.0000, and the
  same offset at the start and the end of the file).
- Do the crop on a duplicate placed past the end of the song, then delete the duplicate. Reset the duplicate's start
  and end markers to the whole file first, because crop keeps only what's between the markers.
- ffprobe shows the trim ffmpeg applies: stream `start_time = 0.025057` s for these MP3s, 0.047891 s for AAC. Don't
  assume Live matches: for AAC it does; for MP3 it doesn't.

## Imported audio is trimmed

- Live often sets `start_marker` (and the clip's end) inside the file where it thinks the audio is silent: sometimes
  by 0.2 s or more at the start, or a few beats at the end. After importing or un-warping, set
  `loop_start = start_marker = 0` and `end_marker = loop_end` = a large number; Live clamps the end to the file's end.
- Un-warping a warped clip keeps `start_time` but leaves the old trim. Reset the markers as above.

## Moving and shifting clips

- An arrangement clip's `start_time` is read-only through the API. To move a clip, import or duplicate it at the new
  position, then delete the original.
- An audio clip's `start_marker` can't be negative. To make audio start later than a beat, place the clip later.
- A MIDI clip's `start_marker` and `loop_start` can be negative, which shifts every note later without rewriting them.

## Exporting audio

- `export_audio` records through a hidden track. Soloing the source tracks silences that track, and the render comes
  out silent.
- New top-level tracks may not be offered as a recording source (the export times out with "Post Mixer").
