// The OpenCode versions Assist runs, shared by the app and its window.
/** The OpenCode 1 Assist was first made for: still run as it was (its config format, its API, its plugin hooks). */
export const OPENCODE_V1 = "1.19.6";
/** The OpenCode 2 Assist installs (new installs, and in place of an OpenCode 2 it can't run). OpenCode 2 moved its API
 * under /api and changed its config, plugins and events between minor versions, so Assist runs only the minors it was
 * tested with (2.7 and later 2.x, see opencodeSupport). */
export const OPENCODE_V2 = "2.7.0";
const V2_MIN_MINOR = 7;

/** How Assist runs this OpenCode (a version from `opencode --version`): "v1" (1.x, and an unknown version, as before),
 * "v2" (2.7 and later 2.x), or "update" (another OpenCode 2 or later: Assist offers OPENCODE_V2 instead). */
export function opencodeSupport(version: string | null | undefined): "v1" | "v2" | "update" {
  const m = version?.match(/^(\d+)\.(\d+)\./);
  if (!m || Number(m[1]) < 2) return "v1";
  return Number(m[1]) === 2 && Number(m[2]) >= V2_MIN_MINOR ? "v2" : "update";
}

export const OPENCODE_UPDATE_TEXT = `Assist works with OpenCode 2.7. Install OpenCode ${OPENCODE_V2} to use it.`;
