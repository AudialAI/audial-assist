# Trademarks

The source code in this repository is licensed under the Apache License 2.0 (see `LICENSE`). That licence covers the
code only. It does not grant any right to use the **Audial** name, the Audial logo, or the names "Audial Assist" and
"Audial for Live", all of which belong to Audial.

If you fork or redistribute this project:

- Give your version a different name and a different logo. Do not call it "Audial", "Audial Assist" or anything that
  could be taken for ours.
- Replace the Audial logo in your builds: `resources/icon.icns`, `resources/icon-1024.png`,
  `resources/trayTemplate.png`, `resources/trayTemplate@2x.png`, and the logo drawn in the window
  (`src/renderer/chat/Logo.tsx`).
- Change the app's name and id (`src/shared/brand.ts`, `package.json`, `electron-builder.yml`), so your app and ours
  can be installed side by side and never read each other's settings.
- Change where it sends usage data (`POSTHOG_KEY` and `DEFAULT_HOST` in `src/main/telemetry/client.ts`), or remove
  them, so your users' events don't go to Audial. `TELEMETRY.md` says more.
- Change where it looks for updates (`publish` in `electron-builder.yml`), so your users get your releases, not ours.
- You may say, truthfully, that your project is "based on Audial Assist" and link to this repository.

Audial's hosted tools (stem splitting, synth presets, transcription and the rest) are a service, not part of this
licence. A fork may keep calling them; each user then needs their own Audial account and plan, under Audial's terms.

Ableton and Live are trademarks of Ableton AG. Claude and Claude Code are trademarks of Anthropic; ChatGPT and Codex
are trademarks of OpenAI. This project is independent and is not affiliated with or endorsed by any of them.

Questions: contact@audialmusic.ai
