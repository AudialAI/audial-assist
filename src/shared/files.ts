// Files a reply points to (a preset Resynth made, a render, an export): the chat shows them under the reply, to drag
// onto a plug-in's window or into Live. Found in the reply's words and in Audial's tool results (not in what Live's
// tools read, which can name every sample in the set); the main process keeps only the ones that exist.
import type { ChatPart } from "./chat";

const PRESET = "serumpreset|vital|vitalbank|vstpreset|fxp|fxb|aupreset|adv|adg";
const AUDIO = "wav|aiff?|flac|mp3|m4a|ogg";
const MIDI = "midi?";
const EXT = `${PRESET}|${AUDIO}|${MIDI}`;

/** A file type worth dragging somewhere. */
export const DRAGGABLE = new RegExp(`\\.(?:${EXT})$`, "i");

export type FileKind = "preset" | "audio" | "midi";
export interface ReplyFile { path: string; kind: FileKind }

export function fileKind(p: string): FileKind {
  if (new RegExp(`\\.(?:${PRESET})$`, "i").test(p)) return "preset";
  return new RegExp(`\\.(?:${MIDI})$`, "i").test(p) ? "midi" : "audio";
}

// A path starts at ~/, at a top-level macOS folder, at a Windows drive (C:\ or C:/), or at the set's exports folder
// (either slash), after a space, a quote, a code mark or a bracket. It may hold spaces and brackets ("other (5) [take
// 2].wav") but not another path's start, and it ends at the first file type above (so "…/render.wav." loses the full
// stop).
const START = String.raw`(?:~[\\/]|/(?:Users|Volumes|private|tmp|var|Applications|Library|opt)/|[A-Za-z]:[\\/]|(?:\.[\\/])?exports[\\/])`;
const PATH = new RegExp(
  String.raw`(?<=^|[\s\`(\["':=])${START}(?:(?!\s${START})[^\n\r\t"'\`<>|*])*?\.(?:${EXT})(?![\w])`, "gi");

export function mentionedFiles(text: string): string[] {
  return [...new Set(text.match(PATH) ?? [])];
}

/** The Audial server's tools: "mcp__audial__sound2serum" (Claude Code, Codex), "audial_sound2serum" (OpenCode). */
const AUDIAL_TOOL = /^(?:mcp__audial__|audial_)/;

export function replyFiles(parts: ChatPart[]): string[] {
  const out: string[] = [];
  for (const p of parts) {
    const text = p.kind === "text" ? p.text : p.kind === "tool" && AUDIAL_TOOL.test(p.name) ? p.output : "";
    for (const f of mentionedFiles(text)) if (!out.includes(f)) out.push(f);
  }
  return out;
}
