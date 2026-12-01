# Security

## Reporting a vulnerability

Email **contact@audialmusic.ai** with "Audial Assist security" in the subject. Please include what you found, the
app's version (Settings → Updates), your operating system, and steps to reproduce it. Do not open a public issue for
a vulnerability.

We aim to reply within 3 working days and to fix confirmed problems in the next release.

## What is in scope

The app in this repository: the main process (`src/main/`), the window (`src/renderer/`), the hooks
(`resources/hooks/`), the configuration it writes for each assistant, and its updates. In particular:

- **The local hub.** The Live tools and the assistants' hooks report to the app over a Unix socket (mode 0600) on
  macOS, or a named pipe with a new random name each run on Windows. Another user on the computer writing to it, or
  a web page reaching it, is a vulnerability.
- **OpenCode's server** listens on 127.0.0.1 only, with a random password for each launch that stays in the app's
  main process. Provider keys from OpenCode's answers never reach the window.
- **Permissions.** Live and Audial tools are pre-approved by their read, write and destructive labels
  (`resources/tools.json`) according to the mode the user picked; every other shell, file and web action keeps the
  assistant's own question. An action running without the question the chosen mode requires is a vulnerability.
  "Never ask" is the user's explicit choice to let the assistant act without questions.
- **Files the app writes:** the Audial sign-in (`~/.audial/credentials.json`), chat transcripts and usage-data files
  are readable only by the user.
- **Updates.** On macOS, Squirrel installs only an update signed by the same Developer ID. On Windows the installer
  isn't signed; it is checked against the sha512 in the release's `latest.yml`, fetched over HTTPS. A way to make
  the app install something else is a vulnerability.
- **Usage data.** An event carrying anything [TELEMETRY.md](TELEMETRY.md) says is never sent (what you type, paths,
  set, track or clip names, audio, keys) is a vulnerability.

By design, the assistant you connect can change your open Live Set and, within the questions you allow, run
commands and edit files: treat it as having that control.

## Elsewhere

- **The Live tools** (the control surface and MCP server, in [`live/`](live/)): see their own security policy,
  [live/SECURITY.md](live/SECURITY.md).
- **Claude Code, Codex and OpenCode** are their vendors' software: report problems in them to their vendors.
- **Audial's hosted services** (the API, the website, sign-in): contact@audialmusic.ai, as above.

## Supported versions

The latest release only. The app updates itself.
