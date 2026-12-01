// Report a problem: the plain-text report the producer sends themselves. Its fields, the end of main.log, the last
// error, and the scrubbing that keeps everything personal out of it (paths, names, the account, keys).
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { LastError } from "../../src/main/report/lasterror";
import { buildReport, readLogTail, scrubText, type ReportFacts, type ReportScrub } from "../../src/main/report/report";
import { tmpdir } from "./helpers";

const APP = "/Applications/Audial Assist.app";
const mac: ReportScrub = {
  appRoots: [APP, `${APP}/Contents/Resources/app.asar`], homes: ["/Users/maya"], users: ["maya"],
  secrets: ["aud_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0", "Xk2mP9qLr4TzW8vN1bYc5dHf3gJs", "maya.lee@example.com"],
  names: ["Sunrise", "Vocals take 3", "Verse"],
};
const WIN_APP = "C:\\Users\\Maya\\AppData\\Local\\Programs\\Audial Assist";
const win: ReportScrub = { appRoots: [WIN_APP, `${WIN_APP}\\resources\\app.asar`], homes: ["C:\\Users\\Maya"], users: ["Maya"], secrets: [], names: [] };

/** What must never be in a report: the producer's folders and files, names, the account and its keys. */
const PERSONAL = ["maya", "My Song", "Song Project", ".als", "Music/", "Music\\", "Sunrise", "Vocals take 3", "Verse", "example.com",
  "aud_live_", "Xk2mP9qLr4TzW8vN1bYc5dHf3gJs", "Documents", "OneDrive", "Client Mixes"];
const clean = (s: string) => { for (const w of PERSONAL) expect(s.toLowerCase(), w).not.toContain(w.toLowerCase()); };

describe("scrubText: paths", () => {
  test("a set's path under the home goes entirely, spaces and all", () => {
    const out = scrubText("2026-11-30T10:00:00.000Z +1.0s control surface: failed: open /Users/maya/Music/My Song Project/My Song.als", mac);
    expect(out).toBe("2026-11-30T10:00:00.000Z +1.0s control surface: failed: open <path>");
    clean(out);
  });

  test("a quoted path ends at its closing quote, even with a quote inside the name", () => {
    expect(scrubText("ENOENT: no such file or directory, open '/Users/maya/Music/Maya's Song.als' (code 2)", mac))
      .toBe("ENOENT: no such file or directory, open '<path>' (code 2)");
    expect(scrubText(`copyfile "/Volumes/Backup/Client Mixes/a.wav" -> "/tmp/x"`, mac)).toBe(`copyfile "<path>"`);
    clean(scrubText("{\"path\":\"/Users/maya/Music/My Song.als\",\"ok\":false}", mac));
  });

  test("a path in parentheses ends at the line's last parenthesis", () => {
    expect(scrubText("    at f (/Users/maya/dev/x.js:1:2)", mac)).toBe("    at f (<path>)");
    clean(scrubText("tools: audial-live failed (/Users/maya/Music/My Song (2) Final.als)", mac));
  });

  test("the app's own install location is kept, with the home as ~ and the account as <user>", () => {
    expect(scrubText(`    at LiveConnection.call (${APP}/Contents/Resources/app.asar/dist/main.js:1234:56)`, mac))
      .toBe(`    at LiveConnection.call (${APP}/Contents/Resources/app.asar/dist/main.js:1234:56)`);
    const inHome: ReportScrub = { ...mac, appRoots: ["/Users/maya/Applications/Audial Assist.app"] };
    expect(scrubText("    at f (/Users/maya/Applications/Audial Assist.app/Contents/x.js:1:2)", inHome))
      .toBe("    at f (~/Applications/Audial Assist.app/Contents/x.js:1:2)");
  });

  test("text after the app's own path on the same line is still scrubbed", () => {
    const out = scrubText(`    at f (${APP}/Contents/x.js:1:2) then (/Users/maya/Music/My Song (2).als)`, mac);
    expect(out.startsWith(`    at f (${APP}/Contents/x.js:1:2)`)).toBe(true);
    clean(out);
    expect(scrubText(`open '${APP}/../../Users/maya/Music/My Song.als'`, mac)).toBe("open '<path>'");
  });

  test("a path anywhere else on the computer goes too, and so does a file URL and a ~ path", () => {
    expect(scrubText("spawn /usr/local/bin/uvx ENOENT", mac)).toBe("spawn <path>");
    expect(scrubText("HOME=/Users/maya", mac)).toBe("HOME=<path>");
    expect(scrubText("loaded file:///Users/maya/Music/My%20Song.als", mac)).toBe("loaded <path>");
    expect(scrubText("see ~/Music/My Song Project", mac)).toBe("see <path>");
  });

  test("Windows paths: drive letters, either slash, escaped in JSON, UNC shares", () => {
    const lines = [
      "open 'C:\\Users\\Maya\\Music\\My Song Project\\My Song.als'",
      "spawn C:/Users/Maya/Documents/Ableton/My Song.als ENOENT",
      "{\"file\":\"C:\\\\Users\\\\Maya\\\\OneDrive\\\\My Song.als\"}",
      "copy \\\\nas\\Client Mixes\\My Song.wav failed",
      "at f (\\\\?\\D:\\Music\\My Song.als:1:1)",
    ];
    for (const l of lines) { const out = scrubText(l, win); expect(out, l).toContain("<path>"); clean(out); }
    expect(scrubText("open 'C:\\Users\\Maya\\Music\\My Song.als'", win)).toBe("open '<path>'");
  });

  test("Windows: the app's own install folder is kept, the home shown as ~", () => {
    expect(scrubText(`    at f (${WIN_APP}\\resources\\app.asar\\dist\\main.js:1:2)`, win))
      .toBe("    at f (~\\AppData\\Local\\Programs\\Audial Assist\\resources\\app.asar\\dist\\main.js:1:2)");
    expect(scrubText("    at f (c:\\users\\maya\\appdata\\local\\programs\\audial assist\\x.js:1:2)", win)).not.toMatch(/maya/i);
  });

  test("web addresses are not paths", () => {
    expect(scrubText("update: checking https://github.com/AudialAI/audial-assist-releases/releases/latest", mac))
      .toBe("update: checking https://github.com/AudialAI/audial-assist-releases/releases/latest");
    expect(scrubText("at g (node:internal/process/task_queues:105:5)", mac)).toBe("at g (node:internal/process/task_queues:105:5)");
    expect(scrubText("2 of 3 servers, n/a, and/or app/dist/main.js:1:2", mac)).toBe("2 of 3 servers, n/a, and/or app/dist/main.js:1:2");
  });
});

