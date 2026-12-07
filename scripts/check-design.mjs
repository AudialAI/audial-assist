// The design guard: the renderer's look stays inside the redesign's rules.
//
//   node scripts/check-design.mjs              check src/renderer (exit 1, printing file:line rule, for each finding)
//   node scripts/check-design.mjs --self-test  run each rule against a bad and a good sample
//
// Rules, in src/renderer/**/*.{ts,tsx,css}:
//   colour      a hex, rgb( or hsl( literal, or a named colour (white, red, ...) in a colour property, anywhere but the
//               token lines in the two :root token blocks of styles.css (--c-*), the terminal's ground (#141414 on
//               .terminal and .terminal:not(.xterm)) and TERMINAL_THEME in TerminalPane.tsx
//   gradient    linear-, radial- or conic-gradient
//   shadow      a box-shadow or text-shadow other than none, or filter: drop-shadow(
//   radius      a border-radius other than 0, 6px (on .btn-quiet) or 50%
//   emoji       a pictographic character in a .ts or .tsx file (icons are drawn, see Icon.tsx)
//   lucide      an import of lucide
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const COLOUR = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g;
const GRADIENT = /\b(?:linear|radial|conic)-gradient\b/;
const NAMED = new Set(("aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood "
  + "cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen "
  + "darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue "
  + "darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite "
  + "forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory "
  + "khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen "
  + "lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime "
  + "limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue "
  + "mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive "
  + "olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum "
  + "powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue "
  + "slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke "
  + "yellow yellowgreen").split(" "));
// A colour property (css or an inline style object): color, background, border*, outline, fill, stroke, *-color, *Color.
const COLOUR_PROP = /(?<![\w-])(?:[a-z-]*color|[a-zA-Z]*Color|background|border[a-zA-Z-]*|outline|fill|stroke)["']?\s*:\s*["']?([^;}"',]*)/g;
const TOKEN_BLOCK = /^:root(?::not\(\[data-theme[^\]]*\]\))?(?:\[data-theme=["']?dark["']?\])?$/;
const TERMINAL_GROUND = /^\.terminal(?::not\(\.xterm\))?$/;
const EMOJI = /\p{Extended_Pictographic}/u;

/** Findings for one file: [{ line, rule }]. */
export function checkFile(name, text) {
  const out = [];
  const css = name.endsWith(".css");
  const lines = text.split("\n");
  let inTheme = false; // inside TERMINAL_THEME
  let selector = "";
  lines.forEach((raw, i) => {
    const line = i + 1;
    const add = (rule) => out.push({ line, rule });
    if (css) {
      const brace = raw.indexOf("{");
      if (brace >= 0 && !raw.trimStart().startsWith("/*")) selector = raw.slice(0, brace).trim();
    }
    if (/export const TERMINAL_THEME\b/.test(raw)) inTheme = true;
    const themeLine = inTheme;
    if (inTheme && /\}\s*as const/.test(raw)) inTheme = false;

    const code = css ? raw.replace(/\/\*.*?\*\//g, "") : raw;
    for (const m of code.matchAll(COLOUR)) {
      const tokenLine = css && TOKEN_BLOCK.test(selector) && /--c-[a-z-]+\s*:/.test(code);
      const terminalGround = css && TERMINAL_GROUND.test(selector) && m[0].toUpperCase() === "#141414";
      if (!tokenLine && !terminalGround && !themeLine) add(`colour literal ${m[0]} (use a --c-* token)`);
    }
    for (const m of code.matchAll(COLOUR_PROP)) {
      const words = m[1].replace(/var\([^)]*\)/g, "").toLowerCase().match(/[a-z]+/g) ?? [];
      for (const w of words) if (NAMED.has(w)) add(`named colour ${w} (use a --c-* token)`);
    }
    if (GRADIENT.test(code)) add("gradient");
    for (const m of code.matchAll(/text-?[sS]hadow["']?\s*:\s*["']?([^;}"',]*)/g)) if (m[1].trim() !== "none") add("text-shadow other than none");
    if (/drop-shadow\(/.test(code)) add("filter: drop-shadow()");
    for (const m of code.matchAll(/box-shadow\s*:\s*([^;}]*)/g)) if (m[1].trim() !== "none") add("box-shadow other than none");
    for (const m of code.matchAll(/border-?[rR]adius["']?\s*:\s*["']?([^;}"',]*)/g)) {
      const v = m[1].trim();
      const ok = v === "0" || v === "50%" || (v === "6px" && /(^|[\s,])\.btn-quiet\b/.test(selector));
      if (!ok) add(`border-radius ${v} (allowed: 0, 6px on .btn-quiet, 50%)`);
    }
    if (!css && EMOJI.test(raw)) add("pictographic character (draw an Icon instead)");
    if (!css && /\blucide/i.test(raw) && /\b(?:import|require|from)\b/.test(raw)) add("lucide import");
  });
  return out;
}

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? files(p) : /\.(ts|tsx|css)$/.test(d.name) ? [p] : [];
  });
}

