import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import type { ChatPart } from "../../src/shared/chat";
import { fileKind, mentionedFiles, replyFiles } from "../../src/shared/files";
import { existingFiles } from "../../src/main/files";
import { tmpdir } from "./helpers";

const SERUM = "/Users/z/Audial/sound2serum/2026-11-25_230933_other_5/-P7L1q_sound2serum/other (5) [2026-11-25 230657].SerumPreset";

test("a reply's file paths: spaces, brackets and brackets-in-names kept, sentence punctuation and code marks dropped", () => {
  expect(mentionedFiles(`Drag this onto Serum:\n\`${SERUM}\`.`)).toEqual([SERUM]);
  expect(mentionedFiles(`Or this: ${SERUM}`)).toEqual([SERUM]);
  expect(mentionedFiles("In /Users/z/out: /Users/z/out/render.wav and /Users/z/out/keyboard_48.wav."))
    .toEqual(["/Users/z/out/render.wav", "/Users/z/out/keyboard_48.wav"]);
  expect(mentionedFiles("and/or the pad at ~/Audial/sound2vital/pad.vital")).toEqual(["~/Audial/sound2vital/pad.vital"]);
  expect(mentionedFiles("[the MIDI](/Users/z/exports/bass.mid)")).toEqual(["/Users/z/exports/bass.mid"]);
});

test("files in the set's exports folder count; placeholders and other file types don't", () => {
  expect(mentionedFiles("The new versions are `exports/h2_bass_aligned.mid` and ./exports/mix.wav"))
    .toEqual(["exports/h2_bass_aligned.mid", "./exports/mix.wav"]);
  expect(mentionedFiles("each clip's previous version is in exports/h2_<part>_before.mid")).toEqual([]);
  expect(mentionedFiles("report.json at /Users/z/out/report.json, notes in /Users/z/notes.txt")).toEqual([]);
});

test("what a file is: a preset, audio or MIDI", () => {
  expect([SERUM, "/a/p.vital", "/a/p.vstpreset", "/a/p.fxp", "/a/x.adg"].map(fileKind)).toEqual(Array(5).fill("preset"));
  expect(["/a/x.WAV", "/a/x.aif", "/a/x.m4a"].map(fileKind)).toEqual(["audio", "audio", "audio"]);
  expect(fileKind("/a/x.mid")).toBe("midi");
});

test("a reply's files come from its words and from Audial's results, not from Live tools' reads", () => {
  const tool = (name: string, output: string): ChatPart => ({ kind: "tool", id: name, name, title: "", detail: "", status: "done", output });
  const parts: ChatPart[] = [
    { kind: "text", id: "t1", text: `Made it: \`${SERUM}\`` },
    tool("mcp__audial__sound2serum", JSON.stringify({ preset: SERUM, render: "/Users/z/out/render.wav" })),
    tool("audial_sound2vital", "/Users/z/out/pad.vital"),
    tool("mcp__audial-live__get_set", "/Users/z/Samples/kick.wav"),
    tool("audial-live_get_set", "/Users/z/Samples/snare.wav"),
  ];
  expect(replyFiles(parts)).toEqual([SERUM, "/Users/z/out/render.wav", "/Users/z/out/pad.vital"]);
});

test("only files that exist are offered, with ~ and the exports folder resolved", () => {
  const ws = tmpdir();
  fs.mkdirSync(path.join(ws, "exports", "stems"), { recursive: true });
  const mid = path.join(ws, "exports", "bass.mid");
  fs.writeFileSync(mid, "MThd");
  const preset = path.join(ws, "out", "other (5) [x].SerumPreset");
  fs.mkdirSync(path.dirname(preset));
  fs.writeFileSync(preset, "x");
  const home = path.join(os.homedir(), "definitely-not-here-audial.wav");
  expect(existingFiles(["exports/bass.mid", "./exports/bass.mid", preset, path.join(ws, "missing.wav"), path.join(ws, "exports", "stems"),
    path.join(ws, "exports", "bass.mid"), "~/definitely-not-here-audial.wav", home, 42, null, "relative.wav"], ws))
    .toEqual([mid, preset]);
  expect(existingFiles(["exports/bass.mid"], null)).toEqual([]); // no set open: nothing to resolve against
  expect(existingFiles("nope", ws)).toEqual([]);
});

test("a file of another type isn't offered even if it exists", () => {
  const ws = tmpdir();
  const f = path.join(ws, "report.json");
  fs.writeFileSync(f, "{}");
  expect(existingFiles([f], ws)).toEqual([]);
});

test("a preset path on its own line, as a real Resynth reply gave it", () => {
  const p = "/Users/maya/Audial/sound2serum/2026-11-25_230933_other_5_2026-11-25_230657/-Pa1bC2dE3fG4hI5jK6l_sound2serum/other (5) [2026-11-25 230657].SerumPreset";
  const text = `Use the preset browser, or drag the file onto Serum:\n${p}\nIf you want Live to load it by name next time, save it from Serum as a .vstpreset.\nAlso in that folder:\n\nrender.wav: the preset playing your note.`;
  expect(mentionedFiles(text)).toEqual([p]);
});

test("Windows paths count too: a drive letter or ~\\, either slash, and exports\\ in the set's folder", () => {
  const p = "C:\\Users\\Ana\\Audial\\sound2serum\\run 5\\other (5).SerumPreset";
  expect(mentionedFiles(`Drag this onto Serum:\n\`${p}\`.`)).toEqual([p]);
  expect(mentionedFiles("Saved D:/Renders/mix final.wav and ~\\Audial\\pad.vital.")).toEqual(["D:/Renders/mix final.wav", "~\\Audial\\pad.vital"]);
  expect(mentionedFiles("The MIDI is exports\\bass.mid")).toEqual(["exports\\bass.mid"]);
  expect(mentionedFiles("ratio 1:2.wav-ish, a:b.mid")).toEqual([]);
});
