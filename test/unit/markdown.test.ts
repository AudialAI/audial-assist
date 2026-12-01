// @vitest-environment jsdom
import { expect, test } from "vitest";
import { externalUrl, renderMarkdown } from "../../src/renderer/chat/markdown";

const dom = (md: string) => {
  const el = document.createElement("div");
  el.innerHTML = renderMarkdown(md);
  return el;
};

test("only http(s) links can open, and only in the browser", () => {
  const el = dom("[a](javascript:alert(1)) [b](file:///etc/passwd) [c](/relative) [d](JaVaScRiPt:alert(2)) [e](https://audialmusic.ai)");
  const hrefs = Array.from(el.querySelectorAll("a")).map((a) => a.getAttribute("href"));
  expect(hrefs.filter((h) => h && /^https?:/i.test(h))).toEqual(["https://audialmusic.ai"]);
  expect(hrefs.map(externalUrl).filter(Boolean)).toEqual(["https://audialmusic.ai/"]);
  expect(el.innerHTML).not.toMatch(/javascript:|file:/i);
  expect(externalUrl("javascript:alert(1)")).toBeNull();
  expect(externalUrl("file:///etc/passwd")).toBeNull();
  expect(externalUrl("/relative")).toBeNull();
  expect(externalUrl(null)).toBeNull();
});

test("scripts, frames, images and event handlers never become markup", () => {
  const el = dom([
    "<script>alert(1)</script>",
    '<iframe src="https://example.com"></iframe>',
    '<img src=x onerror="alert(1)">',
    "![pic](https://example.com/x.png)",
    '<a href="https://audialmusic.ai" onclick="alert(1)">x</a>',
  ].join("\n\n"));
  expect(el.querySelectorAll("script, iframe, img, style, form, button").length).toBe(0);
  expect(Array.from(el.querySelectorAll("*")).some((n) => Array.from(n.attributes).some((a) => /^on/i.test(a.name)))).toBe(false);
  // Raw HTML is shown as the text the assistant wrote.
  expect(el.textContent).toContain("<script>alert(1)</script>");
});

test("markdown is formatted", () => {
  const el = dom("**Tempo** set\n\n- one\n- two\n\n`code`");
  expect(el.querySelector("strong")?.textContent).toBe("Tempo");
  expect(Array.from(el.querySelectorAll("li")).map((l) => l.textContent)).toEqual(["one", "two"]);
  expect(el.querySelector("code")?.textContent).toBe("code");
});
