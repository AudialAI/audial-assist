# Contributing to Audial Assist

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

- **Questions, ideas and beta feedback:** [Discussions](https://github.com/AudialAI/audial-assist/discussions).
- **Bugs:** [open an issue](https://github.com/AudialAI/audial-assist/issues/new/choose). Include the app's version
  (Settings → Updates), your operating system, your Live version and which AI you use (Claude Code, Codex or
  OpenCode, with its version). The app's log is `~/Library/Logs/Audial Assist/main.log` on a Mac and
  `%APPDATA%\Audial Assist\logs\main.log` on Windows. Read it before you attach it: it can hold your set's name and
  file paths.
- **Security problems:** not in an issue, please. See [SECURITY.md](SECURITY.md).
- **Your Audial account or plan:** contact@audialmusic.ai.

## How this repository works

This is where Audial Assist is developed: the app at the top level, and the Live tools (`audial-live` on PyPI) in
[`live/`](live/). Pull requests are reviewed and merged here like any other. The downloads and the app's updates come
from a separate repository, [audial-assist-releases](https://github.com/AudialAI/audial-assist-releases), because
every installed copy looks there for updates.

Release tags: `v<version>` for the app, `live-v<version>` for the Live tools.

## Set up

You need Node.js 22 and npm, on macOS or Windows. Python 3 on the PATH lets a few hook tests run (they're skipped
without it).

```bash
npm ci
node scripts/fetch-uv.mjs   # uv for this computer, sha256-checked (--all fetches the Mac and Windows builds)
npm run build
npx electron .
```

A development run uses your real home folder: your settings, your sets' folders, and Live's control surface. To try
the app without touching them, start it with `AUDIAL_TEST_HOME=<an empty folder>`. A development run never sends
usage data and never looks for updates.

`npm run rebuild` compiles the terminal library (node-pty) for this Electron; its prebuilt binaries work too.

## Tests

| Command | What it checks |
|---|---|
| `npx tsc --noEmit` | types |
| `npm test` | the unit tests, with fakes for Live, Audial's API, the terminal and each assistant's protocol (`test/fakes/`) |
| `npm run check:design` | the window's look stays inside the rules: colours only from the `--c-*` tokens, no gradients or shadows, square corners (quiet buttons 6 px, dots round), no emoji or Lucide icons |
| `npm run build && npx playwright test` | end-to-end: the real app in a hidden window, under a temporary home, against a fake Live, fake assistants, a fake Audial and a fake PostHog |
| `npx vitest run test/integration` | the configuration the app writes for each assistant, read by the real `codex` and `opencode` (skipped when they aren't installed); nothing is sent to a model |
| `AUDIAL_LIVE=1 npx vitest run test/live` | the Live connection against a real Live with the Audial control surface on. It changes the open set: use a new, unsaved one |

CI runs the types, the unit tests and the end-to-end tests on macOS and Windows for every pull request, and builds
the Windows installer. It also runs the Live tools' tests and builds their wheel, and checks every file for
committed secrets.

### The Live tools (`live/`)

You need [uv](https://docs.astral.sh/uv/).

```bash
cd live
uv sync                 # Python and the dependencies, from uv.lock
uv run pytest           # unit and end-to-end tests against a fake Live
uv run ruff check       # lint
uv build --wheel        # the wheel, into live/dist/
AUDIAL_LIVE=1 uv run pytest -m live tests/live -s   # against a running Live with the Audial control surface on
```

The app bundles one committed wheel (`resources/python/`), so every build, CI's included, ships exactly that one. To
change it: `uv build --wheel` in `live/`, then `node scripts/copy-wheel.mjs` at the top level, and commit both.

`AUDIAL_SHOTS=<folder> npx playwright test test/e2e/screenshots.spec.ts` saves screenshots of the window.

### Testing a whole update

`test/e2e/update.spec.ts` checks updates against a local feed. The full macOS update (Squirrel replacing the app)
needs two builds signed with the same Developer ID:

```bash
OUT=/tmp/assist-update && npm run build
CSC_NAME="<your Developer ID Application name>" npx electron-builder --mac zip --arm64 --publish never \
  -c.npmRebuild=false -c.directories.output=$OUT/a
# the same with "version": "0.1.1" in package.json (npm run build first), into $OUT/b; then put package.json back
ditto "$OUT/a/mac-arm64/Audial Assist.app" "$OUT/run/Audial Assist.app"
AUDIAL_E2E_APP="$OUT/run/Audial Assist.app/Contents/MacOS/Audial Assist" AUDIAL_UPDATE_DIR="$OUT/b" \
  npx playwright test test/e2e/update-packaged.spec.ts
```

Squirrel leaves `~/Library/Caches/ai.audialmusic.audialassist.ShipIt` behind; delete it after.

## Pull requests

- Keep each one to one change, with a test that fails without it.
- Both platforms: the app ships for macOS and Windows. Paths, processes and shells differ; the unit tests take the
  platform as a parameter where they can.
- Words in the app are plain and short, and say what happens ("Undo this turn", not "Revert operation").
- **Usage data:** a new event or field needs a line in [TELEMETRY.md](TELEMETRY.md) (a unit test fails without it)
  and a reason. Never anything a user typed, a file or set name, a path, or audio.
- **No new network calls, vendors or data flows** without an issue or discussion first.
- **No bypass flags** for the assistants beyond the user's own "Never ask" choice.
- Run `npx tsc --noEmit`, `npm test` and, for anything in the window, the end-to-end tests.

## Licence

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), as section 5
of the licence says. No separate agreement to sign. The Audial name and logo stay Audial's: see
[TRADEMARKS.md](TRADEMARKS.md).

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
