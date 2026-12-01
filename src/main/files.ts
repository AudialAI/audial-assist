// Which of the files a reply names exist, for the chat to offer them for dragging (onto a plug-in, into Live) or to
// show in Finder: "~/…" is the home folder, "exports/…" the open set's exports folder (either slash on Windows).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DRAGGABLE } from "../shared/files";

const MAX = 12;

/** The file as an absolute path, if it is an existing regular file of a draggable type. */
export function resolveFile(x: unknown, workspaceDir: string | null): string | null {
  if (typeof x !== "string" || x.length > 4096 || !DRAGGABLE.test(x)) return null;
  let p = x;
  if (/^~[\\/]/.test(p)) p = path.join(os.homedir(), p.slice(2));
  else if (/^(?:\.[\\/])?exports[\\/]/.test(p)) {
    if (!workspaceDir) return null;
    p = path.join(workspaceDir, p);
  }
  if (!path.isAbsolute(p)) return null;
  p = path.normalize(p);
  try {
    return fs.statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
}

export function existingFiles(list: unknown, workspaceDir: string | null): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const x of list) {
    if (out.length >= MAX) break;
    const f = resolveFile(x, workspaceDir);
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}
