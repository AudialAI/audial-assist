// Help → Report a problem: a plain-text report saved for the producer to send themselves (here in AUDIAL_REPORT_DIR,
// in place of Downloads), shown in the file manager, and an email draft to Audial naming it. The app sends nothing,
// with "Don't share" chosen too, and the report names nothing of the producer's.
import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { FakePostHog } from "../fakes/fake-posthog";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, logsDir, openDialog, ROOT, tempHome, WIN } from "./helpers";

const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version as string;
const NAME = /^Audial Assist report \d{4}-\d{2}-\d{2} \d{6}\.txt$/;

test("Help → Report a problem saves a scrubbed report, shows it, and opens an email draft to Audial; nothing is sent", async () => {
  const home = tempHome();
  const f = fakeBin(home);
  fs.mkdirSync(appDir(home), { recursive: true });
  fs.writeFileSync(path.join(appDir(home), "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
  fs.writeFileSync(path.join(appDir(home), "telemetry.json"), JSON.stringify({ usage: { choice: "none", at: "2026-11-27T00:00:00.000Z", consentVersion: 1 }, lastVersion: VERSION }));
  // An earlier run's line whose error message carries a set's path.
  const set = path.join(home, "Music", "Sunrise Project", "Sunrise.als");
  fs.mkdirSync(logsDir(home), { recursive: true });
  fs.writeFileSync(path.join(logsDir(home), "main.log"), `2026-11-29T10:00:00.000Z +1.0s notice: Couldn't start claude: EACCES: permission denied, open '${set}'\n`);
  const reports = path.join(home, "Reports");
  fs.mkdirSync(reports);
  const ph = new FakePostHog();
  await ph.start();
  const live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  const app = await launch(home, appEnv(home, f, { AUDIAL_REPORT_DIR: reports, AUDIAL_TELEMETRY_HOST: ph.host, AUDIAL_TELEMETRY_FLUSH_MS: "200" }));
  try {
    const w = await app.firstWindow();
    await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
    live.setState({ name: "Sunrise", selected_track: { index: 1, name: "Vocals take 3", kind: "audio" } });
    await expect(w.getByTestId("strip-set")).toHaveText("Sunrise");
    // An error in the window: the report keeps it (its type and where), never its message.
    await w.evaluate((p) => { setTimeout(() => { throw new TypeError(`Vocals take 3 in ${p}`); }, 0); }, set);
    await app.evaluate(({ shell }) => {
      const g = globalThis as any;
      g.revealed = [];
      shell.showItemInFolder = (p: string) => { g.revealed.push(p); };
    });

    const help = await openDialog(w, "Help");
    await help.getByRole("button", { name: "Report a problem" }).click();
    const status = help.getByRole("status");
    await expect(status).toContainText(/Saved Audial Assist report \d{4}-\d{2}-\d{2} \d{6}\.txt in your Downloads folder\. Attach it to the email\./);
    await expect(status).toContainText("No email opened? Write to contact@audialmusic.ai.");

    const files = fs.readdirSync(reports);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(NAME);
    await expect(status).toContainText(files[0]);
    const file = path.join(reports, files[0]);
    const text = fs.readFileSync(file, "utf8");
    for (const want of ["Audial Assist problem report", "Nothing in this file has been sent anywhere",
      "== App ==", `Version: ${VERSION}`, `System: ${WIN ? "Windows" : "macOS"} `,
      "== Assistant ==", "Chosen: Claude Code\nVersion: 2.1.330",
      "== Live ==", "Connected: yes\nLive: 12.4.16\nAudial control surface: 0.1.0\nBundled audial-live: ",
      "== Usage data ==", "Choice: not shared",
      "== Last error ==", "What: renderer_error\n", "Type: TypeError",
      "== main.log (the last lines) ==", "notice: Couldn't start claude: EACCES: permission denied, open '<path>'", "app start: version",
    ]) expect(text, want).toContain(want);
    for (const personal of ["Sunrise", "Vocals take 3", home, path.basename(home), os.userInfo().username]) expect(text, personal).not.toContain(personal);

    await expect.poll(() => app.evaluate(() => (globalThis as any).revealed)).toEqual([file]);
    const mail = fs.readFileSync(path.join(home, "opened-urls.txt"), "utf8").split("\n").filter((u) => u.startsWith("mailto:"));
    expect(mail).toHaveLength(1);
    const [to, query] = mail[0].split("?");
    expect(to).toBe("mailto:contact@audialmusic.ai");
    const q = new URLSearchParams(query);
    expect(q.get("subject")).toBe(`Audial Assist ${VERSION}: problem report`);
    expect(q.get("body")).toContain(`attach the report Audial Assist saved: ${files[0]}`);
    expect(q.get("body")).toContain("What were you doing when it went wrong?");

    await new Promise((r) => setTimeout(r, 600)); // more than the batch interval
    expect(ph.requests).toEqual([]); // "Don't share": nothing at all went out, the report and the error included
  } finally {
    await app.close();
    await live.stop();
    await ph.stop();
  }
});
