# Audial for Ableton Live: Claude Desktop extension

Lets Claude Desktop control your open Ableton Live Set (59 tools: tracks, clips, notes, devices, mixer, browser,
audio and MIDI import and export). Everything stays on your computer: the extension talks to Live over a local
connection (127.0.0.1) guarded by a token, and sends nothing to Audial.

## Two parts, and how they fit

1. **The extension** (this file's package): the MCP server Claude Desktop starts. It does not need Live to start, but
   its tools only work while Live is running with the control surface below.
2. **The Audial control-surface script**, which runs inside Live. The extension cannot put it there by itself. Either:
   - install **Audial Assist** (the Audial desktop app); it installs and updates the script for you and checks the
     setup. If you use the app, it also starts this same server for the AI assistant you chose, so you do not need
     the extension at all, unless you prefer to chat in Claude Desktop; or
   - without the app, install the script once from a terminal, using the copy of the package inside this extension
     (Claude Desktop shows the install folder under Settings, Extensions, Audial for Ableton Live):

         uv run --directory "<extension folder>" server/main.py install

     or, once the package is on PyPI, `uvx audial-live install`.

   Then restart Live and choose **Audial** in Settings, Link/Tempo/MIDI, Control Surface (any free slot).
   `server/main.py doctor` (same way) checks the whole setup.

## Requirements

- Ableton Live 12 (some features need a recent 12.x).
- macOS (Apple silicon or Intel) or Windows 10/11. Claude Desktop runs the server with `uv`, which it manages for you
  and which downloads Python and the dependencies (numpy, soundfile, pydantic, mido, mcp) for your platform the first
  time the extension starts (about a minute, needs internet once).

Source, issues and licence (Apache-2.0): https://github.com/AudialAI/audial-assist/tree/main/live
