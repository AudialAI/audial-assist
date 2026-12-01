// Audial Assist: tells the app when an OpenCode turn has ended (session.idle), with the session id so the app
// can resume this chat later. Sub-sessions (an agent's helpers) are ignored: their idle isn't the end of the user's
// turn, and their id isn't the chat to resume. Written into the set's workspace by the app; loaded automatically.
import { execFile } from "node:child_process";

async function isSubSession(client, id) {
  try {
    const r = await client.session.get({ path: { id } });
    return Boolean(r && r.data && r.data.parentID);
  } catch {
    return false; // can't tell: report it
  }
}

export const AudialAssist = async ({ client }) => ({
  event: async ({ event }) => {
    if (!event || event.type !== "session.idle") return;
    const hook = process.env.AUDIAL_HOOK;
    if (!hook || !process.env.AUDIAL_APP_SOCKET) return;
    const id = (event.properties && event.properties.sessionID) || null;
    if (id && client && (await isSubSession(client, id))) return;
    const body = JSON.stringify({ sessionID: id });
    // AUDIAL_HOOK is the hook's path, or (Windows: uv and the Python hook) a JSON list to run.
    let argv = [hook];
    if (hook.startsWith("[")) { try { argv = JSON.parse(hook); } catch { return; } }
    await new Promise((resolve) => execFile(argv[0], [...argv.slice(1), "opencode", "turn-end", body], { timeout: 5000, windowsHide: true }, () => resolve()));
  },
});
