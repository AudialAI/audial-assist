// The shared Audial sign-in on this computer: ~/.audial/credentials.json, the same file and format the SDK's
// save_credentials writes, so audial-mcp, the `audial` command and the SDK all use the app's sign-in.
import fs from "node:fs";
import path from "node:path";
import { paths } from "../paths";

export interface Credentials {
  api_key: string;
  user_id: string;
  email: string | null;
  key_name: string | null;
  api_base_url: string;
}

/** Same default and override variable as the SDK (audial/api/constants.py). */
export function apiBase(): string {
  return (process.env.AUDIAL_API_BASE_URL || "https://api.audialmusic.ai/api").replace(/\/+$/, "");
}

export function readCredentials(): Credentials | null {
  try {
    const c = JSON.parse(fs.readFileSync(paths().audialCredentials, "utf8"));
    if (!c || typeof c.api_key !== "string" || !c.api_key || typeof c.user_id !== "string" || !c.user_id) return null;
    // Like the SDK: a sign-in is only used with the API that issued it.
    return c.api_base_url === apiBase() ? (c as Credentials) : null;
  } catch {
    return null;
  }
}

export function writeCredentials(c: Credentials): void {
  const file = paths().audialCredentials;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function clearCredentials(): void {
  try { fs.unlinkSync(paths().audialCredentials); } catch { /* not signed in */ }
}