describe("scrubText: the account, names and keys", () => {
  test("the account's short name, wherever it is in a string", () => {
    expect(scrubText("Couldn't start claude: permission denied for maya (Maya)", mac)).toBe("Couldn't start claude: permission denied for <user> (<user>)");
    expect(scrubText("mayan calendar", mac)).toBe("mayan calendar"); // a word that only contains it stays
  });

  test("set, track and clip names Live shows now", () => {
    const out = scrubText("notice: Couldn't find \"Vocals take 3\" in Sunrise (verse)", mac);
    expect(out).toBe("notice: Couldn't find \"<name>\" in <name> (<name>)");
  });

  test("the Audial key, uid and email, and anything else that looks like a key or token", () => {
    const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0In0", "c2lnbmF0dXJlLXNpZ25hdHVyZQ"].join("."); // made here: a secret scanner would stop at it
    const lines = [
      "auth: key aud_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0 for Xk2mP9qLr4TzW8vN1bYc5dHf3gJs",
      "signed in as maya.lee@example.com",
      `Authorization: Bearer ${JWT}`, `token in a message: ${JWT}`,
      "OPENCODE_SERVER_PASSWORD=hunter2hunter2 api_key: \"q1w2e3r4t5\" token=abc123",
      "keys sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx ghp_AbCdEfGhIjKlMnOpQrSt1234 phc_zrigfoKLz4CsPQFB63CPiKxEAk98",
      "hash 3f786850e387550fdab836ed7e6dc881de23001b and id Zq8Rt2Lm9Xc4Vb7Nk1Pw3Hy6",
      "https://someone:s3cret@proxy.example.org/x?code=ABCD-EFGH&utm_source=app",
    ];
    const out = lines.map((l) => scrubText(l, mac)).join("\n");
    for (const s of ["aud_live", "Xk2mP9", "maya.lee", "eyJhbGci", "hunter2", "q1w2e3r4t5", "abc123", "sk-ant-api03", "ghp_AbCd",
      "phc_zrig", "3f786850e387", "Zq8Rt2Lm9", "s3cret", "someone", "ABCD-EFGH"]) expect(out, s).not.toContain(s);
    expect(out).toContain("Authorization: ");
    expect(out).toContain("https://");
    clean(out);
  });

  test("plain words, versions, times and the app's own lines are left as they were", () => {
    const line = "2026-11-30T10:00:00.000Z +12.5s tools: audial-live connected, audial failed (MCP error -32000: Connection closed)";
    expect(scrubText(line, mac)).toBe(line);
    expect(scrubText("app start: version 0.1.0, Live tools 0.1.7", mac)).toBe("app start: version 0.1.0, Live tools 0.1.7");
    expect(scrubText("processTicksAndRejections audial-assist-releases", mac)).toBe("processTicksAndRejections audial-assist-releases");
  });

  test("control characters and terminal colours are dropped", () => {
    expect(scrubText("\u001b[31mred\u001b[0m\u0007 done", mac)).toBe("red done");
  });
});

