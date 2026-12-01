// Error reports: the error's type and the frames of the app's own code, with every message, path, name and other text
// the producer could have written taken out.
import { describe, expect, test } from "vitest";
import { errorStack, scrubStack, type ScrubContext } from "../../src/main/telemetry/scrub";

const APP = "/Applications/Audial Assist.app/Contents/Resources/app.asar";
const ctx: ScrubContext = { appRoots: [APP, "/Users/maya/dev/audial-for-live"], home: "/Users/maya", user: "maya" };

const SECRET = ["Vocals take 3", "My Song", "maya", "Music", "Ableton", "hello wor", "m@x.io", "Remote Scripts", "Bass"];
const clean = (s: string) => { for (const w of SECRET) expect(s, w).not.toContain(w); };

describe("scrubStack", () => {
  test("drops the message (it can hold a set, track or clip name, a path or what the producer typed)", () => {
    const stack = [
      `Error: Couldn't find track "Vocals take 3" in /Users/maya/Music/My Song Project/My Song.als`,
      `    at LiveConnection.call (${APP}/dist/main.js:1234:56)`,
      "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
    ].join("\n");
    const out = scrubStack(stack, ctx);
    expect(out).toBe([
      "Error",
      "    at LiveConnection.call (app/dist/main.js:1234:56)",
      "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
    ].join("\n"));
    clean(out);
  });

  test("keeps a message-free error code and the error's type", () => {
    expect(scrubStack("TypeError (ENOENT): open '/Users/maya/Music/My Song.als'\n    at f (" + APP + "/dist/main.js:1:2)", ctx))
      .toBe("TypeError (ENOENT)\n    at f (app/dist/main.js:1:2)");
    expect(scrubStack(`SyntaxError: Unexpected token 'h', "hello wor"... is not valid JSON\n    at JSON.parse (<anonymous>)`, ctx))
      .toBe("SyntaxError\n    at JSON.parse (<anonymous>)");
    expect(scrubStack("My Song: broke\n    at f (" + APP + "/dist/main.js:1:2)", ctx)).toBe("Error\n    at f (app/dist/main.js:1:2)");
  });

  test("paths: the app's own files are kept relative to the app, every other path is replaced", () => {
    const out = scrubStack([
      "Error: x",
      `    at a (${APP}/dist/main.js:10:2)`,
      "    at b (/Users/maya/dev/audial-for-live/dist/main.js:20:4)",
      `    at c (file://${encodeURI(APP)}/dist/renderer/main.js:30:6)`,
      `    at d (${APP}/node_modules/marked/lib/marked.cjs:40:8)`,
      "    at e (/Users/maya/Music/Ableton/User Library/Remote Scripts/x.js:1:1)",
      "    at /Users/maya/Music/My Song.js:2:2",
      "    at f (/tmp/elsewhere.js:3:3)",
      "    at g (node:electron/js2c/browser_init:2:1234)",
      "    at async Promise.all (index 0)",
      "    at new Thing (" + APP + "/dist/main.js:5:5)",
      "    at Foo.bar [as baz] (" + APP + "/dist/main.js:6:6)",
    ].join("\n"), ctx);
    expect(out.split("\n")).toEqual([
      "Error",
      "    at a (app/dist/main.js:10:2)",
      "    at b (app/dist/main.js:20:4)",
      "    at c (app/dist/renderer/main.js:30:6)",
      "    at d (app/node_modules/marked/lib/marked.cjs:40:8)",
      "    at e (<path>)",
      "    at <path>",
      "    at f (<path>)",
      "    at g (node:electron/js2c/browser_init:2:1234)",
      "    at async Promise.all (index 0)",
      "    at new Thing (app/dist/main.js:5:5)",
      "    at Foo.bar [as baz] (app/dist/main.js:6:6)",
    ]);
    clean(out);
  });

  test("Windows paths too", () => {
    const win: ScrubContext = { appRoots: ["C:\\Users\\Maya\\AppData\\Local\\Programs\\Audial Assist\\resources\\app.asar"], home: "C:\\Users\\Maya", user: "Maya" };
    const out = scrubStack([
      "Error: x",
      "    at a (C:\\Users\\Maya\\AppData\\Local\\Programs\\Audial Assist\\resources\\app.asar\\dist\\main.js:1:2)",
      "    at b (C:\\Users\\Maya\\Music\\My Song.js:3:4)",
      "    at c (\\\\server\\share\\Bass.js:5:6)",
    ].join("\n"), win);
    expect(out.split("\n")).toEqual(["Error", "    at a (app/dist/main.js:1:2)", "    at b (<path>)", "    at c (<path>)"]);
  });

  test("text in a message that looks like a frame is still scrubbed", () => {
    const out = scrubStack([
      "Error: the track",
      "    at Vocals take 3 (/Users/maya/Music/x.js:1:1)",
      "    at m@x.io (node:internal/x:1:1)",
      "    at weird (eval at <anonymous> (file:///Users/maya/x.js:1:1), <anonymous>:1:1)",
      "and more text the producer wrote",
    ].join("\n"), ctx);
    expect(out.split("\n")).toEqual(["Error", "    at <fn> (<path>)", "    at <fn> (node:internal/x:1:1)", "    at weird (<path>)"]);
    clean(out);
  });

  test("the user's name and home never survive, even in a function's name", () => {
    const out = scrubStack("Error: x\n    at maya (" + APP + "/dist/main.js:1:1)\n    at /Users/maya:1:1", ctx);
    clean(out);
  });

  test("is short: 30 frames at most, each line cut", () => {
    const frames = Array.from({ length: 60 }, (_, i) => `    at f${i} (${APP}/dist/main.js:${i}:1)`);
    const out = scrubStack(["Error: x", ...frames, `    at ${"a".repeat(500)} (${APP}/dist/main.js:1:1)`].join("\n"), ctx);
    expect(out.split("\n")).toHaveLength(31);
    expect(out.length).toBeLessThan(4000);
  });

  test("scrubbing twice changes nothing", () => {
    const once = scrubStack([
      "TypeError (ECONNRESET): socket hang up at /Users/maya/x",
      `    at a (${APP}/dist/main.js:10:2)`,
      "    at e (/Users/maya/Music/x.js:1:1)",
      "    at async Promise.all (index 0)",
    ].join("\n"), ctx);
    expect(scrubStack(once, ctx)).toBe(once);
  });

  test("garbage gives nothing usable, not the garbage", () => {
    expect(scrubStack("Vocals take 3 is too loud", ctx)).toBe("Error");
    expect(scrubStack("", ctx)).toBe("Error");
  });
});

describe("errorStack", () => {
  test("an Error: its type, its code when it has a plain one, and the scrubbed frames", () => {
    const e = Object.assign(new Error(`ENOENT: no such file or directory, open '/Users/maya/Music/My Song.als'`), { code: "ENOENT" });
    e.stack = `Error: ${e.message}\n    at f (${APP}/dist/main.js:1:2)`;
    expect(errorStack(e, ctx)).toBe("Error (ENOENT)\n    at f (app/dist/main.js:1:2)");
    class LiveCallError extends Error { code = "my song"; }
    const l = new LiveCallError("Track Bass");
    l.name = "LiveCallError";
    l.stack = `LiveCallError: Track Bass\n    at g (${APP}/dist/main.js:3:4)`;
    expect(errorStack(l, ctx)).toBe("LiveCallError\n    at g (app/dist/main.js:3:4)");
  });

  test("anything else thrown gives no stack (the category alone goes)", () => {
    expect(errorStack("Vocals take 3", ctx)).toBeUndefined();
    expect(errorStack(null, ctx)).toBeUndefined();
    expect(errorStack({ message: "My Song" }, ctx)).toBeUndefined();
  });
});
