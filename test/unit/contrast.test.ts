// The contrast floors of the redesign spec (C-floors), checked on the tokens in styles.css, in both themes.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(path.join(__dirname, "../../src/renderer/styles.css"), "utf8");

function tokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--c-([a-z-]+):\s*(#[0-9A-Fa-f]{6})\s*;/g)) out[m[1]] = m[2];
  return out;
}
const dark = tokens(/@media \(prefers-color-scheme: dark\)\s*\{([\s\S]*?)\n\}/.exec(css)![1]);
const light = tokens(/:root\s*\{([\s\S]*?)\n\}/.exec(css)![1]);

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
export function ratio(a: string, b: string): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const PAIRS: [fg: string, bg: string, floor: number][] = [];
for (const f of ["fg", "fg-muted", "fg-faint"]) for (const b of ["canvas", "surface", "card", "field"]) PAIRS.push([f, b, 4.5]);
PAIRS.push(["solid-on", "solid", 4.5]);
for (const k of ["danger", "warning", "success"]) PAIRS.push([k, `${k}-bg`, 4.5]);
PAIRS.push(["brand-green-deep", "canvas", 4.5], ["wave", "field", 3]);

describe.each([["light", light], ["dark", dark]] as const)("contrast floors, %s", (name, t) => {
  it("has every token", () => {
    for (const [f, b] of PAIRS) { expect(t[f], `${name} --c-${f}`).toBeDefined(); expect(t[b], `${name} --c-${b}`).toBeDefined(); }
  });
  it.each(PAIRS)("%s on %s is at least %d:1", (f, b, floor) => {
    const r = ratio(t[f], t[b]);
    expect(r, `${name}: ${f} ${t[f]} on ${b} ${t[b]} is ${r.toFixed(2)}:1, floor ${floor}`).toBeGreaterThanOrEqual(floor);
  });
});
