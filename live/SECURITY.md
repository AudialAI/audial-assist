# Security

## Reporting a vulnerability

Email **contact@audialmusic.ai** with "audial-live security" in the subject. Please include what you found, the
version (`audial-live --version`), your operating system and Live version, and steps to reproduce it. Do not open a
public issue for a vulnerability.

We aim to reply within 3 working days and to fix confirmed problems in the next release.

## What is in scope

- The control-surface script that runs inside Live (`src/audial_live/remote_script/Audial`) and the MCP server
  (`src/audial_live`).
- By design the script listens only on `127.0.0.1` (ports 9890-9899), and every connection must present a random
  token that Live writes to `~/.audial/live/session.json`, readable only by the current user. A way around either is
  a vulnerability.
- Tools can run arbitrary Live API calls (`live_api`, `run_batch`) and read and write files you point them at. That
  is what the tool is for: treat the AI client you connect as having full control of your open Live Set.

## Supported versions

The latest release only.
