import { _electron as electron, expect, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { hubAddress } from "../../src/main/paths";

export const ROOT = path.resolve(__dirname, "..", "..");
export const WIN = process.platform === "win32";

/** The app's own folder (settings, each set's chat state) under a test home: macOS Application Support, Windows %APPDATA%. */
export const appDir = (home: string) => (WIN ? path.join(home, "AppData", "Roaming", "Audial Assist") : path.join(home, "Library", "Application Support", "Audial Assist"));
/** Where the app writes main.log under a test home. */
export const logsDir = (home: string) => (WIN ? path.join(appDir(home), "logs") : path.join(home, "Library", "Logs", "Audial Assist"));
/** The app's hub under a test home: <home>/hub.sock, or on Windows the named pipe derived from the home's path. */
export const hubPath = (home: string) => hubAddress({ platform: process.platform, tmp: os.tmpdir(), testHome: home });

/** The hub answers (a connection is accepted). */
export function hubUp(home: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(hubPath(home));
    c.once("connect", () => { c.destroy(); resolve(true); });
    c.once("error", () => resolve(false));
  });
}

/** POST to the app's hub, as the hooks and the Live tools do. */
export function hubPost(home: string, url: string, body: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: hubPath(home), path: url, method: "POST" }, (res) => {
      let t = ""; res.on("data", (d) => (t += d)); res.on("end", () => resolve(t));
    });
    req.on("error", reject);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

/**
 * Opens a dialog from the strip's button. The strip changes its buttons when Live connects ("New chat" appears), so a
 * click at that moment can land on the button beside it: the click is tried again until the dialog shows.
 */
export async function openDialog(w: Page, button: string, dialog = button) {
  const d = w.getByRole("dialog", { name: dialog });
  await expect(async () => {
    if (!(await d.isVisible())) await w.getByRole("button", { name: button, exact: true }).click();
    await expect(d).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  return d;
}

/** A temp home for one app run: every app path lives under it (AUDIAL_TEST_HOME). */
export function tempHome(): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "afl-e2e-"));
}

/** Launch the built app with a hidden window. `env` adds to (and overrides) the test environment. */
export async function launch(home: string, env: Record<string, string> = {}): Promise<ElectronApplication> {
  const exe = process.env.AUDIAL_E2E_APP;
  return electron.launch({
    ...(exe ? { executablePath: exe, args: [] } : { args: [path.join(ROOT, "dist", "main.js")] }),
    // AUDIAL_MIGRATE=1: the tests run the unpackaged app, which otherwise skips the carry-over and Live's open-app flag.
    env: { ...process.env, AUDIAL_TEST_HOME: home, AUDIAL_HIDE_WINDOW: "1", AUDIAL_MIGRATE: "1", ...env } as Record<string, string>,
  });
}
