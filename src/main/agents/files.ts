import fs from "node:fs";
import path from "node:path";
import type { LaunchSpec } from "../../shared/types";

/** Writes the config and hook files a launch needs before the agent starts. */
export function writeLaunchFiles(spec: LaunchSpec): void {
  for (const f of spec.files) {
    fs.mkdirSync(path.dirname(f.path), { recursive: true });
    fs.writeFileSync(f.path, f.content, { mode: f.mode ?? 0o644 });
    if (f.mode !== undefined) fs.chmodSync(f.path, f.mode);
  }
}
