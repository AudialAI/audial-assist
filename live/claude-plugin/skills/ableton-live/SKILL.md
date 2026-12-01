---
name: ableton-live
description: Use when the user wants to work in their open Ableton Live Set - read what is in it, make or change tracks, groups, clips, notes, drum patterns, chords, devices, plug-in presets, mixer, sends, scenes, automation or the arrangement, or import or export audio and MIDI. Works through the audial-live tools, which control Live on this computer.
---

# Working in Ableton Live

The audial-live tools act on the Live Set that is open right now, through the Audial control surface running
inside Live. Everything happens on this computer.

## Before you change anything

1. If you don't know yet whether Live is reachable, call `live_status`. If it says `connected: false`, follow the
   `live-setup` skill and wait until the user has switched the control surface on.
2. Call `get_set` once to learn the tracks, returns and scenes. A very large set comes back as an outline; pass
   `group=` or `name=` for full detail on part of it.
3. Call `live_context` before acting on "this clip", "the selected track" or anything the user points at in Live.
   It also lists what the user changed by hand since your last reply: take that into account instead of
   overwriting it.

## Doing the work

- Prefer one call that does a whole job: `create_tracks` (tracks with devices, presets, audio files and MIDI
  clips), `set_tracks`, `edit_clips`, `write_notes`, `generate_notes`, `set_device_params`, `import_audio`,
  `import_midi`. `run_batch` runs many raw steps in one round trip; use `live_api` only for what no other tool
  covers.
- Bars start at 1. Beats are quarter notes from the start of the song (bar 1 is beat 0). Note times inside a clip
  count from the clip's start. An `end_bar` is where the range stops, so bars 1 to 5 cover the first four bars.
- File paths are absolute. Write exports where the user says; ask if they didn't say.
- `export_audio` plays the range in real time and records it inside Live, so a three-minute song takes three
  minutes and Live is audible meanwhile. Say so before you start. `export_clip_audio` and `export_midi` are
  instant.
- Audio import is unwarped by default (the clip plays the file at its own speed). Pass `warp=true` when the user
  wants it to follow the set's tempo.
- Plug-in presets load from `.vstpreset`, `.adv`, `.adg`, `.fxp` or `.aupreset` files. Live can't open `.vital`
  or `.SerumPreset` files directly: ask the user to load those in the synth itself. A preset file from outside
  Live's User Library is copied into `User Library/Presets/Audial` so Live's browser can find it.

## Ask first

Unless the user asked for exactly that, ask before you remove or overwrite their work: `delete_tracks`,
`delete_clips`, `remove_notes`, `arrangement_time`, `write_notes` or `generate_notes` with `mode="replace"` on a
clip that already has notes, deleting a device with `device_action`, restoring or deleting `snapshots`, and writes
through `live_api` or `run_batch`. Most changes can be taken back with Live's Undo (or `transport` with
`action="undo"`); before a large edit, suggest the user saves a copy of the set.

## Afterwards

Tell the user what changed in plain words: track names, bars, devices and files, not raw tool output. Most errors
say what to change; follow them. If a tool says Live isn't reachable, use the `live-setup` skill.
