// Drawings for Audial's own icon set, the one audialmusic.ai uses. Vendored from the site's
// src/components/brand/icons/paths.ts (audialmusic.ai front end, commit e39ead0); only the icons this app draws.
// Each is a list of SVG elements on a 24 grid, drawn with a 1.75 stroke, round caps and joins, in the text colour.
// `folder`, `piano`, `arrowUp`, `arrowDown`, `paperclip` and `panel` have no counterpart in the site's set; they are drawn
// here in the same manner (circles of radius 9 for round icons, straight runs, 2.5 corners on boxes, nothing finer than
// 1.5 px). `helpCircle` is the site's.

export type IconNode = readonly (readonly ["path" | "circle" | "rect", Readonly<Record<string, string | number>>])[];
export type Drawing = { readonly nodes: IconNode };

const line = (d: string): Drawing => ({ nodes: [["path", { d }]] });
const ring: IconNode[number] = ["circle", { cx: 12, cy: 12, r: 9 }];
const page =
  "M14 3.5H7A2.5 2.5 0 0 0 4.5 6v12A2.5 2.5 0 0 0 7 20.5h10a2.5 2.5 0 0 0 2.5-2.5V9ZM14 3.5v4A1.5 1.5 0 0 0 15.5 9h4";

export const ICONS = {
  check: line("m4.5 12.5 4.75 4.75L19.5 7"),
  x: line("m6.5 6.5 11 11M17.5 6.5l-11 11"),
  chevronDown: line("m6 9 6 6 6-6"),
  chevronRight: line("m9 6 6 6-6 6"),
  play: line("M7.5 5v14l12-7Z"),
  square: { nodes: [["rect", { x: 5, y: 5, width: 14, height: 14, rx: 2.5 }]] },
  helpCircle: { nodes: [ring, ["path", { d: "M9.25 9.5a2.75 2.75 0 1 1 3.85 2.52c-.66.29-1.1.93-1.1 1.65v.33M12 16.75h.01" }]] },
  minusCircle: { nodes: [ring, ["path", { d: "M8 12h8" }]] },
  spinner: line("M12 3a9 9 0 1 1-9 9"),
  alertTriangle: line(
    "M10.27 4.5a2 2 0 0 1 3.46 0l7.07 12.25a2 2 0 0 1-1.73 3H4.93a2 2 0 0 1-1.73-3ZM12 9v4.5M12 16.5h.01"
  ),
  lock: {
    nodes: [
      ["rect", { x: 4.5, y: 10.5, width: 15, height: 10, rx: 2.5 }],
      ["path", { d: "M8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2" }],
    ],
  },
  music: {
    nodes: [
      ["circle", { cx: 6.5, cy: 17.5, r: 2.5 }],
      ["circle", { cx: 17, cy: 15.5, r: 2.5 }],
      ["path", { d: "M9 17.5V6l10.5-2v11.5" }],
    ],
  },
  sliders: {
    nodes: [
      ["path", { d: "M3.5 6H13M17 6h3.5M3.5 12H6M10 12h10.5M3.5 18H11M15 18h5.5" }],
      ["circle", { cx: 15, cy: 6, r: 2 }],
      ["circle", { cx: 8, cy: 12, r: 2 }],
      ["circle", { cx: 13, cy: 18, r: 2 }],
    ],
  },
  image: {
    nodes: [
      ["rect", { x: 3.5, y: 3.5, width: 17, height: 17, rx: 2.5 }],
      ["circle", { cx: 9, cy: 9, r: 1.75 }],
      ["path", { d: "M20.5 15 16 10.5 6 20.5" }],
    ],
  },
  fileText: line(`${page}M8.5 9.5H11M8.5 13h7M8.5 16.5h7`),
  // Drawn here (not in the site's set): a folder, and a keyboard for MIDI.
  arrowUp: line("M12 20V4M6.5 9.5 12 4l5.5 5.5"),
  arrowDown: line("M12 4v16M6.5 14.5 12 20l5.5-5.5"),
  paperclip: line("M20.5 11.5 12 20a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"),
  panel: { nodes: [["rect", { x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5 }], ["path", { d: "M14.5 4.5v15" }]] },
  folder: line("M3.5 7.5A2.5 2.5 0 0 1 6 5h3.5l2.5 2.5h6A2.5 2.5 0 0 1 20.5 10v7.5A2.5 2.5 0 0 1 18 20H6a2.5 2.5 0 0 1-2.5-2.5Z"),
  piano: {
    nodes: [
      ["rect", { x: 3.5, y: 5.5, width: 17, height: 13, rx: 2.5 }],
      ["path", { d: "M9.25 18.5V13M14.75 18.5V13M9.25 5.5V13M14.75 5.5V13" }],
    ],
  },
} as const satisfies Record<string, Drawing>;

export type IconName = keyof typeof ICONS;
