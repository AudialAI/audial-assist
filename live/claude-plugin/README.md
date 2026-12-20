# Audial for Ableton Live

Lets Claude work inside the Ableton Live Set you have open. Claude can read the whole set in one call, create
tracks and groups with devices, plug-in presets, audio and MIDI clips, write and edit notes, set device parameters
and automation, launch clips and scenes, edit the arrangement, and import and export audio and MIDI. It has 59
tools, and a tool call takes about 10 ms.

## What the plugin adds

- **The audial-live MCP server.** Claude starts it on your computer with `uvx audial-live==0.1.11`. It controls Live
  through the Audial control surface, a small script that runs inside Live.
- **Two skills.** `ableton-live` tells Claude how to work in a set: read it first, do a whole job in one call, and
  ask before deleting or overwriting your work. `live-setup` walks you through installing and switching on the
  control surface.

It works in Claude Code: the terminal, the IDE extensions, and the desktop app's Code tab. Claude chat on the web,
in the desktop app's Chat tab and on mobile doesn't start local servers, so there the plugin adds only its skills.

## Requirements

- Ableton Live 12 on macOS or Windows. Some features need a recent 12.x and are detected when Live connects:
  inserting native devices by name needs 12.3, and arrangement audio clips from files need 12.2.
- [uv](https://docs.astral.sh/uv/getting-started/installation/) on your PATH. The plugin runs the server with
  `uvx`.

No Audial account is needed.

## Set up

1. **Install the plugin** from Claude's plugin directory: Customize > Plugins in Claude, or `/plugin` in Claude
   Code. With Claude Code you can also add Audial's marketplace and install it from there:

   ```
   claude plugin marketplace add AudialAI/audial-claude-plugin
   claude plugin install audial-live@audial
   ```

2. **Install the control surface into Live**, once, from a terminal:

   ```
   uvx audial-live==0.1.11 install
   ```

   This copies the Audial script into the Remote Scripts folder of Live's User Library (by default
   `~/Music/Ableton/User Library` on macOS and `Documents\Ableton\User Library` on Windows; it reads Live's
   preferences to find one you moved). It changes nothing else, and it refuses to replace an `Audial` folder it
   didn't make. If Live is running with Audial already switched on, it reloads the script in place. You can also
   ask Claude to "set up Audial for Ableton Live": Claude explains the command and runs it only if you ask it to.
   The Audial Assist desktop app, if you use it, installs and updates the script for you.

3. **Switch it on in Live.** Restart Live, open Settings (the Live menu on macOS, the Options menu on Windows), go
   to **Link, Tempo & MIDI**, and under **Control Surface** choose **Audial** in any free slot. It can run next to
   other control surfaces.

4. **Check.** Ask Claude "Is Live connected?". It calls `live_status`, which reports Live's version and the
   round-trip time, or says what is missing.

## Try it

Open a new Live Set and ask, for example:

- "What's in my Live set?"
- "Make a MIDI track called Drums with a Drum Rack and write a four-bar house beat starting at bar 1."
- "Add a track called Bass with Operator playing a root-fifth bass line in C minor for the first four bars, and set
  the tempo to 124."
- "Export the Drums track's first four bars as a MIDI file to my Desktop."
- "Import ~/Desktop/vocal.wav at bar 9 on a new track, unwarped."
- "Bounce the first eight bars of the song to my Desktop as a WAV." (This plays the range in real time.)

## What it reads, writes and sends

- **Nothing is sent to Audial** or anywhere else, and the plugin collects no usage data. The server talks only to
  Live on your computer, over a local connection (127.0.0.1, ports 9890 to 9899) that accepts only the token Live
  writes to `~/.audial/live/session.json`, a file only you can read.
- **Downloads:** the first time Claude starts the server, uv downloads audial-live 0.1.11 and its dependencies
  (mcp, pydantic, mido, soundfile, numpy) from PyPI, and a Python build if you don't have Python 3.10 or later.
- **Your Live Set:** Claude can read and change the open set, including anything in Live's object model through
  the `live_api` and `run_batch` tools. Treat Claude as having full control of the open set while the control
  surface is on. Tools that delete or overwrite are annotated as destructive, and the `ableton-live` skill tells
  Claude to ask you before it uses them.
- **Files:** the server reads the audio, MIDI and preset files you name and writes exports where you say. Loading
  a preset from outside Live's User Library copies it into `User Library/Presets/Audial`. Device snapshots are
  kept in `~/.audial/live/store.json`. When "Align MIDI to audio" changes a clip, it first saves the clip's notes
  as a MIDI backup in `./exports/backups` (if that folder exists) or in `~/Documents/Audial/MIDI backups`.
- **The install command** writes only `<User Library>/Remote Scripts/Audial`, and only when you run it.

Privacy policy: <https://www.audialmusic.ai/legal/privacy>.

## Troubleshooting

- **"Live isn't running, or the Audial control surface is off"**: start Live and choose Audial as a control
  surface (step 3). If Audial isn't in the list, run the install command (step 2) and restart Live.
- **No audial-live tools in Claude Code**: run `/mcp` to see the server's state. Check that `uvx` runs in a
  terminal. An app started from the Dock or Start menu may not see a PATH set in your shell profile; install uv
  with its standalone installer, or start Claude Code from a terminal. The first start downloads the package and
  takes about a minute.
- **After updating the plugin**, run the install command again so the script in Live matches; `live_status`
  reports the installed `script_version`.
- **Tools fail after the script reloaded in place**: restart Live.
- **Live can't load a `.vital` or `.SerumPreset` file**: open the synth on a track and load the preset inside it,
  or save it from the synth as a `.vstpreset`.

## Support

- Issues: <https://github.com/AudialAI/audial-assist/issues>
- Email: contact@audialmusic.ai
- Security reports: see `SECURITY.md` in the repository.

Source: <https://github.com/AudialAI/audial-assist/tree/main/live> (Apache-2.0; see `LICENSE` and `NOTICE`). Ableton and Live are
trademarks of Ableton AG. This project is not affiliated with or endorsed by Ableton.
