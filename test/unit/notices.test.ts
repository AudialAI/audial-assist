import { expect, test } from "vitest";
import { Notices, toolsFailedText } from "../../src/main/notices";

test("the control surface notice has its own kind, so another notice doesn't replace it", () => {
  const n = new Notices();
  n.add("surface-update", "Restart Live to finish updating Audial's control surface.");
  n.add("info", "Couldn't reopen this set's last chat, so the assistant started a new one.");
  expect(n.list.map((x) => x.kind)).toEqual(["surface-update", "info"]);
});

test("a tool server that didn't start gets plain words, and a hint when it timed out", () => {
  expect(toolsFailedText([{ name: "audial-live", ok: false, error: 'MCP server "audial-live" connection timed out after 30000ms' }]))
    .toBe("The assistant's Live tools didn't start, so it can't use them right now. They timed out: check your internet, then press Reconnect.");
  expect(toolsFailedText([{ name: "audial-live", ok: false }, { name: "audial", ok: false, error: "spawn ENOENT" }]))
    .toBe("The assistant's Live tools and Audial tools didn't start, so it can't use them right now. Press Reconnect to try again.");
});
