import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { AppLog } from "../../src/main/applog";
import { tmpdir } from "./helpers";

test("each line has the time, how long since the app started, the step and what it found", () => {
  const file = path.join(tmpdir(), "logs", "main.log");
  let ms = 1234;
  const log = new AppLog(file, { uptimeMs: () => ms, now: () => new Date("2026-11-26T18:19:35.000Z") });
  log.step("app start", "0.1.0");
  ms = 47_000;
  log.step("Live tools", "cached");
  expect(fs.readFileSync(file, "utf8")).toBe(
    "2026-11-26T18:19:35.000Z +1.2s app start: 0.1.0\n" +
    "2026-11-26T18:19:35.000Z +47.0s Live tools: cached\n");
});

test("a run starts with a blank line, so runs are easy to tell apart", () => {
  const file = path.join(tmpdir(), "main.log");
  fs.writeFileSync(file, "earlier run\n");
  new AppLog(file, { uptimeMs: () => 0 }).step("app start");
  expect(fs.readFileSync(file, "utf8")).toMatch(/^earlier run\n\n\S+ \+0\.0s app start\n$/);
});

test("past the size cap the log moves to main.1.log and starts again", () => {
  const dir = tmpdir();
  const file = path.join(dir, "main.log");
  fs.writeFileSync(file, "x".repeat(2000));
  const log = new AppLog(file, { uptimeMs: () => 0, maxBytes: 1000 });
  log.step("app start");
  expect(fs.readFileSync(path.join(dir, "main.1.log"), "utf8")).toBe("x".repeat(2000));
  expect(fs.readFileSync(file, "utf8")).toMatch(/app start\n$/);
});

test("a log that can't be written never breaks the app", () => {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, "blocked"), "a file where the folder should be");
  const log = new AppLog(path.join(dir, "blocked", "main.log"));
  expect(() => log.step("app start")).not.toThrow();
});

test("timed() logs how long a step took, and what it ended with", async () => {
  const file = path.join(tmpdir(), "main.log");
  let ms = 0;
  const log = new AppLog(file, { uptimeMs: () => ms });
  const r = await log.timed("surface check", async () => { ms = 2500; return "current"; }, (v) => String(v));
  expect(r).toBe("current");
  expect(fs.readFileSync(file, "utf8")).toMatch(/\+2\.5s surface check: current \(2\.5s\)\n$/);
  await expect(log.timed("bad", async () => { throw new Error("nope"); })).rejects.toThrow("nope");
  expect(fs.readFileSync(file, "utf8")).toMatch(/bad: failed: nope \(0\.0s\)\n$/);
});

test("a second log of the same run (the updater's) joins the run: no blank line, no move", () => {
  const file = path.join(tmpdir(), "main.log");
  fs.writeFileSync(file, "this run\n");
  new AppLog(file, { uptimeMs: () => 0, joins: true, maxBytes: 1 }).step("update", "0.2.0 downloaded");
  expect(fs.readFileSync(file, "utf8")).toMatch(/^this run\n\S+ \+0\.0s update: 0\.2\.0 downloaded\n$/);
});
