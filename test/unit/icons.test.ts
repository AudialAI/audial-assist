import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Icon } from "../../src/renderer/icons/Icon";
import { ICONS, type IconName } from "../../src/renderer/icons/paths";

const names = Object.keys(ICONS) as IconName[];

test("every icon has drawing data", () => {
  expect(names.length).toBeGreaterThan(0);
  for (const n of names) {
    expect(ICONS[n].nodes.length, n).toBeGreaterThan(0);
    for (const [tag, attrs] of ICONS[n].nodes) {
      expect(["path", "circle", "rect"]).toContain(tag);
      expect(Object.keys(attrs).length, n).toBeGreaterThan(0);
      if (tag === "path") expect(String(attrs.d).length, n).toBeGreaterThan(0);
    }
  }
});

test("an icon is an svg drawn in the text colour, hidden from screen readers unless it has a title", () => {
  for (const n of names) {
    const html = renderToStaticMarkup(createElement(Icon, { name: n }));
    expect(html, n).toContain("<svg");
    expect(html, n).toContain('stroke="currentColor"');
    expect(html, n).toContain('stroke-width="1.75"');
    expect(html, n).toContain('stroke-linecap="round"');
    expect(html, n).toContain('aria-hidden="true"');
  }
  const titled = renderToStaticMarkup(createElement(Icon, { name: "lock", title: "Needs an Audial sign-in", size: 14 }));
  expect(titled).toContain('role="img"');
  expect(titled).toContain("<title>Needs an Audial sign-in</title>");
  expect(titled).not.toContain("aria-hidden");
  expect(titled).toContain('width="14"');
});
