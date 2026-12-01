import fs from "node:fs";
import path from "node:path";
import type { ExportFile } from "../shared/types";

const AUDIO = /\.(wav|aif|aiff|flac|mp3|ogg|m4a)$/i;
const MIDI = /\.(mid|midi)$/i;

/** What's in the set's exports folder (and one level of subfolders), newest first. */
export function listExports(dir: string | null): ExportFile[] {
  if (!dir) return [];
  const out: ExportFile[] = [];
  const walk = (d: string, depth: number) => {
    let names: string[] = [];
    try { names = fs.readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = path.join(d, n);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.isDirectory() && depth < 1) walk(p, depth + 1);
      else if (st.isFile() && (AUDIO.test(n) || MIDI.test(n))) {
        out.push({ name: path.relative(dir, p), path: p, kind: AUDIO.test(n) ? "audio" : "midi", size: st.size, mtime: st.mtimeMs });
      }
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}
