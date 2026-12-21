# What Audial Assist sends, and how to turn it off

Audial Assist can send Audial usage data: which features you use, and reports of the errors the app runs into. **It
sends nothing unless you choose "Share usage data"**, and "Don't share" sends nothing at all, error reports included.

You choose once, on the first run: "Share usage data?", with two buttons, "Share usage data" and "Don't share", and
nothing chosen for you. The line under the question says:

> Which features you use and the errors the app runs into. Never what you type, file or set names, or audio. If you
> sign in to Audial, it's linked to your Audial account.

You can change it at any time in **Settings → Usage data**, where **Show what's shared** lists every event this
computer has sent.

The data is pseudonymous, not anonymous: events carry a random id made for this install, and if you sign in to
Audial they are linked to your Audial account (below).

All of it is in this repository: the list of events and fields is `src/main/telemetry/events.ts`, the sending is
`src/main/telemetry/client.ts`, and the error scrubbing is `src/main/telemetry/scrub.ts`. A unit test fails if this
file leaves out an event or a field that the code can send.

## Never sent

- what you type, and the assistant's replies;
- file paths;
- the names of your sets, tracks and clips;
- audio;
- plug-in settings;
- your Audial key or your email address.

## The events

Each event is sent with the fields below and nothing else. A field holds only the kind of value described: a fixed
word from a list, a version number, a count, yes or no. Anything else is dropped before the event is queued.

| Event | When | Fields |
|---|---|---|
| `app_first_open` | The first time the app opens with sharing on | `app_version` (e.g. `0.2.0`), `os` (`macos`, `windows`), `os_version` (e.g. `26.5`), `cpu` (`arm64`, `x64`) |
| `app_open` | Each time the app opens | none |
| `live_connected` | Live connects (once per run for each Live version) | `live_version` (e.g. `12.4.16`) |
| `ai_detected` | The app starts your AI (once per run for each one) | `cli` (`claude`, `codex`, `opencode`), `cli_version` (e.g. `2.1.330`) |
| `chat_started` | A chat starts | `resumed` (true when it carries on an earlier chat) |
| `turn_done` | The assistant finishes a reply | `duration_ms` (how long it took; absent when the app can't tell), `live_tool_calls` (how many Live tools ran), `live_tools` (how many times each ran, by the tool's name in the app, e.g. `{"transport": 1}`), `error` (whether anything failed), `changed` (whether the set changed) |
| `undo` | You press Undo this turn | none |
| `quick_action` | You use a quick action in the side panel | `action`: `split_stems`, `synth_preset`, `add_vocals`, `align`, `mix_check` or `export` |
| `audial_signed_in` | You sign in to Audial from the app | none |
| `audial_tool` | One of Audial's tools finishes (in the chat view) | `tool` (its name, e.g. `stem_split`), `result` (`ok`, `error`, `denied`, `stopped`) |
| `align_result` | Align MIDI to audio finishes (once for each clip, in the chat view) | `method` (`onset`, `uniform`, `original`), `basis` (`map`, `identity`, `far`, `unsure`, `none`) |
| `update_installed` | The app opens for the first time after an update | `version` (the new version) |
| `error` | Something breaks | `category` (below), `stack` (where in the app's code; below) |

Tool names come from the list of tools bundled with the app (`resources/tools.json`); any other name is left out.

### Error reports

`category` is one of:

| Category | What happened |
|---|---|
| `main_crash` | an error nothing caught, in the app's main process |
| `main_rejection` | a failed promise nothing handled, in the main process |
| `renderer_crash` | the window's process ended unexpectedly |
| `renderer_error` | an error nothing caught, in the window |
| `start_failed` | the app couldn't start |
| `assistant_start_failed` | the app couldn't start your AI |
| `assistant_exited` | your AI's process stopped by itself |
| `chat_view_failed` | the chat view couldn't open, so the terminal showed instead |
| `tools_failed` | the app's tools (Live control, Audial's tools) didn't start |

`stack` is the error's type and the lines of the app's own code it went through, for example:

```text
TypeError (ENOENT)
    at LiveConnection.call (app/dist/main.js:1234:56)
    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)
```

Before it is sent, the error's **message is removed** (a message can hold a set, track or clip name, a path or what
you typed). Only the type (`TypeError`) and a plain error code (`ENOENT`) stay. Paths inside the app are made relative
(`app/dist/main.js`); every other path becomes `<path>`. A function name that doesn't look like code becomes `<fn>`.
Your account's name never stays. Some categories send no stack at all. The same error is sent once per run, and at
most 20 per run.

## What every event carries

Each event is sent as one entry of a batch, exactly like this:

