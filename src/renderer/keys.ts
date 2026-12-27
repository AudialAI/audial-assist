// Keys and names that differ between macOS and Windows, for what the window says and listens for (Live's own keys too:
// Ctrl on Windows where macOS has ⌘).
const MAC = !/^Win/i.test(globalThis.navigator?.platform ?? "") && !/Windows/i.test(globalThis.navigator?.userAgent ?? "");

export const KEYS = MAC
  ? { stop: "⌘.", liveSettings: "⌘,", liveSave: "⌘S", files: "Finder" }
  : { stop: "Ctrl+.", liveSettings: "Ctrl+,", liveSave: "Ctrl+S", files: "File Explorer" };

/** ⌘ on macOS, Ctrl on Windows. */
export const modKey = (e: { metaKey: boolean; ctrlKey: boolean }) => (MAC ? e.metaKey : e.ctrlKey);