// Each rule: [rule, file name, a bad sample that must be flagged, a good sample that must pass].
const SAMPLES = [
  ["colour (hex)", "a.css", ".x { color: #ff0000; }", ".x { color: var(--c-fg); }"],
  ["colour (rgb)", "a.tsx", 'const s = { color: "rgb(1, 2, 3)" };', 'const s = { color: "var(--c-fg)" };'],
  ["colour (hsl)", "a.css", ".x { color: hsl(10 20% 30%); }", ".x { color: currentColor; }"],
  ["colour outside TERMINAL_THEME", "a.tsx", 'const x = "#141414";', 'export const TERMINAL_THEME = {\n  background: "#141414",\n} as const;'],
  ["colour: token lines are the one place", "a.css", ".x { background: #EEECEE; }", ":root {\n  --c-field: #EEECEE;\n}"],
  ["colour: #141414 only on .terminal", "a.css", ".x { background: #141414; }", ".terminal { background: #141414; }"],
  ["colour: token lines only in the :root blocks", "a.css", ".x {\n  --c-field: #EEECEE;\n}", "@media (prefers-color-scheme: dark) {\n  :root {\n    --c-field: #333333;\n  }\n}"],
  ["colour: #141414 not on .terminal-foo", "a.css", ".terminal-foo { background: #141414; }", ".terminal:not(.xterm) { background: #141414; }"],
  ["named colour", "a.css", ".x { color: white; }", ".x { color: var(--c-fg); border: 1px solid transparent; }"],
  ["named colour (border)", "a.css", ".x { border: 1px solid red; }", ".x { border-color: currentColor; background: var(--c-card); }"],
  ["named colour (inline style)", "a.tsx", 'const s = { backgroundColor: "black" };', 'const s = { backgroundColor: "var(--c-card)" };'],
  ["text-shadow", "a.css", ".x { text-shadow: 0 1px 2px var(--c-fg); }", ".x { text-shadow: none; }"],
  ["drop-shadow", "a.css", ".x { filter: drop-shadow(0 1px 2px var(--c-fg)); }", ".x { filter: none; }"],
  ["gradient", "a.css", ".x { background: linear-gradient(red, blue); }", ".x { background: var(--c-card); }"],
  ["gradient (radial)", "a.css", ".x { background: radial-gradient(red, blue); }", ".x { background: none; }"],
  ["shadow", "a.css", ".x { box-shadow: 0 1px 2px #000; }", ".x { box-shadow: none; }"],
  ["radius", "a.css", ".x { border-radius: 12px; }", ".x { border-radius: 0; }"],
  ["radius: 6px only on .btn-quiet", "a.css", ".x { border-radius: 6px; }", ".btn-quiet { border-radius: 6px; }"],
  ["radius: circles", "a.css", ".x { border-radius: 4px; }", ".dot { border-radius: 50%; }"],
  ["radius (inline style)", "a.tsx", "const s = { borderRadius: 8 };", "const s = { borderRadius: 0 };"],
  ["emoji", "a.tsx", "const t = <b>Done ✅</b>;", "const t = <b>Done</b>;"],
  ["lucide", "a.tsx", 'import { Play } from "lucide-react";', 'import { Icon } from "./Icon";'],
];

function selfTest() {
  let bad = 0;
  for (const [rule, name, badSample, goodSample] of SAMPLES) {
    const b = checkFile(name, badSample).length, g = checkFile(name, goodSample).length;
    if (b === 0) { console.error(`self-test: "${rule}": the bad sample was not flagged`); bad++; }
    if (g !== 0) { console.error(`self-test: "${rule}": the good sample was flagged`); bad++; }
  }
  if (bad) process.exit(1);
  console.log(`design self-test ok (${SAMPLES.length} rules)`);
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let n = 0;
  for (const f of files(path.join(root, "src", "renderer")).sort()) {
    for (const { line, rule } of checkFile(f, fs.readFileSync(f, "utf8"))) {
      console.error(`${path.relative(root, f)}:${line} ${rule}`);
      n++;
    }
  }
  if (n) process.exit(1);
  console.log("design check ok");
}

if (process.argv.includes("--self-test")) selfTest();
else main();
