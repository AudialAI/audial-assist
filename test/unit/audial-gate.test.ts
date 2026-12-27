import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { audialGate, audialJobOf, tipDue, TIP_EVERY_MS } from "../../src/main/audial/gate";
import { audialBetter, AUDIAL_TOOL_PAGES } from "../../src/shared/audialTools";
import { isAudialJob, ruleFor } from "../../src/main/agents/permissions";
import { loadManifest } from "../../src/main/mcp/servers";
import type { AudialStatus, ToolManifest } from "../../src/shared/types";

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../resources/tools.json"), "utf8")) as ToolManifest;
const known = { known: true };
const subscribed: AudialStatus = { signedIn: true, subscribed: true, remaining: null };
const freeRuns: AudialStatus = { signedIn: true, subscribed: false, remaining: 4 };
const noRuns: AudialStatus = { signedIn: true, subscribed: false, remaining: 0 };
const signedOut: AudialStatus = { signedIn: false };

test("Audial's jobs are its tools that upload or start a run; reading the account and signing in aren't", () => {
  const jobs = Object.entries(manifest.audial).filter(([t, k]) => isAudialJob(t, k)).map(([t]) => t).sort();
  expect(jobs).toContain("stem_split");
  expect(jobs).toContain("vox2vox");
  expect(jobs).toContain("mashup");
  for (const t of ["account", "usage", "service_status", "pipeline_status", "list_results", "sign_in", "sign_out"]) expect(jobs).not.toContain(t);
  // Every job has the site's name for the note, so it never falls back to a bare "Audial".
  for (const t of jobs) expect(AUDIAL_TOOL_PAGES[t], t).toBeTruthy();
  expect(audialBetter("stem_split")).toBe("Audial's AI Stem Splitter can do this better.");
  expect(audialBetter("nonsense")).toBe("Audial can do this better.");
});

test("affiliate tools are not Audial jobs: the app's gate never holds them, and they keep the normal approval rules", () => {
  expect(isAudialJob("affiliate_join", "write")).toBe(false);
  expect(isAudialJob("affiliate_payout_link", "write")).toBe(false);
  expect(isAudialJob("stem_split", "write")).toBe(true);
  expect(ruleFor("audial", "affiliate_join", "write", "free", "chat")).toBe("ask"); // R26: always asks
  expect(ruleFor("audial", "affiliate_join", "write", "ask", "chat")).toBe("ask");
  expect(ruleFor("audial", "affiliate_leave", "destructive", "free", "chat")).toBe("ask");
  expect(ruleFor("audial", "affiliate_status", "read", "ask", "chat")).toBe("allow");
});

test("affiliate_join, affiliate_payout_link and affiliate_leave always ask: any freedom, never ask included, chat and terminal", () => {
  for (const tool of ["affiliate_join", "affiliate_payout_link", "affiliate_leave"]) {
    for (const kind of ["write", "destructive"] as const) {
      for (const freedom of ["ask", "free", "never"] as const) {
        for (const style of ["chat", "terminal", undefined] as const) {
          expect(ruleFor("audial", tool, kind, freedom, style)).toBe("ask");
        }
      }
    }
  }
  // The read-only affiliate tools and the Live server's tools are unchanged.
  expect(ruleFor("audial", "affiliate_status", "read", "never", "chat")).toBe("allow");
  expect(ruleFor("live", "affiliate_join", "write", "never", "chat")).toBe("allow");
});

test("in the chat view every Audial job goes to the app; everything else keeps the user's choice", () => {
  for (const freedom of ["ask", "free", "never"] as const) {
    expect(ruleFor("audial", "stem_split", "write", freedom, "chat")).toBe("ask");
    expect(ruleFor("audial", "account", "read", freedom, "chat")).toBe("allow");
  }
  expect(ruleFor("audial", "stem_split", "write", "free", "terminal")).toBe("allow"); // the terminal view: as before
  expect(ruleFor("live", "create_tracks", "write", "free", "chat")).toBe("allow");
  expect(ruleFor("live", "create_tracks", "write", "ask", "chat")).toBe("ask");
});

