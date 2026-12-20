// The user's "stop on any error" is enforced where the app can: a paid Audial job asked for after something in the
// same turn failed is not run (in review runs a paid split went out right after a failed step, and nine more calls after another).
import { expect, test } from "vitest";
import { asksToStopOnError, turnFailure } from "../../src/main/chat/stops";
import { stopGate } from "../../src/main/audial/gate";
import { applyChatEvent, emptyChat, type ChatEvent } from "../../src/shared/chat";

test("the stop instructions from the review runs are recognised", () => {
  for (const t of [
    "Stop on any error and report the exact failure.",
    "Stop and report any failed check.",
    "If anything fails, stop.",
    "stop at the first error",
    "Stop if any step fails and tell me.",
    "On any error, stop and tell me what failed.",
    "Halt on error.",
  ]) expect(asksToStopOnError(t), t).toBe(true);
});

test("ordinary uses of stop are not stop conditions", () => {
  for (const t of [
    "Start at 17 and stop at 20.",
    "Stop when the real stab comes in.",
    "If the pack lacks one, stop.",
    "Stop the transport and loop bars 5 to 8.",
    "Don't stop the music",
    "make the error-check plugin quieter",
  ]) expect(asksToStopOnError(t), t).toBe(false);
});

const fold = (events: ChatEvent[]) => events.reduce(applyChatEvent, emptyChat());

test("the first failed tool call since the user's message is the turn's failure", () => {
  const st = fold([
    { type: "ready", model: null },
    { type: "user", id: "u1", at: 1, text: "Split stems once. Stop on any error and report the exact failure.", files: [] },
    { type: "tool", id: "t1", name: "Read", title: "Read a file", status: "done", output: "ok" },
    { type: "tool", id: "t2", name: "Read", title: "Read a file", status: "error", output: "This tool cannot read binary files.\nmore" },
    { type: "tool", id: "t3", name: "mcp__audial-live__get_set", title: "Get set", status: "done", output: "{}" },
  ]);
  expect(turnFailure(st, 0)).toEqual({ tool: "Read a file", error: "This tool cannot read binary files." });
  expect(turnFailure(st, 99)).toBeNull(); // nothing since a later turn began
});

test("a denied or stopped call is not a failure", () => {
  const st = fold([
    { type: "ready", model: null },
    { type: "user", id: "u1", at: 1, text: "go", files: [] },
    { type: "tool", id: "t1", name: "Bash", title: "Run", status: "denied", output: "" },
    { type: "tool", id: "t2", name: "Bash", title: "Run", status: "stopped", output: "" },
  ]);
  expect(turnFailure(st, 0)).toBeNull();
});

test("a paid job after a failure in a turn the user asked to stop is refused, with the failure named", () => {
  const failed = { tool: "Read a file", error: "This tool cannot read binary files." };
  const g = stopGate({ stopOnError: true, failed });
  expect(g).not.toBeNull();
  expect(g!).toContain("Not run");
  expect(g!).toContain("Read a file: This tool cannot read binary files.");
  expect(g!).toMatch(/stop/i);
  expect(stopGate({ stopOnError: false, failed })).toBeNull(); // no stop condition: the usual rules
  expect(stopGate({ stopOnError: true, failed: null })).toBeNull(); // nothing failed
});
