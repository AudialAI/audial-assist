import { expect, test } from "vitest";
import type { ChatPart } from "../../src/shared/chat";
import { stepRuns } from "../../src/renderer/chat/stepRuns";

const tool = (id: string): ChatPart => ({ kind: "tool", id, name: "Bash", title: "Run a command", detail: id, status: "done", output: "" });
const thought = (id: string): ChatPart => ({ kind: "thinking", id, text: "hm" });
const text = (id: string): ChatPart => ({ kind: "text", id, text: "words" });
const perm = (id: string, status: "pending" | "allowed"): ChatPart =>
  ({ kind: "permission", id, title: "Allow: Run a command", detail: "", status, canAlways: true });
const shape = (parts: ChatPart[]) => stepRuns(parts).map((r) => r.kind === "steps" ? `steps(${r.parts.map((p) => p.id).join(",")})` : r.part.id);

test("commands in a row, with the thoughts and answered questions between them, fold into one stack", () => {
  expect(shape([text("t1"), tool("a"), thought("th"), tool("b"), perm("pa", "allowed"), tool("c"), text("t2")]))
    .toEqual(["t1", "steps(a,th,b,pa,c)", "t2"]);
});

test("words, errors, Stopped and a question still waiting for an answer end a stack", () => {
  const err: ChatPart = { kind: "error", id: "e", text: "x" };
  const stopped: ChatPart = { kind: "stopped", id: "s" };
  expect(shape([tool("a"), tool("b"), perm("p", "pending"), tool("c"), err, tool("d"), stopped]))
    .toEqual(["steps(a,b)", "p", "steps(c)", "e", "steps(d)", "s"]);
});

test("a stack keeps its first step's id as it grows, so it stays the same stack on screen", () => {
  const before = stepRuns([thought("th"), tool("a")]);
  const after = stepRuns([thought("th"), tool("a"), tool("b"), tool("c")]);
  expect(before[0].kind === "steps" && before[0].id).toBe("th");
  expect(after[0].kind === "steps" && after[0].id).toBe("th");
});

test("a reply with only words has no stack", () => {
  expect(shape([text("t1")])).toEqual(["t1"]);
});
