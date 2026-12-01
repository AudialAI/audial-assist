// A reply's markdown as safe HTML: marked turns it into HTML, and DOMPurify keeps only harmless markup. Raw HTML in a
// reply is shown as the text the assistant wrote, never as markup. Links are opened by the chat view, in the browser.
import DOMPurify from "dompurify";
import { Marked } from "marked";

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const md = new Marked({
  gfm: true,
  breaks: true, // a single newline is a line break, as people expect in a chat
  renderer: { html: ({ text }) => escapeHtml(text) },
});

/** Tags a reply never needs: images would load from anywhere, and forms or buttons could pretend to be the app. */
const FORBID_TAGS = ["img", "picture", "video", "audio", "source", "style", "form", "button", "textarea", "select", "iframe", "object", "embed"];

export function renderMarkdown(text: string): string {
  const html = md.parse(text, { async: false });
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS, FORBID_ATTR: ["style"] });
}

/** An http(s) link's address, or null for anything else (mailto:, file:, javascript:, relative links). */
export function externalUrl(href: string | null): string | null {
  if (!href) return null;
  try {
    const u = new URL(href);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}
