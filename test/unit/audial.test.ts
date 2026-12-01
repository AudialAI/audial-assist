import fs from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { signIn, signOut, status } from "../../src/main/audial/auth";
import { readCredentials, writeCredentials } from "../../src/main/audial/credentials";
import { paths } from "../../src/main/paths";
import { FakeAudial } from "../fakes/fake-audial";
import { tmpdir, WIN } from "./helpers";

let api: FakeAudial;
let opened: string[];
beforeEach(async () => {
  process.env.AUDIAL_TEST_HOME = tmpdir();
  api = new FakeAudial();
  await api.start();
  process.env.AUDIAL_API_BASE_URL = api.base + "/api";
  opened = [];
});
afterEach(async () => { await api.stop(); delete process.env.AUDIAL_TEST_HOME; delete process.env.AUDIAL_API_BASE_URL; });

const open = (u: string) => { opened.push(u); };

test("browser sign-in opens the approval page and saves the credentials on approval", async () => {
  api.pendingPolls = 2;
  const st = await signIn({ open, appVersion: "0.1.0" });
  expect(opened).toEqual([`${api.base}/device?code=ABCD-EFGH`]);
  expect(st).toEqual({ signedIn: true, email: "maya@example.com", subscribed: true, remaining: null });
  expect(readCredentials()).toEqual({ api_key: api.key, user_id: "uid-123", email: "maya@example.com",
    key_name: "Audial Assist on mac", api_base_url: api.base + "/api" });
  const code = api.requests.find((r) => r.url === "/api/auth/device/code")!;
  expect(code.body.client_name).toBe("Audial Assist");
  expect(typeof code.body.device_name).toBe("string");
});

test("the app gets the code to check before the browser opens, and hears when the sign-in is over", async () => {
  api.pendingPolls = 1;
  const seen: unknown[] = [];
  await signIn({ open: (u) => { seen.push(["open", u]); }, appVersion: "0.1.0", onCode: (c) => { seen.push(c); } });
  const url = `${api.base}/device?code=ABCD-EFGH`;
  expect(seen).toEqual([{ code: "ABCD-EFGH", url }, ["open", url], null]);
});

test("a refused sign-in also clears the code", async () => {
  api.outcome = "deny";
  const seen: unknown[] = [];
  await signIn({ open, appVersion: "0.1.0", onCode: (c) => { seen.push(c); } });
  expect(seen.at(-1)).toBeNull();
});

test("the API's zero poll interval is floored at a second", async () => {
  api.pendingPolls = 2;
  await signIn({ open, appVersion: "0.1.0" });
  const polls = api.requests.filter((r) => r.url === "/api/auth/device/token").map((r) => r.at);
  expect(polls).toHaveLength(3);
  expect(polls[1] - polls[0]).toBeGreaterThanOrEqual(950);
  expect(polls[2] - polls[1]).toBeGreaterThanOrEqual(950);
});

test("a second sign-in while one waits reuses it and shows the same page again", async () => {
  api.pendingPolls = 1;
  const [a, b] = await Promise.all([signIn({ open, appVersion: "0.1.0" }), signIn({ open, appVersion: "0.1.0" })]);
  expect(a).toEqual(b);
  expect(a.signedIn).toBe(true);
  expect(api.requests.filter((r) => r.url === "/api/auth/device/code")).toHaveLength(1);
  expect(opened).toEqual([`${api.base}/device?code=ABCD-EFGH`, `${api.base}/device?code=ABCD-EFGH`]);
  await signIn({ open, appVersion: "0.1.0" }); // once it's over, a new sign-in starts afresh
  expect(api.requests.filter((r) => r.url === "/api/auth/device/code")).toHaveLength(2);
});

test("the credentials file is private", async () => {
  await signIn({ open, appVersion: "0.1.0" });
  if (!WIN) expect(fs.statSync(paths().audialCredentials).mode & 0o777).toBe(0o600);
});

test("a refused or expired sign-in leaves no credentials", async () => {
  api.outcome = "deny";
  expect(await signIn({ open, appVersion: "0.1.0" })).toEqual({ signedIn: false, error: "Sign-in was cancelled in the browser." });
  api.outcome = "expire"; api.pendingPolls = 0;
  expect((await signIn({ open, appVersion: "0.1.0" })).error).toMatch(/expired/);
  expect(readCredentials()).toBeNull();
});

test("status: signed in with a plan, without a plan, signed out, offline", async () => {
  expect(await status("0.1.0")).toEqual({ signedIn: false });
  await signIn({ open, appVersion: "0.1.0" });
  const req = () => api.requests.filter((r) => r.url === "/api/functions/allowance").at(-1)!;
  expect(await status("0.1.0")).toEqual({ signedIn: true, email: "maya@example.com", subscribed: true, remaining: null });
  expect(req().headers["x-audial-client"]).toBe("audial-assist/0.1.0");
  api.subscribed = false; api.remaining = 2;
  expect(await status("0.1.0")).toMatchObject({ signedIn: true, subscribed: false, remaining: 2 });
  api.revoked.push(api.key);
  expect(await status("0.1.0")).toEqual({ signedIn: false, error: "signed-out" });
  api.revoked.length = 0;
  await api.stop();
  expect(await status("0.1.0")).toMatchObject({ signedIn: true, error: "offline" });
  await api.start(); // afterEach stops it
});

test("credentials issued for another API are not used", () => {
  writeCredentials({ api_key: "k", user_id: "u", email: null, key_name: null, api_base_url: "https://other.example/api" });
  expect(readCredentials()).toBeNull();
});

test("sign out revokes the key and deletes the file", async () => {
  await signIn({ open, appVersion: "0.1.0" });
  expect(await signOut("0.1.0")).toEqual({ signedIn: false });
  expect(api.revoked).toEqual([api.key]);
  expect(fs.existsSync(paths().audialCredentials)).toBe(false);
});

test("the Audial key is never logged", async () => {
  const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m));
  await signIn({ open, appVersion: "0.1.0" });
  await status("0.1.0");
  await signOut("0.1.0");
  for (const s of spies) for (const call of s.mock.calls) expect(JSON.stringify(call)).not.toContain(api.key);
  spies.forEach((s) => s.mockRestore());
});
