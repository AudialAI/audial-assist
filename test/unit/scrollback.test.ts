import { expect, test } from "vitest";
import { Scrollback } from "../../src/main/terminal/scrollback";

test("keeps what the terminal printed, numbered, for a window that attaches late", () => {
  const b = new Scrollback(20);
  expect(b.snapshot()).toEqual({ text: "", seq: 0 });
  expect(b.push("hello ")).toBe(1);
  expect(b.push("world")).toBe(2);
  expect(b.snapshot()).toEqual({ text: "hello world", seq: 2 });
});

test("keeps only the newest output past its limit", () => {
  const b = new Scrollback(10);
  b.push("0123456789");
  b.push("abcdef");
  expect(b.snapshot()).toEqual({ text: "6789abcdef", seq: 2 });
});

test("clear starts over (another agent started)", () => {
  const b = new Scrollback(10);
  b.push("old");
  b.clear();
  expect(b.snapshot().text).toBe("");
  expect(b.push("new")).toBe(2); // numbers keep going up, so a late old chunk is never mistaken for a new one
});
