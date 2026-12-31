// The OpenCode versions Assist runs, shared by the app and its window.
/** The OpenCode Assist runs. OpenCode 2 serves its API under /api (POST /session is refused, /event and /mcp return its
 * web app) and starts its MCP servers in a shared background service, so neither view works with it yet: Assist offers
 * this version instead. */
export const OPENCODE_V1 = "1.19.6";

/** True for OpenCode 2 and later (a version from `opencode --version`). */
export function isOpenCode2(version: string | null): boolean {
  const m = version?.match(/^(\d+)\./);
  return !!m && Number(m[1]) >= 2;
}

export const OPENCODE_V2_TEXT = `Assist doesn't work with OpenCode 2 yet: it can't open OpenCode 2's chat or start Assist's tools in it. `
  + `Install OpenCode ${OPENCODE_V1} to use OpenCode with Assist now. Support for OpenCode 2 is coming.`;
