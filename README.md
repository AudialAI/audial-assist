# Audial Assist

**The AI assistant for your DAW (Ableton Live today).** Audial Assist puts the AI you already use (Claude Code, Codex
or OpenCode) in a chat window beside Ableton Live. Ask for a change in plain words, and the assistant makes it in
your open Live Set: tracks, clips, notes, devices, the mixer, the arrangement, audio and MIDI import and export.
Every turn can be undone with one click. Audial's own tools (stem splitting, synth presets, transcription and more)
are built in.

- **Download:** [latest release](https://github.com/AudialAI/audial-assist-releases/releases/latest) (Mac with Apple
  silicon, Mac with Intel, Windows 10 or 11) or [audialmusic.ai/assist](https://audialmusic.ai/assist)
- **Questions and beta feedback:** [Discussions](https://github.com/AudialAI/audial-assist/discussions)
- **Bugs:** [Issues](https://github.com/AudialAI/audial-assist/issues)

## You bring the AI

Audial Assist includes no AI model. The AI is your own: you sign in with your own account, and its provider bills
you for what you use, not Audial. One of:

- **Claude Code:** a Claude subscription or Anthropic API credits ([Claude plans](https://claude.com/pricing),
  [Anthropic API pricing](https://platform.claude.com/docs/en/about-claude/pricing));
- **Codex:** a ChatGPT subscription or OpenAI API credits ([ChatGPT plans](https://chatgpt.com/pricing),
  [OpenAI API pricing](https://openai.com/api/pricing/));
- **OpenCode:** a provider such as OpenRouter, or a free open-source model
  ([OpenRouter pricing](https://openrouter.ai/pricing), [free and local models](https://opencode.ai/docs/providers/)).

Controlling Live is free. Audial's own tools run on your [Audial plan](https://audialmusic.ai/pricing), and you can
try them with free runs. Without a plan, the assistant asks before it spends a free run. When you'd rather not, or
have none left, it does what it can with Live's own tools.

## What it does

- **A chat beside Live.** The app runs the real, unmodified command-line tool you chose and draws its replies as a
  chat, from that tool's own structured mode. Questions it asks ("may I run this command?") become *Allow* and *Deny*
  buttons. If you prefer, Settings shows the tool's own terminal instead.
- **Light and dark.** The window follows your computer's appearance; Settings can pin it to Light or Dark.
- **Works in your set.** 59 Live tools: tracks, clips and notes, devices and presets, the mixer, scenes, automation,
  the arrangement, audio and MIDI import and export, and lining MIDI up with the recording it was made from. Each
  call takes about 11 ms.
- **Undo for every turn.** A side panel lists what each turn changed. *Undo this turn* takes the whole turn back in
  one Live undo step, and refuses if you've edited the set by hand since.
- **You decide how freely it acts:** ask before every change, change the set freely, or never ask.
- **Audial's tools, one click away:** split stems, make a Vital or Serum 2 preset from a sound, transcribe audio to
  MIDI, put a vocal in another voice (Vocal to Vocal), check a mix. Drop a file anywhere on the window to see what it
  can do with it.
- **Each set keeps its chat.** Reopen a set and its conversation carries on, with notes the assistant keeps about the
  project.
- **Stays out of the way.** Closing the window keeps the app in the menu bar (the notification area on Windows), and
  it updates itself, never while the assistant is working.

## What you need

- A Mac (Apple silicon or Intel) or a Windows 10 or 11 PC (64-bit).
- Ableton Live 12. The first run installs Audial's control surface into Live's User Library; you then choose
  **Audial** as a control surface in Live's settings.
- One of Claude Code, Codex or OpenCode, with an account. The first run can install it for you, using the vendor's
  own installer, and sign you in with the tool's own sign-in.
- For Audial's tools: an Audial account. The app signs you in through a page in your browser.

The Mac app is signed and notarized by Apple. The Windows installer isn't code-signed yet: if SmartScreen says
"Windows protected your PC", choose **More info**, then **Run anyway**.

## Only the Live tools

The Live tools are also a Python package of their own, `audial-live` on PyPI, for any MCP client (Claude Desktop,
Claude Code, Cursor, Codex and others) without the app:

```bash
uv tool install audial-live      # or: pipx install audial-live
audial-live install              # copies the Audial control surface into Live's User Library
```

Then choose **Audial** as a control surface in Live's settings and add `audial-live` to your MCP client. Their
source, tests and full instructions are in [`live/`](live/).

## Privacy

- **Live control stays on your computer.** The Live tools talk to Live over a local connection, and nothing about
  your set is sent anywhere by them.
- **Your AI talks to its own provider,** under your account, as it does without Audial Assist. What it reads from
  Live (names, notes, settings) goes to that provider as part of your conversation.
- **Audial's tools send what they work on.** When you, or the assistant, use one of Audial's tools, the file it
  needs goes to Audial's servers under your Audial account. In "Ask before every change", the app asks before any
  audio leaves your computer.
- **Usage data only if you say so.** The first run asks whether to share which features you use and the errors the
  app runs into, with nothing chosen for you. It never sends what you type, file or set names, or audio. Every event
  and field is listed in [TELEMETRY.md](TELEMETRY.md), along with how to turn it off entirely.
- **Report a problem** (Help) saves a text file for you to email to Audial yourself: the app's versions, the last error
  and the end of its log, with paths, names and keys taken out. The app sends nothing itself
  ([TELEMETRY.md](TELEMETRY.md#report-a-problem)).
- **Update checks** ask the [releases repository](https://github.com/AudialAI/audial-assist-releases) on GitHub for the
  latest version. They send no account, set, usage data or identifier of your computer. GitHub sees your IP address,
  as with any download.
- Your Audial sign-in is kept in `~/.audial/credentials.json`, readable only by your account, and is shared with
  Audial's other tools on your computer.

Audial's privacy policy: [audialmusic.ai/legal/privacy](https://www.audialmusic.ai/legal/privacy).

## Build it yourself

You need Node.js 22 and npm, on macOS or Windows (and Python 3 for a few of the tests).

```bash
npm ci                      # dependencies (its postinstall readies the terminal library's helper)
node scripts/fetch-uv.mjs   # uv, which runs the bundled Live tools; each download's sha256 is checked
npm run build               # the app, into dist/
npx electron .              # run it
```

A development run sends no usage data and never looks for updates. To keep it away from your real settings and
sets, start it with `AUDIAL_TEST_HOME=<an empty folder>`.

Tests:

```bash
npx tsc --noEmit            # types
npm test                    # unit tests (including the contrast floors of both themes)
npm run check:design        # the look: tokens only, no gradients, shadows or stray radii
npm run build && npx playwright test   # end-to-end tests: the real app, hidden, with a fake Live, fake assistants
                                       # and a fake Audial
```

The same checks run on macOS and Windows for every pull request ([CI](.github/workflows/ci.yml)). More in
[CONTRIBUTING.md](CONTRIBUTING.md).

## How it's put together

- `src/main/`: the Electron main process. `agents/` finds, installs and starts each command-line tool with the app's
  configuration; `chat/` has one adapter per tool's structured protocol, turning it into one list of chat events;
  `hub/` is the local endpoint the Live tools and the tools' hooks report to, and keeps the turns for undo; `live/`
  watches Live; `telemetry/` is the opt-in usage data; `update/` decides when to look for and install updates.
- `src/renderer/`: the window (React): the chat, the side panel, the first run, Settings.
- `resources/`: what the app ships with: the Live tools (`python/`, the `audial-live` package from [`live/`](live/)
  as a wheel), the hooks, the instructions the assistant gets, and the list of tools with how much each may change
  (`tools.json`).
- `live/`: the Live tools, `audial-live` on PyPI: the control surface that runs inside Live and the MCP server the
  assistant calls (Python), with their own tests, the Claude plugin and the Claude Desktop extension.
- `test/`: unit, end-to-end and integration tests, and the fakes they use.

Audial's hosted tools come from the [audial-mcp](https://github.com/AudialAI/audial-mcp) server, which the app starts
for the assistant.

## Licence

[Apache License 2.0](LICENSE). The Audial name and logo aren't covered by it: see [TRADEMARKS.md](TRADEMARKS.md).
Ableton and Live are trademarks of Ableton AG; this project is not affiliated with or endorsed by Ableton.

Made by [Audial](https://audialmusic.ai). Security reports: [SECURITY.md](SECURITY.md).
