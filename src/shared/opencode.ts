// The OpenCode versions Assist runs, shared by the app and its window.
/** The OpenCode 1 Assist was first made for: still run as it was (its config format, its API, its plugin hooks). */
export const OPENCODE_V1 = "1.19.6";
/** The OpenCode 2 Assist installs (new installs, and in place of an OpenCode 2 it can't run). OpenCode 2 moved its API
 * under /api and changed its config, plugins and events between minor versions, and Assist's fence is a plugin that
 * relies on them, so Assist runs only the minor it was tested with (2.7.x, see opencodeSupport). */
export const OPENCODE_V2 = "2.7.0";

/** How Assist runs this OpenCode (a version from `opencode --version`): "v1" (1.x, and an unknown version, as before),
 * "v2" (2.7.x), or "update" (any other OpenCode 2 or later, and 0.0.0 builds such as OpenCode 2's betas: Assist
 * offers OPENCODE_V2 instead). */
export function opencodeSupport(version: string | null | undefined): "v1" | "v2" | "update" {
  const m = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return "v1";
  const [major, minor, patch] = m.slice(1).map(Number);
  if (major === 0 && minor === 0 && patch === 0) return "update";
  if (major < 2) return "v1";
  return major === 2 && minor === 7 ? "v2" : "update";
}

export const OPENCODE_UPDATE_TEXT = `Assist works with OpenCode 2.7. Install OpenCode ${OPENCODE_V2} to use it.`;
