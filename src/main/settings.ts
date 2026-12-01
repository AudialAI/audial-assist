import fs from "node:fs";
import path from "node:path";
import { SPEEDS, type Settings } from "../shared/types";
import { paths } from "./paths";

export const DEFAULT_SETTINGS: Settings = { agent: null, freedom: "free", openWithLive: true, onboarded: false, chatStyle: "chat", speed: "fast" };

export function loadSettings(): Settings {
  try {
    const raw = JSON.parse(fs.readFileSync(paths().settingsFile, "utf8"));
    const s: Settings = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
    if (!SPEEDS.includes(s.speed)) s.speed = DEFAULT_SETTINGS.speed;
    return s;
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
