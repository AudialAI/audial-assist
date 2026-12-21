// The allowlist: only the events and fields in TELEMETRY.md (the plan's table) can leave the app, and only in the
// shapes listed there. Everything else is dropped before it is queued.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { allowed, EVENT_FIELDS } from "../../src/main/telemetry/events";
import { ERROR_CATEGORIES, QUICK_ACTIONS, USAGE_EVENTS } from "../../src/shared/telemetry";

const ctx = { liveTools: new Set(["transport", "set_tracks", "align_midi_to_audio"]), audialTools: new Set(["stem_split", "sound2serum"]) };

describe("the allowlist", () => {
  test("is exactly the plan's thirteen events", () => {
    expect(Object.keys(EVENT_FIELDS).sort()).toEqual([
      "ai_detected", "align_result", "app_first_open", "app_open", "audial_signed_in", "audial_tool", "chat_started",
      "error", "live_connected", "quick_action", "turn_done", "undo", "update_installed",
    ]);
  });

  test("an event that isn't on the list is dropped", () => {
    expect(allowed("prompt_sent", { text: "make it louder" }, ctx)).toBeNull();
    expect(allowed("$identify", {}, ctx)).toBeNull(); // only the client builds the identify call
    expect(allowed("__proto__", {}, ctx)).toBeNull();
    expect(allowed("toString", {}, ctx)).toBeNull();
  });

  test("fields that aren't listed for the event are dropped, values that don't fit are dropped", () => {
    expect(allowed("app_open", { prompt: "hi", path: "/Users/maya/Music/Song.als", $set: { email: "m@x.io" } }, ctx)).toEqual({});
    expect(allowed("app_first_open", { app_version: "0.2.0", os: "macos", os_version: "26.5", cpu: "arm64", user: "maya" }, ctx))
      .toEqual({ app_version: "0.2.0", os: "macos", os_version: "26.5", cpu: "arm64" });
    expect(allowed("app_first_open", { app_version: "My Song", os: "Maya's Mac", os_version: "/Users/maya", cpu: "arm64" }, ctx))
      .toEqual({ cpu: "arm64" });
    expect(allowed("live_connected", { live_version: "12.4.16" }, ctx)).toEqual({ live_version: "12.4.16" });
    expect(allowed("live_connected", { live_version: "Bass Line 3" }, ctx)).toEqual({});
    expect(allowed("ai_detected", { cli: "claude", cli_version: "2.1.330" }, ctx)).toEqual({ cli: "claude", cli_version: "2.1.330" });
    expect(allowed("ai_detected", { cli: "my-own-agent", cli_version: "error: not signed in as maya@x.io" }, ctx)).toEqual({});
    expect(allowed("chat_started", { resumed: true, chat_id: "abc" }, ctx)).toEqual({ resumed: true });
    expect(allowed("chat_started", { resumed: "yes" }, ctx)).toEqual({});
    expect(allowed("undo", { turn: "turn-3" }, ctx)).toEqual({});
    expect(allowed("audial_signed_in", { email: "m@x.io", uid: "u1" }, ctx)).toEqual({});
    expect(allowed("update_installed", { version: "0.2.1" }, ctx)).toEqual({ version: "0.2.1" });
    expect(allowed("update_installed", { version: "../../etc" }, ctx)).toEqual({});
  });

  test("turn_done: Live tool names from the bundled manifest only, counts and flags only", () => {
    expect(allowed("turn_done", {
      duration_ms: 10_400, live_tool_calls: 3, live_tools: { transport: 1, set_tracks: 2 }, error: false, changed: true,
      reply: "Done: tempo is 121", prompt: "Set the tempo",
    }, ctx)).toEqual({ duration_ms: 10_400, live_tool_calls: 3, live_tools: { transport: 1, set_tracks: 2 }, error: false, changed: true });
    // A name that isn't a bundled Live tool (a set's track name, say) never leaves.
    expect(allowed("turn_done", { live_tools: { transport: 1, "Vocals take 3": 1 }, error: false }, ctx)).toEqual({ live_tools: { transport: 1 }, error: false });
    expect(allowed("turn_done", { live_tools: JSON.parse('{"__proto__": 1, "constructor": 2}') }, ctx)).toEqual({ live_tools: {} });
    expect(allowed("turn_done", { live_tools: { transport: -1, set_tracks: 1.5 } }, ctx)).toEqual({ live_tools: {} });
    expect(allowed("turn_done", { live_tools: ["transport"] }, ctx)).toEqual({});
    expect(allowed("turn_done", { duration_ms: 1.5e12, live_tool_calls: "3" }, ctx)).toEqual({});
  });

  test("quick_action, audial_tool, align_result: fixed values only", () => {
    for (const a of QUICK_ACTIONS) expect(allowed("quick_action", { action: a }, ctx)).toEqual({ action: a });
    expect(allowed("quick_action", { action: "Make the bass louder" }, ctx)).toEqual({});
    expect(allowed("audial_tool", { tool: "stem_split", result: "ok" }, ctx)).toEqual({ tool: "stem_split", result: "ok" });
    expect(allowed("audial_tool", { tool: "transport", result: "fine" }, ctx)).toEqual({});
    expect(allowed("align_result", { method: "onset", basis: "identity", clip: "Lead" }, ctx)).toEqual({ method: "onset", basis: "identity" });
    expect(allowed("align_result", { method: "magic", basis: "Lead.wav" }, ctx)).toEqual({});
  });

  test("error: a listed category, and a stack that is scrubbed again on the way out", () => {
    for (const c of ERROR_CATEGORIES) expect(allowed("error", { category: c }, ctx)).toEqual({ category: c });
    expect(allowed("error", { category: "Couldn't open /Users/maya/Song.als" }, ctx)).toEqual({});
    const out = allowed("error", { category: "main_crash", stack: "Error: Track \"Bass\" not found\n    at f (/Users/maya/Music/Bass.als:1:2)", message: "x" }, ctx)!;
    expect(Object.keys(out).sort()).toEqual(["category", "stack"]);
    expect(out.stack).not.toMatch(/Bass|maya|Music/);
  });
});

describe("the documentation", () => {
  test("TELEMETRY.md names every event and every field", () => {
    const doc = fs.readFileSync(path.join(__dirname, "..", "..", "TELEMETRY.md"), "utf8");
    for (const [event, fields] of Object.entries(EVENT_FIELDS)) {
      expect(doc, event).toContain(`\`${event}\``);
      for (const f of fields) expect(doc, `${event}.${f}`).toContain(`\`${f}\``);
    }
    for (const c of ERROR_CATEGORIES) expect(doc, c).toContain(`\`${c}\``);
    for (const a of QUICK_ACTIONS) expect(doc, a).toContain(`\`${a}\``);
    expect(doc).toContain("`$identify`");
    expect(doc).toContain("AUDIAL_TELEMETRY=0");
  });

  test("add-vocals quick action is listed in TELEMETRY.md", () => {
    const doc = fs.readFileSync(path.join(__dirname, "..", "..", "TELEMETRY.md"), "utf8");
    expect(QUICK_ACTIONS).toContain("add_vocals");
    expect(doc).toContain("`add_vocals`");
    expect(allowed("quick_action", { action: "add_vocals" }, ctx)).toEqual({ action: "add_vocals" });
  });

  test("the window's plain-words list covers the same events and fields", () => {
    expect(USAGE_EVENTS.map((e) => e.event).sort()).toEqual(Object.keys(EVENT_FIELDS).sort());
    for (const e of USAGE_EVENTS) expect(Object.keys(e.fields).sort(), e.event).toEqual([...EVENT_FIELDS[e.event]].sort());
  });
});
