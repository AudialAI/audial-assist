// Updates against a local feed (AUDIAL_UPDATE_FEED, honoured only under a test home): Settings shows the version and
// "Check for updates"; a feed with nothing newer says so; a newer version is found and downloaded in the background.
// Windows goes as far as "ready" (the installer is checked against latest.yml's sha512) and the card that asks before
// restarting; the restart itself is never clicked. macOS hands a downloaded zip to Squirrel, which only takes a signed
// app: here the zip isn't served, so the download fails and Settings says why (the full macOS update is checked with
// signed builds, see CONTRIBUTING.md).
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, openDialog, ROOT, tempHome, WIN } from "./helpers";

const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version as string;
let home: string; let live: FakeLive; let app: ElectronApplication; let w: Page; let server: http.Server;
let feedVersion = "0.0.1";
const requests: string[] = [];
const headers: http.IncomingHttpHeaders[] = [];
const payload = crypto.randomBytes(64 * 1024);
const sha512 = crypto.createHash("sha512").update(payload).digest("base64");
const file = () => (WIN ? `Audial-Assist-Setup-${feedVersion}.exe` : `Audial-Assist-${feedVersion}-arm64-mac.zip`);

async function start(): Promise<void> {
  server = http.createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];
    requests.push(url);
    headers.push(req.headers);
    if (url.endsWith(".yml")) {
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end(`version: ${feedVersion}\nfiles:\n  - url: ${file()}\n    sha512: ${sha512}\n    size: ${payload.length}\npath: ${file()}\nsha512: ${sha512}\nreleaseDate: '2026-11-27T00:00:00.000Z'\n`);
    } else if (WIN && url === `/${file()}`) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": payload.length });
      res.end(payload);
    } else {
      res.writeHead(404); res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  home = tempHome();
  const f = fakeBin(home);
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  const feed = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  app = await launch(home, appEnv(home, f, { AUDIAL_UPDATE_FEED: feed }));
  w = await app.firstWindow();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1); // Live connected, the assistant started
}

test.afterEach(async () => { await app?.close(); await live?.stop(); server?.close(); });

const settings = () => openDialog(w, "Settings");

test("Settings shows the version, and Check for updates says it's up to date", async () => {
  feedVersion = "0.0.1";
  await start();
  const dialog = await settings();
  await expect(dialog.getByTestId("app-version")).toHaveText(`Audial Assist ${VERSION}`);
  await dialog.getByRole("button", { name: "Check for updates" }).click();
  await expect(dialog.getByTestId("update-status")).toHaveText("Audial Assist is up to date.");
  expect(requests.some((u) => u.endsWith(WIN ? "/latest.yml" : "/latest-mac.yml"))).toBe(true);
  // What a check sends (for the privacy policy): no cookies, no per-install id (electron-updater's staging id is
  // replaced by a placeholder), the updater's own user agent.
  for (const h of headers) {
    expect(h.cookie).toBeUndefined();
    expect(h["x-user-staging-id"]).toBe("00000000-0000-0000-0000-000000000000");
    expect(h["user-agent"]).toBe("electron-builder");
  }
  if (process.env.AUDIAL_SHOW_UPDATE_HEADERS) console.log(JSON.stringify({ requests, headers }, null, 2));
});

test("a newer version is found and downloaded in the background, and the app asks before restarting", async () => {
  feedVersion = "99.0.0";
  await start();
  const dialog = await settings();
  await dialog.getByRole("button", { name: "Check for updates" }).click();
  if (WIN) {
    await expect(dialog.getByTestId("update-status")).toHaveText("Audial Assist 99.0.0 is ready to install.", { timeout: 30_000 });
    const card = w.getByRole("status", { name: "Update" });
    await expect(card).toContainText("Audial Assist 99.0.0 is ready. Restart to update");
    await expect(card.getByRole("button", { name: "Restart now" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Restart to update" })).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click(); // the dialog can lie over the card
    await card.getByRole("button", { name: "Later" }).click();
    await expect(card).toHaveCount(0);
    expect(requests).toContain(`/${file()}`);
  } else {
    await expect(dialog.getByTestId("update-status")).toContainText("Couldn't update", { timeout: 30_000 });
    expect(requests.filter((u) => u.endsWith(".zip")).length).toBeGreaterThan(0); // it went for the 99.0.0 zip
  }
  // Nothing restarted by itself.
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
});
