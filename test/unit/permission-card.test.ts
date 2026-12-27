import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { PermissionCard } from "../../src/renderer/chat/PermissionCard";
import type { AudialOffer, ChatPart } from "../../src/shared/chat";

type Permission = Extract<ChatPart, { kind: "permission" }>;

function offer(audial: AudialOffer, status: Permission["status"] = "pending"): string {
  const part: Permission = { kind: "permission", id: "p1", title: "Allow: Add vocals", detail: "", status, canAlways: false, audial };
  return renderToStaticMarkup(createElement(PermissionCard, { part, onAnswer: () => {} }))
    .replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, " ");
}

test("a job that uses one free run offers one, with the runs left", () => {
  const text = offer({ line: "Audial's AI Stem Splitter can do this better.", remaining: 4 });
  expect(text).toContain("Use a free run · 4 left");
  expect(text).toContain("Use one of your free runs on it");
});

test("a mashup or Add Vocals says it uses all of the free runs, never one", () => {
  const text = offer({ line: "Audial's Add Vocals can do this better.", remaining: 4, usesAll: true });
  expect(text).toContain("uses all 4 of your free runs");
  expect(text).toContain("Use all 4 free runs");
  expect(text).not.toMatch(/Use a free run|one of your free runs|4 left/);

  const last = offer({ line: "Audial's Mashup Maker can do this better.", remaining: 1, usesAll: true });
  expect(last).toContain("uses your last free run");
  expect(last).toContain("Use your last free run");

  const unknown = offer({ line: "Audial's Add Vocals can do this better.", remaining: null, usesAll: true });
  expect(unknown).toContain("uses all of your free runs");
  expect(unknown).toContain("Use your free runs");
});

test("once taken, the card says the free runs were used", () => {
  expect(offer({ line: "x", remaining: 4, usesAll: true }, "allowed")).toContain("Used your free runs");
  expect(offer({ line: "x", remaining: 4 }, "allowed")).toContain("Used a free run");
});

test("the credits line shows only on Audial tools", () => {
  const card = (part: Partial<Permission>) => renderToStaticMarkup(createElement(PermissionCard, {
    part: { kind: "permission", id: "p1", title: "Allow: Mashup", detail: "{}", status: "pending", canAlways: true, ...part }, onAnswer: () => {} }))
    .replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, " ");
  const line = "Uses credits. Undo can remove what this makes, but can't give the credits back.";
  expect(card({ credits: true })).toContain(line);
  expect(card({ title: "Allow: Run a command", detail: "ls" })).not.toContain("credits");
  expect(card({ credits: true, status: "allowed" })).not.toContain("credits"); // once answered, a slim line
});