test("the tool a permission request is about: only Audial's jobs, from each assistant's own name for it", () => {
  expect(audialJobOf("mcp__audial__stem_split", manifest)).toBe("stem_split"); // Claude Code
  expect(audialJobOf("audial/stem_split", manifest)).toBe("stem_split"); // Codex
  expect(audialJobOf("audial_stem_split", manifest)).toBe("stem_split"); // OpenCode
  expect(audialJobOf("mcp__audial__account", manifest)).toBeNull();
  expect(audialJobOf("mcp__audial-live__create_tracks", manifest)).toBeNull();
  expect(audialJobOf("audial-live_create_tracks", manifest)).toBeNull();
  expect(audialJobOf("audial-live/create_tracks", manifest)).toBeNull();
  expect(audialJobOf("Bash", manifest)).toBeNull();
  expect(audialJobOf(undefined, manifest)).toBeNull();
});

test("a subscriber's Audial jobs run as before: without a question, or with one when the user asks before changes", () => {
  expect(audialGate("stem_split", "write", subscribed, "free", known)).toEqual({ do: "allow" });
  expect(audialGate("stem_split", "write", subscribed, "never", known)).toEqual({ do: "allow" });
  expect(audialGate("stem_split", "write", subscribed, "ask", known)).toEqual({ do: "pass" });
});

test("with free runs left the user decides; signed out or out of runs, the assistant goes its own way", () => {
  expect(audialGate("stem_split", "write", freeRuns, "free", known))
    .toEqual({ do: "offer", audial: { line: "Audial's AI Stem Splitter can do this better.", remaining: 4 } });
  const out = audialGate("stem_split", "write", noRuns, "free", known);
  expect(out.do).toBe("deny");
  if (out.do === "deny") { expect(out.message).toMatch(/no Audial plan/); expect(out.message).toMatch(/Live's own tools/); expect(out.tip).toBe(true); }
  const off = audialGate("vox2vox", "write", signedOut, "never", known);
  expect(off.do).toBe("deny");
  if (off.do === "deny") { expect(off.message).toMatch(/isn't signed in/); expect(off.tip).toBe(true); }
});

test("a mashup or Add Vocals uses all the free runs: its offer says so; other jobs use one", () => {
  for (const tool of ["mashup", "add_vocals"]) {
    expect(audialGate(tool, "write", freeRuns, "free", known))
      .toEqual({ do: "offer", audial: { line: audialBetter(tool), remaining: 4, usesAll: true } });
  }
  const one = audialGate("vox2vox", "write", freeRuns, "free", known);
  expect(one.do === "offer" && one.audial.usesAll).toBeFalsy();
});

test("when the app doesn't know the plan yet (starting, offline), it doesn't stand in the way", () => {
  expect(audialGate("stem_split", "write", signedOut, "free", { known: false })).toEqual({ do: "allow" });
  expect(audialGate("stem_split", "write", { signedIn: true, error: "offline" }, "free", known)).toEqual({ do: "allow" });
  expect(audialGate("stem_split", "write", { signedIn: true, error: "offline" }, "ask", known)).toEqual({ do: "pass" });
});

test("the quieter note: at most once a run of the app, once a week for each tool, and never once turned off", () => {
  const now = 10 * TIP_EVERY_MS;
  expect(tipDue("stem_split", { shownThisRun: false, off: false, last: {} }, now)).toBe(true);
  expect(tipDue("stem_split", { shownThisRun: true, off: false, last: {} }, now)).toBe(false);
  expect(tipDue("stem_split", { shownThisRun: false, off: true, last: {} }, now)).toBe(false);
  expect(tipDue("stem_split", { shownThisRun: false, off: false, last: { stem_split: now - TIP_EVERY_MS + 1 } }, now)).toBe(false);
  expect(tipDue("stem_split", { shownThisRun: false, off: false, last: { stem_split: now - TIP_EVERY_MS } }, now)).toBe(true);
  expect(tipDue("master", { shownThisRun: false, off: false, last: { stem_split: now } }, now)).toBe(true);
});

test("a non-subscriber with no free runs left can still use every affiliate tool: the gate never sees them", () => {
  const m = loadManifest();
  for (const tool of ["affiliate_terms", "affiliate_status", "affiliate_join", "affiliate_payout_link", "affiliate_leave"]) {
    expect(m.audial[tool]).toBeDefined();
    for (const raw of [`mcp__audial__${tool}`, `audial/${tool}`, `audial_${tool}`]) expect(audialJobOf(raw, m)).toBeNull();
  }
  expect(audialJobOf("mcp__audial__stem_split", m)).toBe("stem_split");
});