```json
{
  "uuid": "2f1c…",
  "event": "turn_done",
  "distinct_id": "8b0d6c1e-…",
  "timestamp": "2026-11-27T12:00:00.000Z",
  "properties": {
    "duration_ms": 10400,
    "live_tool_calls": 1,
    "live_tools": { "transport": 1 },
    "error": false,
    "changed": true,
    "$lib": "audial-assist",
    "$geoip_disable": true,
    "$ip": "0.0.0.0"
  }
}
```

- `distinct_id` is a random id made on this computer the first time you choose Share (the install id). It isn't
  derived from anything about you or your computer. Settings → Show what's shared shows it.
- `$lib` says the event came from Audial Assist.
- `$geoip_disable` asks PostHog not to work out a location from the connection's IP address.
- `$ip` is always `0.0.0.0`, a placeholder. PostHog stores the connection's IP address with an event only when the
  event doesn't carry one, so it keeps the placeholder instead of your address.
- `uuid` and `timestamp`: the event's own id and when it happened.

### `$identify`: after you sign in to Audial

If you sign in to Audial with sharing on, the app sends one more event, once, that links the install id to your
Audial account's id (a random id Audial's sign-in gives every account):

```json
{ "event": "$identify", "distinct_id": "<your Audial account id>",
  "properties": { "$anon_distinct_id": "<the install id>", "$lib": "audial-assist", "$geoip_disable": true, "$ip": "0.0.0.0" } }
```

From then on this install's events count as your account's. That lets Audial see, for example, whether people who
use the app keep their Audial plan. It is never your email address and never your Audial key (the key in
`~/.audial/credentials.json` is read only by Audial's own tools). Signing out doesn't undo the link.

## Where it goes

- Events go in batches (every 30 seconds, or sooner when 20 are waiting, and when the app quits) as an HTTPS `POST` to
  `https://www.audialmusic.ai/a7r/batch`. That address on Audial's website passes them on to
  [PostHog](https://posthog.com) (its US cloud), the product analytics service Audial's website already uses. The
  events land in the same PostHog project as the website's, so a visit, a download and the app's use can be counted
  as one path.
- Like any web request, the connection's IP address reaches audialmusic.ai's host and PostHog's servers. It isn't
  stored with the events (the `$ip` placeholder above) or turned into a location (`$geoip_disable`).
- The app sends the project's public key (`phc_…`) with each batch. It can only add events; it can't read anything.
- Waiting events stay in memory only. When the network is down, they're tried again later (up to 500 wait); events
  PostHog refuses are dropped.
- Audial keeps this data as its privacy policy says (audialmusic.ai). To have it deleted, write to
  contact@audialmusic.ai with the install id from Settings → Show what's shared.

## On this computer

In the app's folder (`~/Library/Application Support/Audial Assist/`):

- `telemetry.json`: your choice and when you made it, the install id, the app version it last opened as (to know an
  update happened), and the Audial account id it was last linked to.
- `telemetry-sent.json`: the last 200 events PostHog accepted, exactly as sent. This is the list in Settings → Show
  what's shared. It never leaves your computer.

Both files are readable only by your account.

## Turning it off

- **In the app:** choose "Don't share" on the first run, or in Settings → Usage data. What was waiting is dropped,
  and a batch on its way is stopped.
- **For this copy of the app entirely** (forks, CI, managed machines): start it with `AUDIAL_TELEMETRY=0` (or `off`,
  `false`, `no`) or `DO_NOT_TRACK=1` in its environment. Then nothing is ever sent, the first-run question doesn't
  show, and the app writes no `telemetry.json`.
- **Development runs** (`npm run dev`, anything but the packaged app) and **test runs** never send to Audial's
  PostHog. `AUDIAL_TELEMETRY_HOST` points them at another address instead (the end-to-end tests use a fake PostHog
  on 127.0.0.1); `AUDIAL_TELEMETRY_FLUSH_MS` shortens the wait between batches for them.
- **If you distribute a fork**, change `POSTHOG_KEY` and `DEFAULT_HOST` in `src/main/telemetry/client.ts` to your
  own, or remove them, so your users' events don't go to Audial.

## Report a problem

Help → **Report a problem** isn't usage data, and works whatever you chose above, "Don't share" included. It saves a
text file on this computer (`Audial Assist report <date> <time>.txt`, in Downloads), shows it in Finder or File
Explorer, and opens an email to contact@audialmusic.ai for you to attach it to. The app sends nothing itself: the file
reaches Audial only if you send that email. It holds the app's, the system's and Live's versions, the AI you chose and
its version, your usage-data choice, the last error (its type, code and where in the app's code, never its message)
and the end of the app's log, with paths, names, your account's name and anything that looks like a key taken out. It
never holds what you typed, or set, track, clip or file names. You can read it before you send it.

## What isn't here

A separate research programme may come later, with its own opt-in, its own consent text and its own section in this
file. Nothing in this file collects what it would, and choosing Share here doesn't sign you up for it.
