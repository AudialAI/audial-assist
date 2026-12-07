import fs from "node:fs";
import path from "node:path";
import { APPEARANCES, SPEEDS, type Settings } from "../shared/types";
import { paths } from "./paths";

export const DEFAULT_SETTINGS: Settings = { agent: null, freedom: "free", openWithLive: true, onboarded: false, chatStyle: "chat", speed: "fast", appearance: "system" };

/** A settings file's content as Settings: missing keys take their defaults, unknown values fall back to them. */
export function normaliseSettings(raw: unknown): Settings {
  const s: Settings = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  if (!SPEEDS.includes(s.speed)) s.speed = DEFAULT_SETTINGS.speed;
  if (!APPEARANCES.includes(s.appearance)) s.appearance = DEFAULT_SETTINGS.appearance;
  return s;
}

export function loadSettings(): Settings {
  try {
    return normaliseSettings(JSON.parse(fs.readFileSync(paths().settingsFile, "utf8")));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(s: Settings): void {
  const file = paths().settingsFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, file);
}
