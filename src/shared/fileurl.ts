/** A file:// URL for a local path, with every part encoded (a raw # or ? would cut the URL short). */
export function fileUrl(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/");
  const enc = parts.map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join("/");
  return "file://" + (enc.startsWith("/") ? enc : "/" + enc);
}
