// Report a problem: where the report is saved (Downloads, else the Desktop, else the temp folder), what it is called,
// and the email draft that asks the producer to attach it.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { mailtoUrl, reportFileName, reportFolders, saveReport } from "../../src/main/report/save";
import { tmpdir, WIN } from "./helpers";

const NOW = new Date(2026, 10, 30, 14, 5, 9); // local time, as the file is named
/** Folders in the order the app tries them. */
const at = (...dirs: string[]) => dirs.map((dir, i) => ({ dir, where: (["downloads", "desktop", "temp"] as const)[i] }));

describe("the file's name", () => {
  test("the app, then the local date and time to the second", () => {
    expect(reportFileName(NOW)).toBe("Audial Assist report 2026-11-30 140509.txt");
    expect(reportFileName(new Date(2026, 0, 2, 3, 4, 5))).toBe("Audial Assist report 2026-01-02 030405.txt");
  });
});

describe("saving", () => {
  test("goes to Downloads, with exactly the report's text", () => {
    const [downloads, desktop] = [tmpdir(), tmpdir()];
    const saved = saveReport("the report\n", at(downloads, desktop, tmpdir()), NOW);
    expect(saved).toEqual({ file: path.join(downloads, "Audial Assist report 2026-11-30 140509.txt"),
      name: "Audial Assist report 2026-11-30 140509.txt", where: "downloads" });
    expect(fs.readFileSync(saved!.file, "utf8")).toBe("the report\n");
    if (!WIN) expect(fs.statSync(saved!.file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(desktop)).toEqual([]);
  });

  test("Downloads missing or not a folder: the Desktop; neither: the temp folder; nothing writable: null", () => {
    const base = tmpdir();
    const missing = path.join(base, "no-such-folder");
    const notAFolder = path.join(base, "a-file");
    fs.writeFileSync(notAFolder, "x");
    const desktop = tmpdir();
    const temp = tmpdir();
    expect(saveReport("r", at(missing, desktop, temp), NOW)).toMatchObject({ where: "desktop", file: path.join(desktop, reportFileName(NOW)) });
    expect(saveReport("r", at(notAFolder, missing, temp), NOW)).toMatchObject({ where: "temp", file: path.join(temp, reportFileName(NOW)) });
    expect(saveReport("r", at(missing, notAFolder, path.join(notAFolder, "x")), NOW)).toBeNull();
    expect(fs.existsSync(missing)).toBe(false); // never made
  });

  test.skipIf(WIN || process.getuid?.() === 0)("Downloads not writable (permissions): the Desktop", () => {
    const locked = tmpdir();
    fs.chmodSync(locked, 0o500);
    const desktop = tmpdir();
    try {
      expect(saveReport("r", at(locked, desktop), NOW)).toMatchObject({ where: "desktop" });
    } finally { fs.chmodSync(locked, 0o700); }
  });

  test("a second report in the same second gets its own name; the first is never replaced", () => {
    const dir = tmpdir();
    saveReport("first", at(dir), NOW);
    const second = saveReport("second", at(dir), NOW);
    expect(second?.name).toBe("Audial Assist report 2026-11-30 140509 (2).txt");
    expect(fs.readFileSync(path.join(dir, reportFileName(NOW)), "utf8")).toBe("first");
    expect(fs.readFileSync(second!.file, "utf8")).toBe("second");
  });
});

describe("the folders, in order", () => {
  const sys = { downloads: "/Users/maya/Downloads", desktop: "/Users/maya/Desktop", tmp: "/tmp" };

  test("Downloads, the Desktop, then the temp folder", () => {
    expect(reportFolders({ env: {}, ...sys })).toEqual(at("/Users/maya/Downloads", "/Users/maya/Desktop", "/tmp"));
    expect(reportFolders({ env: {}, ...sys, downloads: null })).toEqual([{ dir: "/Users/maya/Desktop", where: "desktop" }, { dir: "/tmp", where: "temp" }]);
  });

  test("AUDIAL_REPORT_DIR takes Downloads' place; a test home has its own Downloads and Desktop", () => {
    expect(reportFolders({ env: { AUDIAL_REPORT_DIR: "/x/reports" }, ...sys })).toEqual(at("/x/reports", "/Users/maya/Desktop", "/tmp"));
    expect(reportFolders({ env: { AUDIAL_TEST_HOME: "/t/home" }, ...sys }))
      .toEqual(at(path.join("/t/home", "Downloads"), path.join("/t/home", "Desktop"), "/tmp"));
  });
});

describe("the email draft", () => {
  const parse = (url: string) => {
    const [to, query] = url.split("?");
    const q = new URLSearchParams(query);
    return { to, subject: q.get("subject"), body: q.get("body"), raw: query };
  };

  test("to Audial, with the version in the subject and the file named in the body", () => {
    const m = parse(mailtoUrl({ version: "0.1.0", fileName: "Audial Assist report 2026-11-30 140509.txt", platform: "darwin" }));
    expect(m.to).toBe("mailto:contact@audialmusic.ai");
    expect(m.subject).toBe("Audial Assist 0.1.0: problem report");
    expect(m.body).toContain("attach the report Audial Assist saved: Audial Assist report 2026-11-30 140509.txt (Finder is showing it)");
    expect(m.body).toContain("What were you doing when it went wrong?");
    expect(m.raw).not.toContain("+"); // spaces as %20: a mail app shows a + as it is
    expect(m.raw).toContain("%0D%0A");
  });

  test("on Windows it names File Explorer", () => {
    expect(parse(mailtoUrl({ version: "0.1.0", fileName: "r.txt", platform: "win32" })).body).toContain("(File Explorer is showing it)");
  });
});
