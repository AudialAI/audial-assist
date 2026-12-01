// Signing in to Audial through the browser approval page (the API's device login, as `audial login` does), and
// what the account allows. Mirrors audial-sdk/audial/api/device_login.py.
import os from "node:os";
import { APP_NAME, CLIENT_ID } from "../../shared/brand";
import type { AudialPending, AudialStatus } from "../../shared/types";
import { apiBase, clearCredentials, readCredentials, writeCredentials, type Credentials } from "./credentials";

export const CLIENT_NAME = APP_NAME; // the approval page names it
const TIMEOUT_MS = 15_000;
const MIN_POLL_MS = 1000; // whatever the API says, never poll faster than this

function deviceName(): string {
  return os.hostname().split(".")[0].trim() || "this computer";
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: any }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(TIMEOUT_MS) });
  let data: any = {};
  try { data = await r.json(); } catch { /* empty */ }
  return { status: r.status, data };
}

function headers(c: Credentials, appVersion: string): Record<string, string> {
  const client = `${CLIENT_ID}/${appVersion}`;
  return { "x-api-key": c.api_key, "x-user-id": c.user_id, "x-audial-client": client, "user-agent": client };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type SignInOpts = {
  open: (url: string) => void | Promise<void>;
  appVersion: string;
  timeoutMs?: number;
  cancelled?: () => boolean;
  /** The code the approval page asks the user to check (before the browser opens), then null when it's over. */
  onCode?: (p: AudialPending | null) => void;
};

let inflight: { url: Promise<string | null>; done: Promise<AudialStatus> } | null = null;

/** Sign in through the browser. A second click while one sign-in waits shows the same approval page again and
 * shares its result, instead of starting another. */
export async function signIn(opts: SignInOpts): Promise<AudialStatus> {
  if (inflight) {
    const run = inflight;
    const url = await run.url;
    if (url) await opts.open(url);
    return run.done;
  }
  let gotUrl!: (u: string | null) => void;
  const url = new Promise<string | null>((r) => (gotUrl = r));
  const run = { url, done: signInOnce(opts, gotUrl).finally(() => {
    gotUrl(null);
    if (inflight === run) inflight = null;
    opts.onCode?.(null);
  }) };
  inflight = run;
  return run.done;
}

async function signInOnce(opts: SignInOpts, gotUrl: (u: string) => void): Promise<AudialStatus> {
  const base = apiBase();
  let start;
  try {
    start = await post(`${base}/auth/device/code`, { client_name: CLIENT_NAME, device_name: deviceName() });
  } catch {
    return { signedIn: false, error: "Couldn't reach Audial to sign in. Check your connection and try again." };
  }
  if (start.status !== 200 || !start.data.device_code) return { signedIn: false, error: `Couldn't start signing in (HTTP ${start.status}).` };
  const { device_code, verification_uri_complete, user_code } = start.data;
  const secs = Number(start.data.interval ?? 5);
  const interval = Math.max(MIN_POLL_MS, (Number.isFinite(secs) ? secs : 5) * 1000);
  const deadline = Date.now() + Math.min(opts.timeoutMs ?? 600_000, Number(start.data.expires_in ?? 600) * 1000);
  gotUrl(verification_uri_complete);
  opts.onCode?.({ code: typeof user_code === "string" ? user_code : null, url: verification_uri_complete });
  await opts.open(verification_uri_complete);
  while (Date.now() < deadline) {
    if (opts.cancelled?.()) return { signedIn: false, error: "cancelled" };
    let r;
    try {
      r = await post(`${base}/auth/device/token`, { device_code });
    } catch {
      await sleep(interval); // a dropped connection isn't a refusal
      continue;
    }
    if (r.status === 200 && r.data.api_key) {
      writeCredentials({ api_key: r.data.api_key, user_id: r.data.user_id, email: r.data.email ?? null,
        key_name: r.data.key_name ?? null, api_base_url: base });
      return status(opts.appVersion);
    }
    const err = r.data.error;
    if (err === "access_denied") return { signedIn: false, error: "Sign-in was cancelled in the browser." };
    if (err === "expired_token") return { signedIn: false, error: "The sign-in code expired before it was approved. Start again." };
    await sleep(err === "slow_down" ? interval + 5000 : interval);
  }
  return { signedIn: false, error: "The sign-in code expired before it was approved. Start again." };
}

export async function status(appVersion: string): Promise<AudialStatus> {
  const c = readCredentials();
  if (!c) return { signedIn: false };
  try {
    const r = await fetch(`${apiBase()}/functions/allowance`, { headers: headers(c, appVersion), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (r.status === 401 || r.status === 403) return { signedIn: false, error: "signed-out" };
    if (!r.ok) return { signedIn: true, ...(c.email ? { email: c.email } : {}), error: `HTTP ${r.status}` };
    const a = await r.json();
    return { signedIn: true, ...(c.email ? { email: c.email } : {}), subscribed: !!a.subscribed, remaining: a.remaining ?? null };
  } catch {
    return { signedIn: true, ...(c.email ? { email: c.email } : {}), error: "offline" };
  }
}

/** Sign this computer out of Audial: revoke the key (best effort, like the SDK) and delete the shared file. */
export async function signOut(appVersion: string): Promise<AudialStatus> {
  const c = readCredentials();
  if (c) {
    try { await post(`${apiBase()}/auth/revoke`, {}, headers(c, appVersion)); } catch { /* offline: still sign out here */ }
  }
  clearCredentials();
  return { signedIn: false };
}
