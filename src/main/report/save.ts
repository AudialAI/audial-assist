// Report a problem: the report's file (in Downloads, else on the Desktop, else in the temp folder) and the email draft
// that asks the producer to attach it. The app opens the draft; the producer sends it, or doesn't.
import fs from "node:fs";
import path from "node:path";
import { APP_NAME, CONTACT } from "../../shared/brand";

const pad = (n: number) => String(n).padStart(2, "0");

/** "Audial Assist report 2026-11-30 140509.txt", in local time. */
export function reportFileName(now: Date, copy = 1): string {
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${APP_NAME} report ${day} ${time}${copy > 1 ? ` (${copy})` : ""}.txt`;
}

/** Which folder the report went to. */
export type ReportWhere = "downloads" | "desktop" | "temp";
export interface ReportFolder { dir: string; where: ReportWhere }

/** Where the report may go, in order: Downloads, the Desktop, the temp folder (Electron's folders; null when it has
 * none). AUDIAL_REPORT_DIR takes Downloads' place; under a test home, Downloads and the Desktop are its own, so a test
 * never writes to the real ones. */
export function reportFolders(o: { env: Record<string, string | undefined>; downloads: string | null; desktop: string | null; tmp: string }): ReportFolder[] {
  const home = o.env.AUDIAL_TEST_HOME;
  const all: [string | null, ReportWhere][] = [
    [o.env.AUDIAL_REPORT_DIR || (home ? path.join(home, "Downloads") : o.downloads), "downloads"],
    [home ? path.join(home, "Desktop") : o.desktop, "desktop"],
    [o.tmp, "temp"],
  ];
  return all.flatMap(([dir, where]) => (dir ? [{ dir, where }] : []));
}

/** Writes the report into the first folder that takes it (never making a folder, never replacing a file); null when
 * none does. */
export function saveReport(text: string, folders: ReportFolder[], now: Date): { file: string; name: string; where: ReportWhere } | null {
  for (const { dir, where } of folders) {
    for (let copy = 1; copy <= 20; copy++) {
      const name = reportFileName(now, copy);
      const file = path.join(dir, name);
      try {
        fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
        return { file, name, where };
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") break; // this folder won't do: the next one
      }
    }
  }
  return null;
}

/** The email draft: to Audial, the version in the subject, and a body asking for the file and what went wrong. */
export function mailtoUrl(o: { version: string; fileName: string; platform: NodeJS.Platform }): string {
  const files = o.platform === "darwin" ? "Finder" : "File Explorer";
  const body = [
    `Before you send this, attach the report ${APP_NAME} saved: ${o.fileName} (${files} is showing it).`,
    "",
    "What were you doing when it went wrong?",
    "",
    "",
  ].join("\r\n");
  return `mailto:${CONTACT}?subject=${encodeURIComponent(`${APP_NAME} ${o.version}: problem report`)}&body=${encodeURIComponent(body)}`;
}