describe("readLogTail", () => {
  test("the last 300 lines of main.log", () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, "main.log"), Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n") + "\n");
    fs.writeFileSync(path.join(dir, "main.1.log"), "older\n");
    const lines = readLogTail(dir);
    expect(lines).toHaveLength(300);
    expect(lines[0]).toBe("line 700");
    expect(lines.at(-1)).toBe("line 999");
  });

  test("a short main.log is topped up from main.1.log, marked", () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, "main.1.log"), Array.from({ length: 500 }, (_, i) => `old ${i}`).join("\n") + "\n");
    fs.writeFileSync(path.join(dir, "main.log"), "new 0\r\nnew 1\r\n");
    const lines = readLogTail(dir);
    expect(lines).toHaveLength(300);
    expect(lines.at(-4)).toBe("old 499");
    expect(lines.slice(-3)).toEqual(["----- main.log -----", "new 0", "new 1"]);
    expect(lines[0]).toBe("----- main.1.log -----");
  });

  test("no log at all gives nothing", () => {
    expect(readLogTail(path.join(tmpdir(), "missing"))).toEqual([]);
  });
});

const facts = (over: Partial<ReportFacts> = {}): ReportFacts => ({
  savedAt: new Date("2026-11-30T14:05:09.000Z"), appVersion: "0.1.0", installedAt: APP,
  system: { os: "macOS", version: "26.5.0", arch: "arm64" }, versions: { electron: "45.4.1", chrome: "142.0.7444.59", node: "22.20.0" },
  agent: "claude", cliVersion: "2.1.332", live: { connected: true, version: "12.4.16", surface: "0.1.7", bundled: "0.1.8" },
  usage: { available: true, choice: "none", installId: null }, lastError: null, log: [], ...over,
});

