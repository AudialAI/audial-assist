import { expect, test } from "vitest";
import { notifyNeedsYou } from "../../src/main/notify";

function rig(win: { visible: boolean; focused: boolean } | null) {
  const calls: string[] = [];
  const shown: string[] = [];
  const w = win && { isVisible: () => win.visible, isFocused: () => win.focused, show: () => shown.push("show"), focus: () => shown.push("focus") };
  let click = () => {};
  notifyNeedsYou(w, "Allow it?", {
    notify: (title, body, onClick) => { calls.push(`${title}|${body}`); click = onClick; },
    bounce: () => calls.push("bounce"),
  });
  return { calls, shown, click: () => click() };
}

test("notifies only when the window isn't in front", () => {
  expect(rig({ visible: true, focused: true }).calls).toEqual([]);
  const hidden = rig({ visible: false, focused: false });
  expect(hidden.calls).toEqual(["The assistant needs you|Allow it?", "bounce"]);
  hidden.click();
  expect(hidden.shown).toEqual(["show", "focus"]);
  expect(rig({ visible: true, focused: false }).calls).toHaveLength(2);
  expect(rig(null).calls).toHaveLength(2);
});
