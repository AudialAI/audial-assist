// The product's name, id and links, and that the old name ("Audial for Live") is gone from everything a user sees.
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import type { ActionRecord } from "../../src/main/undo/store";
import { redoNote, undoNote } from "../../src/main/undo/undoer";
import { aboutPanel, APP_NAME, BUNDLE_ID, CLIENT_ID, LEGACY, siteLink, TAGLINE } from "../../src/shared/brand";

const ROOT = path.resolve(__dirname, "..", "..");
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");

test("the app is Audial Assist, with a new app id and a tagline", () => {
  expect(APP_NAME).toBe("Audial Assist");
  expect(TAGLINE).toBe("The AI assistant for your DAW (Ableton Live today)");
  expect(BUNDLE_ID).toBe("ai.audialmusic.audialassist");
  expect(CLIENT_ID).toBe("audial-assist");
  // Kept only to carry an earlier install's data across.
  expect(LEGACY).toEqual({ name: "Audial for Live", bundleId: "ai.audialmusic.audialforlive", marker: "audial-for-live" });
});

test("the About window gives the name, the version and the tagline", () => {
  expect(aboutPanel("0.2.0")).toEqual({ applicationName: "Audial Assist", applicationVersion: "0.2.0", version: "",
    credits: "The AI assistant for your DAW (Ableton Live today)", copyright: "Copyright © 2026 Audial" });
});

test("what the app tells the assistant names it Audial Assist", () => {
  const rec = { title: "Set tempo" } as ActionRecord;
  for (const note of [undoNote(rec), redoNote(rec)]) expect(note.startsWith("[Audial Assist] ")).toBe(true);
});

test("links to the site carry the app's UTM tags", () => {
  expect(siteLink("/", "header-logo")).toBe("https://audialmusic.ai/?utm_source=audial-assist&utm_medium=app&utm_campaign=header-logo");
  expect(siteLink("/pricing", "plan-notice")).toBe("https://audialmusic.ai/pricing?utm_source=audial-assist&utm_medium=app&utm_campaign=plan-notice");
});

test("the build names the app Audial Assist, with download names that need no quoting", () => {
  const yml = read("electron-builder.yml");
  expect(yml).toMatch(/^appId: ai\.audialmusic\.audialassist$/m);
  expect(yml).toMatch(/^productName: Audial Assist$/m);
  expect(yml).toMatch(/^ {2}title: Audial Assist$/m);
  expect(yml).toMatch(/^ {2}artifactName: Audial-Assist-\$\{version\}-\$\{arch\}\.\$\{ext\}$/m);
  expect(yml).toContain("NSAppleEventsUsageDescription: Audial Assist opens links in your browser.");
  const pkg = JSON.parse(read("package.json"));
  expect(pkg.name).toBe("audial-assist");
  expect(pkg.productName).toBe("Audial Assist");
  expect(JSON.parse(read("package-lock.json")).name).toBe("audial-assist");
  expect(read("src/renderer/index.html")).toContain("<title>Audial Assist</title>");
  expect(read("README.md").split("\n")[0]).toMatch(/^# Audial Assist\b/);
});

const OLD = /Audial for Live|audial-for-live|audialforlive|audial_for_live|AudialForLive/;

function files(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "bin" || e.name === "python" ? [] : files(rel);
    return /\.(ts|tsx|html|css|md|js|mjs|json)$|audial-(hook|gate)$/.test(e.name) ? [rel] : [];
  });
}

test("the old name is gone from the app's code, resources and build config (brand.ts keeps it for the move)", () => {
  const offenders = [...files("src"), ...files("resources"), ...files("scripts"), "electron-builder.yml", "package.json"]
    .filter((f) => f !== path.join("src", "shared", "brand.ts"))
    .filter((f) => OLD.test(read(f)));
  expect(offenders).toEqual([]);
});
