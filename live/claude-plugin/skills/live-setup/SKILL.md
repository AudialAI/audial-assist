---
name: live-setup
description: Use when the user wants to set up, install, update or check Audial for Ableton Live, or when an audial-live tool says Live isn't reachable, that the Audial control surface is off or missing, or reports a script_version older than this plugin's.
---

# Setting up Audial for Ableton Live

The audial-live tools need the Audial control surface: a script that runs inside Live, installed in
`<User Library>/Remote Scripts/Audial`. This plugin does not put it there by itself. Never write into Live's
folders unless the user has asked you to.

## 1. Check

Call `live_status`.

- `connected: true`: the setup works. If its `script_version` is older than this plugin's version (the one in
  `uvx audial-live==0.1.11`), offer step 2 to update the script. If it is newer, leave it alone: the Audial Assist
  app installs its own copy.
- `connected: false`: find out which part is missing. You may run `uvx audial-live==0.1.11 doctor` in a terminal
  for the user. It only reads: Live's preferences, the version of the installed script, and a test connection to
  Live. Its "Audial script" line says whether the script is installed; its "Live" line says whether Live answered.

If the script is installed and Live is running but not connected, go to step 3.

## 2. Install or update the script (only with the user's go-ahead)

Explain what the command does and let the user run it in a terminal, or run it yourself if they ask you to:

```
uvx audial-live==0.1.11 install
```

- It copies the script into `<User Library>/Remote Scripts/Audial`. It finds the User Library from Live's
  preferences (by default `~/Music/Ableton/User Library` on macOS and `Documents\Ableton\User Library` on
  Windows). Nothing else in Live's folders changes.
- It refuses to replace an `Audial` folder it didn't make. Never add `--force` unless the user has confirmed that
  folder can be replaced.
- If Live is open with Audial switched on, it reloads the script in place. If tools misbehave afterwards, ask the
  user to restart Live.
- Users of the Audial Assist app can skip this step: the app installs and updates the script itself.

## 3. Switch it on (the user does this in Live)

You can't click in Live. Ask the user to:

1. Restart Live if it was open while the script was installed.
2. Open Live's Settings (the Live menu on macOS, the Options menu on Windows), go to **Link, Tempo & MIDI**, and
   under **Control Surface** choose **Audial** in any free slot. It can run next to other control surfaces.

Then call `live_status` again and confirm that it says `connected: true`.

## If the audial-live tools are missing

- In Claude Code, `/mcp` shows whether the `audial-live` server started. It needs `uv` on the PATH; the first start
  downloads the package and takes about a minute.
- Claude chat (on the web, the desktop app's Chat tab and mobile) doesn't start local servers. Suggest Claude Code
  on the computer where Live runs.