describe("buildReport", () => {
  test("names the app, the system, the AI, Live, the usage-data choice, the last error and the log", () => {
    const report = buildReport(facts({
      lastError: { category: "renderer_error", at: "2026-11-30T13:59:01.000Z", type: "TypeError", code: "ENOENT",
        stack: ["    at f (app/dist/renderer/index.js:1:2)"] },
      log: ["2026-11-30T13:00:00.000Z +0.1s app start: version 0.1.0, Live tools 0.1.8"],
    }), mac);
    for (const want of [
      "Audial Assist problem report", "Saved: 2026-11-30T14:05:09.000Z", "Nothing in this file has been sent", "contact@audialmusic.ai",
      "== App ==", "Version: 0.1.0", `Installed at: ${APP}`, "System: macOS 26.5.0 (arm64)", "Electron: 45.4.1",
      "Chrome: 142.0.7444.59", "Node: 22.20.0",
      "== Assistant ==", "Chosen: Claude Code", "Version: 2.1.332",
      "== Live ==", "Connected: yes", "Live: 12.4.16", "Audial control surface: 0.1.7", "Bundled audial-live: 0.1.8",
      "== Usage data ==", "Choice: not shared",
      "== Last error ==", "What: renderer_error", "When: 2026-11-30T13:59:01.000Z", "Type: TypeError", "Code: ENOENT",
      "Stack:\n    at f (app/dist/renderer/index.js:1:2)",
      "== main.log (the last lines) ==", "2026-11-30T13:00:00.000Z +0.1s app start: version 0.1.0, Live tools 0.1.8",
    ]) expect(report, want).toContain(want);
    expect(report.endsWith("\n")).toBe(true);
  });

  test("what isn't known says so", () => {
    const report = buildReport(facts({ agent: null, cliVersion: null, installedAt: null,
      live: { connected: false, version: "12.4.16", surface: null, bundled: null },
      usage: { available: true, choice: null, installId: null } }), mac);
    for (const want of ["Chosen: not chosen yet", "Connected: no", "Live: 12.4.16 (when it was last connected)",
      "Audial control surface: unknown", "Bundled audial-live: unknown", "Choice: not chosen yet", "None this run.", "(main.log is empty)"]) {
      expect(report, want).toContain(want);
    }
    expect(buildReport(facts({ agent: "codex", cliVersion: null }), mac)).toContain("Chosen: Codex\nVersion: unknown");
  });

  test("the usage-data choice: shared, not shared, not chosen, or off in this copy", () => {
    const choice = (usage: ReportFacts["usage"]) => buildReport(facts({ usage }), mac).match(/Choice: (.*)/)?.[1];
    expect(choice({ available: true, choice: "share", installId: "x" })).toBe("shared");
    expect(choice({ available: true, choice: "none", installId: null })).toBe("not shared");
    expect(choice({ available: true, choice: null, installId: null })).toBe("not chosen yet");
    expect(choice({ available: false, off: "Sharing usage data is off in test runs.", choice: null, installId: null }))
      .toBe("off in this copy of the app (Sharing usage data is off in test runs.)");
  });

  test("the log and every free-text value are scrubbed; the install id never shows", () => {
    const report = buildReport(facts({
      installedAt: "/Users/maya/Applications/Audial Assist.app", cliVersion: "maya's build",
      usage: { available: true, choice: "share", installId: "8b0d6c1e-1111-4222-8333-944445555666" },
      lastError: { category: "main_crash", at: "2026-11-30T13:59:01.000Z", type: "Error", code: null, stack: ["    at Sunrise (<path>)"] },
      log: [
        "2026-11-30T13:00:00.000Z +2.0s notice: Couldn't start claude: EACCES: permission denied, open '/Users/maya/Music/My Song Project/My Song.als'",
        "2026-11-30T13:00:01.000Z +2.1s couldn't start: Error: Vocals take 3 is missing at /Users/maya/Music/Sunrise.als",
        "2026-11-30T13:00:02.000Z +2.2s update: signed in as maya.lee@example.com with aud_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0",
      ],
    }), { ...mac, appRoots: ["/Users/maya/Applications/Audial Assist.app"] });
    expect(report).toContain("Installed at: ~/Applications/Audial Assist.app");
    expect(report).not.toContain("8b0d6c1e");
    clean(report);
  });

  test("the log section is at most 64 KB, keeping the newest lines, each line cut short", () => {
    const log = Array.from({ length: 300 }, (_, i) => `2026-11-30T13:00:00.000Z +1.0s line ${String(i).padStart(3, "0")} ${"x".repeat(5000)}`);
    const report = buildReport(facts({ log }), mac);
    const section = report.split("== main.log (the last lines) ==\n")[1];
    expect(Buffer.byteLength(section)).toBeLessThanOrEqual(64 * 1024);
    expect(section).toContain("line 299");
    expect(section).not.toContain("line 000");
    expect(Math.max(...section.split("\n").map((l) => l.length))).toBeLessThanOrEqual(2001);
  });
});

describe("LastError", () => {
  const ctx = { appRoots: [`${APP}/Contents/Resources/app.asar`], home: "/Users/maya", user: "maya" };

  test("keeps the last error's category, time, type, code and scrubbed stack; never its message", () => {
    let now = Date.parse("2026-11-30T13:59:01.000Z");
    const last = new LastError(ctx, () => now);
    expect(last.get()).toBeNull();
    last.note("assistant_exited");
    expect(last.get()).toEqual({ category: "assistant_exited", at: "2026-11-30T13:59:01.000Z", type: null, code: null, stack: [] });
    const e = Object.assign(new Error("ENOENT: open '/Users/maya/Music/My Song.als'"), { code: "ENOENT" });
    e.stack = `Error: ${e.message}\n    at LiveConnection.call (${APP}/Contents/Resources/app.asar/dist/main.js:1234:56)\n    at /Users/maya/x.js:1:1`;
    now += 1000;
    last.note("main_crash", e);
    expect(last.get()).toEqual({ category: "main_crash", at: "2026-11-30T13:59:02.000Z", type: "Error", code: "ENOENT",
      stack: ["    at LiveConnection.call (app/dist/main.js:1234:56)", "    at <path>"] });
    clean(JSON.stringify(last.get()));
  });

  test("a window error (a name and a stack) and something thrown that isn't an error", () => {
    const last = new LastError(ctx);
    last.note("renderer_error", { name: "TypeError", stack: "TypeError: Sunrise is not a function\n    at f (file:///Users/maya/x.js:1:2)" });
    expect(last.get()).toMatchObject({ category: "renderer_error", type: "TypeError", code: null, stack: ["    at f (<path>)"] });
    last.note("main_rejection", "Vocals take 3");
    expect(last.get()).toMatchObject({ category: "main_rejection", type: null, code: null, stack: [] });
    last.note("Sunrise broke", new Error("x"));
    expect(last.get()?.category).toBe("error");
  });
});
