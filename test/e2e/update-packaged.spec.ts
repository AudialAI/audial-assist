// The whole macOS update, with two signed builds: the installed one (AUDIAL_E2E_APP, its own copy) finds the newer
// one on a local feed (AUDIAL_UPDATE_DIR: the newer build's dist-app, with latest-mac.yml and its zip), downloads it,
// says it is ready, and Squirrel puts it in place when the app quits. Skipped unless both are set; CONTRIBUTING.md
// ("Testing a whole update") says how to build them. Everything runs under a test home: no real settings, chats or Live. The app is quit, never
// restarted by the updater: a relaunch would start it without the test home.
import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { launch, logsDir, tempHome } from "./helpers";

const APP = process.env.AUDIAL_E2E_APP;
const DIR = process.env.AUDIAL_UPDATE_DIR;
test.skip(!APP || !DIR || process.platform !== "darwin", "needs AUDIAL_E2E_APP and AUDIAL_UPDATE_DIR (two signed macOS builds)");
test.setTimeout(300_000);

const bundle = () => path.resolve(APP!, "..", "..", "..");
const plistVersion = () => execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", path.join(bundle(), "Contents", "Info.plist")], { encoding: "utf8" }).trim();

test("a signed build finds the newer one, downloads it, asks, and is replaced by it when it quits", async () => {
  const feedFile = fs.readFileSync(path.join(DIR!, "latest-mac.yml"), "utf8");
  const newer = /^version: (.+)$/m.exec(feedFile)![1].trim();
  const served: string[] = [];
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || "/").split("?")[0].slice(1));
    served.push(name);
    const file = path.join(DIR!, path.basename(name));
    if (!name || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-length": fs.statSync(file).size });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const home = tempHome();
  const before = plistVersion();
  expect(before).not.toBe(newer);
  try {
    const app = await launch(home, { HOME: home, AUDIAL_UPDATE_FEED: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
    const w = await app.firstWindow();
    expect(await app.evaluate(({ app: a }) => a.getVersion())).toBe(before);
    // The check soon after the start finds it; the download runs in the background, then the card asks.
    const card = w.getByRole("status", { name: "Update" });
    await expect(card).toContainText(`Audial Assist ${newer} is ready`, { timeout: 120_000 });
    await expect(card.getByRole("button", { name: "Restart now" })).toBeVisible();
    expect(served).toContain(`Audial-Assist-${newer}-arm64-mac.zip`);
    await new Promise((r) => setTimeout(r, 30_000)); // Squirrel takes the zip from electron-updater and checks its signature
    await app.close();
    await expect.poll(plistVersion, { timeout: 90_000, intervals: [2000] }).toBe(newer);
    const again = await launch(home, { HOME: home });
    expect(await again.evaluate(({ app: a }) => a.getVersion())).toBe(newer);
    await again.close();
    expect(fs.readFileSync(path.join(logsDir(home), "main.log"), "utf8")).toMatch(/updates: test feed/);
  } finally {
    server.close();
  }
});
