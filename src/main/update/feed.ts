// Where updates come from. The installed app: the release feed electron-builder wrote into it (app-update.yml: GitHub
// Releases of AudialAI/audial-assist-releases). A test (AUDIAL_TEST_HOME) may point it at a local feed with
// AUDIAL_UPDATE_FEED; outside a test that variable is ignored. A development run has no feed.

export type UpdateFeed = { kind: "release" } | { kind: "url"; url: string } | { kind: "off"; reason: string };

export function updateFeed(env: Record<string, string | undefined>, packaged: boolean): UpdateFeed {
  const test = env.AUDIAL_UPDATE_FEED;
  if (test && env.AUDIAL_TEST_HOME) {
    return /^https?:\/\//.test(test) ? { kind: "url", url: test } : { kind: "off", reason: "AUDIAL_UPDATE_FEED isn't an http(s) URL" };
  }
  if (packaged) return { kind: "release" };
  return { kind: "off", reason: "Updates come with the installed app; this is a development run." };
}
