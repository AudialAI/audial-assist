// The product's name, id and links, in one place for the main process and the window. The app was called
// "Audial for Live" until 2026-11-27: LEGACY is kept only to carry an earlier install's data across (src/main/migrate.ts)
// and to recognise the marked part of a set's CLAUDE.md written before the rename.

export const APP_NAME = "Audial Assist";
export const TAGLINE = "The AI assistant for your DAW (Ableton Live today)";
/** The macOS bundle id; Live's control surface opens the app by it (~/.audial/live/open-app.json). */
export const BUNDLE_ID = "ai.audialmusic.audialassist";
/** How the app names itself to Audial's API (x-audial-client, AUDIAL_CLIENT) and, as audial_assist, to Codex. */
export const CLIENT_ID = "audial-assist";
export const LEGACY = { name: "Audial for Live", bundleId: "ai.audialmusic.audialforlive", marker: "audial-for-live" } as const;

export const SITE = "https://audialmusic.ai";
/** Where problem reports and questions go (Help → Report a problem). */
export const CONTACT = "contact@audialmusic.ai";

/** A page on audialmusic.ai, tagged so the site's analytics can tell the visit came from the app (`campaign`: where in
 * the app the link is). */
export function siteLink(pathname: string, campaign: string): string {
  return `${SITE}${pathname}?utm_source=${CLIENT_ID}&utm_medium=app&utm_campaign=${encodeURIComponent(campaign)}`;
}

/** The About window (the app menu's "About Audial Assist"). */
export function aboutPanel(version: string) {
  return { applicationName: APP_NAME, applicationVersion: version, version: "", credits: TAGLINE, copyright: "Copyright © 2026 Audial" };
}
