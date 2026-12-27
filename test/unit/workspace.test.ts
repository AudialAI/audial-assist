import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { paths } from "../../src/main/paths";
import { FENCE_MESSAGE } from "../../src/main/undo/fence";
import { chatFor, openWorkspace, saveChat, setLastAgent } from "../../src/main/workspace";
import { tmpdir } from "./helpers";

beforeEach(() => { process.env.AUDIAL_TEST_HOME = tmpdir(); });
afterEach(() => { delete process.env.AUDIAL_TEST_HOME; });

test("creates the layout once and keeps the user's PROJECT.md", () => {
  const ws = openWorkspace("a1b2c3d4e5f6", "Sunrise");
  expect(ws.dir).toBe(path.join(paths().sessions, "a1b2c3d4e5f6"));
  for (const f of ["CLAUDE.md", "AGENTS.md", "LIVE-QUIRKS.md", "PROJECT.md", "exports"]) {
    expect(fs.existsSync(path.join(ws.dir, f))).toBe(true);
  }
  expect(ws.exportsDir).toBe(path.join(ws.dir, "exports"));
  expect(fs.readFileSync(path.join(ws.dir, "PROJECT.md"), "utf8")).toContain("Sunrise");
  fs.writeFileSync(path.join(ws.dir, "PROJECT.md"), "my notes");
  openWorkspace("a1b2c3d4e5f6", "Sunrise");
  expect(fs.readFileSync(path.join(ws.dir, "PROJECT.md"), "utf8")).toBe("my notes");
});

test("a new name updates the state but keeps the folder", () => {
  const a = openWorkspace("abc", "");
  expect(a.state.name).toBe("");
  const b = openWorkspace("abc", "Sunrise");
  expect(b.dir).toBe(a.dir);
  expect(b.state.name).toBe("Sunrise");
  expect(JSON.parse(fs.readFileSync(path.join(paths().agentConfig, "abc", "state.json"), "utf8")).name).toBe("Sunrise");
});

test("chat ids round-trip per agent", () => {
  const ws = openWorkspace("abc", "S");
  expect(chatFor(ws, "claude")).toBeNull();
  saveChat(ws, "claude", "11111111-aaaa-4bbb-8ccc-000000000001");
  saveChat(ws, "codex", "01a20964-f077-7ec1-bf49-53b636356ba0");
  setLastAgent(ws, "codex");
  const again = openWorkspace("abc", "S");
  expect(chatFor(again, "claude")).toBe("11111111-aaaa-4bbb-8ccc-000000000001");
  expect(chatFor(again, "codex")).toBe("01a20964-f077-7ec1-bf49-53b636356ba0");
  expect(again.state.lastAgent).toBe("codex");
});

const read = (ws: { dir: string }, f: string) => fs.readFileSync(path.join(ws.dir, f), "utf8");
const START = "<!-- audial-assist:start";
const END = "<!-- audial-assist:end -->";

test("the app's part is marked as Audial Assist's", () => {
  const ws = openWorkspace("abc", "S");
  expect(read(ws, "CLAUDE.md").split("\n")[0])
    .toBe("<!-- audial-assist:start (Audial Assist keeps this part up to date; add your own notes below the end line) -->");
});

// Sets made before the rename have the old markers: the app's part is refreshed in place, under the new ones.
// The earlier app (if it runs again) doesn't know the new marker: it puts its own block on top of a file Audial Assist
// already marked. Every marked block, old or new, is replaced by exactly one.
test("a file both apps wrote ends with exactly one marked block, the user's notes kept", () => {
  const ws = openWorkspace("abc", "S");
  for (const f of ["CLAUDE.md", "AGENTS.md", "LIVE-QUIRKS.md"]) {
    const p = path.join(ws.dir, f);
    const mine = "My heading\n\n" + read(ws, f) + "- Always keep the drums dry\n";
    const theirs = "<!-- audial-for-live:start (Audial for Live keeps this part up to date; add your own notes below the end line) -->\n" +
      "old_tool instructions\n<!-- audial-for-live:end -->\n";
    fs.writeFileSync(p, theirs + "\n" + mine);
    openWorkspace("abc", "S");
    fs.writeFileSync(p, theirs + "\n" + read(ws, f)); // and again: it never piles up
  }
  openWorkspace("abc", "S");
  for (const f of ["CLAUDE.md", "AGENTS.md", "LIVE-QUIRKS.md"]) {
    const c = read(ws, f);
    expect(c.split(START)).toHaveLength(2);
    expect(c.split(END)).toHaveLength(2);
    expect(c).not.toMatch(/audial-for-live|old_tool/);
    expect(c).toContain("My heading");
    expect(c).toContain("- Always keep the drums dry");
  }
});

test("a file with the earlier app's markers is refreshed in place, keeping the user's notes", () => {
  const dir = path.join(paths().sessions, "abc");
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ["CLAUDE.md", "AGENTS.md", "LIVE-QUIRKS.md"]) {
    fs.writeFileSync(path.join(dir, f), "My heading\n\n<!-- audial-for-live:start (Audial for Live keeps this part up to date; add your own notes below the end line) -->\n" +
      "old_tool instructions\n<!-- audial-for-live:end -->\n- Always keep the drums dry\n");
  }
  const ws = openWorkspace("abc", "S");
  for (const f of ["CLAUDE.md", "AGENTS.md", "LIVE-QUIRKS.md"]) {
    const c = read(ws, f);
    expect(c.startsWith("My heading\n\n" + START)).toBe(true);
    expect(c).toContain("- Always keep the drums dry");
    expect(c).not.toContain("old_tool");
    expect(c).not.toMatch(/audial-for-live|Audial for Live/);
    expect(c.split(START)).toHaveLength(2);
    expect(c.split(END)).toHaveLength(2);
  }
});

test("CLAUDE.md and AGENTS.md carry the app's instructions", () => {
  const ws = openWorkspace("abc", "S");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = read(ws, f);
    for (const must of ["get_set", "bars start at 1", "live_context", "PROJECT.md", "./exports", "never delete"]) {
      expect(c.toLowerCase()).toContain(must.toLowerCase());
    }
    expect(c.split(START)).toHaveLength(2);
    expect(c.split(END)).toHaveLength(2);
  }
  // Codex and OpenCode get a [Live] line with each chat message (and none in the terminal): they ask when it's missing.
  expect(read(ws, "AGENTS.md")).toMatch(/each message may start with a \[Live\] line/i);
  expect(read(ws, "AGENTS.md")).toMatch(/if it doesn't, call `live_context` before acting/i);
  // In the terminal, live_context is also where they learn what the producer changed by hand.
  expect(read(ws, "AGENTS.md")).toContain("producer_changes");
  expect(read(ws, "CLAUDE.md")).not.toMatch(/at the start of each request/i);
});

test("the instructions carry Live's quirks, and LIVE-QUIRKS.md beside them has the details", () => {
  const ws = openWorkspace("abc", "S");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = read(ws, f).replace(/\s+/g, " ");
    expect(c).toContain("## Live quirks");
    // MP3 padding: measured per kind of file, not one number for every MP3 (2,257 for long files, 2,833 for 0.1 s hits)
    expect(c).toContain("live_time = analysis_time + 2257 / sample_rate");
    expect(c).toContain("2,833");
    expect(c).toMatch(/into Live as a gapless WAV beside it/);
    expect(c).toContain("never shift a clip's start marker to make up for MP3 padding");
    // levels are measured, not read off settings or stopped meters
    expect(c).toContain("Volume, clip gain, velocity and pan are settings, not levels");
    expect(c).toContain("Meters read while Live is stopped measure nothing");
    expect(c).toContain("say the balance is unverified");
    // failures and stop conditions
    expect(c).toContain("A failed placement is a failure");
    expect(c).toMatch(/When the user says to stop on any error .* the first tool error is the end of the job/);
    expect(c).toContain("`duplicate_track` it with `clips: false`");
    expect(c).toMatch(/after importing or un-warping a clip, set `loop_start = start_marker = 0`/i);
    expect(c).toContain("read `LIVE-QUIRKS.md`");
    expect(c).toMatch(/Live can't load a plug-in's own preset files \(`\.SerumPreset`, `\.vital`\)/);
    expect(c).toMatch(/give the preset's full path in your reply: the chat shows it as a file to drag onto the plug-in's window/);
  }
  const q = read(ws, "LIVE-QUIRKS.md").replace(/\s+/g, " ");
  for (const must of ["51.18 ms", "Clip.crop()", "start_time = 0.025057", "Post Mixer", "2,833 samples later",
    "Decoding/<file name>.wav"]) expect(q).toContain(must);
  expect(q.split(START)).toHaveLength(2);
  expect(q.split(END)).toHaveLength(2);
});

test("LIVE-QUIRKS.md is refreshed on every open, keeping the user's own notes below the end line", () => {
  const ws = openWorkspace("abc", "S");
  const p = path.join(ws.dir, "LIVE-QUIRKS.md");
  fs.writeFileSync(p, read(ws, "LIVE-QUIRKS.md").replace("51.18 ms", "OLD") + "- my own finding\n");
  openWorkspace("abc", "S");
  const q = read(ws, "LIVE-QUIRKS.md");
  expect(q).toContain("51.18 ms");
  expect(q).not.toContain("OLD");
  expect(q).toContain("- my own finding");
});

test("instructions: get_set only when needed, PROJECT.md only after changes that matter", () => {
  const ws = openWorkspace("abc", "S");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = read(ws, f).replace(/\s+/g, " ");
    expect(c).not.toContain("Start with `get_set`");
    expect(c).not.toContain("After a turn that changed the set, update `PROJECT.md`");
    expect(c).toContain("Call `get_set` when you need the set's tracks, clips or devices");
    expect(c).toMatch(/for simple global changes \(tempo, time signature, transport, the selected clip already described in the Live context\) act directly/i);
    expect(c).toContain("Don't read `PROJECT.md` for simple edits");
    expect(c).toMatch(/update it only after changes that matter later \(new or renamed tracks, sections and arrangement, key or tempo decisions, sounds chosen\), not after every small edit/i);
    expect(c).toMatch(/3–8 lines/);
  }
});

test("the user's own notes in CLAUDE.md and AGENTS.md survive the app refreshing its part", () => {
  const ws = openWorkspace("abc", "S");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const p = path.join(ws.dir, f);
    const stale = read(ws, f).replace(/get_set/g, "old_tool");
    fs.writeFileSync(p, "My heading\n\n" + stale + "\n- Always keep the drums dry\n");
  }
  openWorkspace("abc", "S");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = read(ws, f);
    expect(c.startsWith("My heading\n")).toBe(true);
    expect(c).toContain("- Always keep the drums dry");
    expect(c).toContain("get_set");
    expect(c).not.toContain("old_tool");
    expect(c.split(START)).toHaveLength(2);
  }
});

test("a file without the app's markers keeps its text, after the app's part", () => {
  const dir = path.join(paths().sessions, "abc");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), "- my own rule\n");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Working in this Ableton Live set\n\nan older copy of the app's instructions\n");
  const ws = openWorkspace("abc", "S");
  const c = read(ws, "CLAUDE.md");
  expect(c.indexOf(START)).toBe(0);
  expect(c.endsWith("- my own rule\n")).toBe(true);
  const a = read(ws, "AGENTS.md"); // the whole file was the app's, from before the markers: replaced
  expect(a).not.toContain("an older copy");
  expect(a.indexOf(START)).toBe(0);
});

test("set ids can't escape the sessions folder", () => {
  expect(() => openWorkspace("../evil", "x")).toThrow();
  expect(() => openWorkspace("", "x")).toThrow();
});

test("the set's chat state lives in the app's folder, not the set's (an agent may write there)", () => {
  const ws = openWorkspace("abc", "S");
  setLastAgent(ws, "codex");
  expect(fs.existsSync(path.join(ws.dir, ".audial", "state.json"))).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(paths().agentConfig, "abc", "state.json"), "utf8")).lastAgent).toBe("codex");
});

test("state from before the move is carried over once", () => {
  const dir = path.join(paths().sessions, "abc");
  fs.mkdirSync(path.join(dir, ".audial"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".audial", "state.json"), JSON.stringify({ setId: "abc", name: "Old", chats: { codex: "01a20964-f077-7ec1-bf49-53b636356ba0" }, lastAgent: "codex" }));
  const ws = openWorkspace("abc", "Old");
  expect(chatFor(ws, "codex")).toBe("01a20964-f077-7ec1-bf49-53b636356ba0");
  expect(ws.state.lastAgent).toBe("codex");
  expect(fs.existsSync(path.join(paths().agentConfig, "abc", "state.json"))).toBe(true);
});

test("an unknown last agent in the state is ignored", () => {
  openWorkspace("abc", "S");
  const f = path.join(paths().agentConfig, "abc", "state.json");
  fs.writeFileSync(f, JSON.stringify({ setId: "abc", name: "S", chats: {}, lastAgent: "evil --flag" }));
  expect(openWorkspace("abc", "S").state.lastAgent).toBeUndefined();
});

test("config files older builds wrote into the set's folder are removed", () => {
  const dir = path.join(paths().sessions, "abc");
  for (const f of ["opencode.json", ".opencode/plugins/audial.js", ".audial/claude-mcp.json", ".audial/claude-settings.json"]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), "{}");
  }
  fs.writeFileSync(path.join(dir, ".opencode", "plugins", "mine.js"), "// the user's own");
  openWorkspace("abc", "S");
  for (const f of ["opencode.json", ".opencode/plugins/audial.js", ".audial/claude-mcp.json", ".audial/claude-settings.json"]) {
    expect(fs.existsSync(path.join(dir, f))).toBe(false);
  }
  expect(fs.existsSync(path.join(dir, ".opencode", "plugins", "mine.js"))).toBe(true); // not the app's: left alone
});

test("the instructions point at align_midi_to_audio and say never to nudge notes by hand", () => {
  const ws = openWorkspace("align1", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8");
    expect(c).toContain("`align_midi_to_audio`");
    expect(c).toMatch(/never nudge notes by hand/i);
    expect(c).toMatch(/never adds or removes notes/i);
  }
});

test("the instructions have a Vocal to Vocal recipe: export the clip, ask for consent, convert, import where the clip starts", () => {
  const ws = openWorkspace("vox1", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8").replace(/\s+/g, " ");
    expect(c).toContain("(Vocal to Vocal:");
    const recipe = c.slice(c.indexOf("(Vocal to Vocal:"));
    const steps = ["`export_clip_audio`", "`vox2vox`", "`import_audio`"].map((t) => recipe.indexOf(t));
    expect(steps.every((i) => i >= 0)).toBe(true);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    // The output keeps the recording's length and start, so it goes where the clip starts, on a track of its own.
    expect(recipe).toContain('"<clip> (Vocal to Vocal)"');
    expect(recipe).toMatch(/at the clip's position/);
    // The user confirms the voice before anything is sent, in the same words as every Audial surface.
    expect(recipe).toContain('"This is my voice, or I have permission from the person whose voice it is."');
    expect(recipe.indexOf("This is my voice")).toBeLessThan(recipe.indexOf("`consent: true`"));
    expect(recipe).toMatch(/never assume it/i);
    // A clip with music: separate it, and import both results.
    expect(recipe).toContain("`separate: true`");
    expect(recipe).toContain("`vox.wav`");
    expect(recipe).toContain("`mix.wav`");
  }
});

test("the instructions carry the vocals-over-a-beat recipe", () => {
  const ws = openWorkspace("vocals1", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8").replace(/\s+/g, " ");
    expect(c).toContain("**Vocals over a beat.**");
    const recipe = c.slice(c.indexOf("**Vocals over a beat.**"), c.indexOf("- Upload only the files the user names"));
    const steps = ["`export_clip_audio`", "`export_audio`", "`add_vocals`", "`like_clip`"].map((t) => recipe.indexOf(t));
    expect(steps.every((i) => i >= 0)).toBe(true);
    expect(recipe).toContain('"<clip> (Vocals)"');
    expect(recipe).toContain("costs 4 credits");
    expect(recipe).toContain("Never move, replace or re-warp the beat");
  }
});

test("vocals over a beat: like_clip only for an untransposed export from the file's first second; otherwise a bounce, placed at its bars", () => {
  const ws = openWorkspace("vocals3", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8").replace(/\s+/g, " ");
    const recipe = c.slice(c.indexOf("**Vocals over a beat.**"), c.indexOf("- Upload only the files the user names"));
    // The clip's export says where in its file it starts: only from second 0 does the vocal share the file's timeline
    // (an MP3 reports about -0.05 s), and only an untransposed clip's file is in the key the user hears.
    expect(recipe).toMatch(/`seconds_in_file`[^.]*starts within 0\.1 s of 0/);
    expect(recipe).toMatch(/`pitch_coarse` is 0/);
    expect(recipe).toMatch(/`like_clip` only when you kept the clip export/);
    // A beat only in Session View can't be exported: the user places it in the arrangement first.
    expect(recipe).toMatch(/only in Session View[^.]*arrangement first/);
    // The note a kept export can raise about the clip's file length is expected, not passed on.
    expect(recipe).toMatch(/may not line up[^.]*:[^.]*expected/);
    // Otherwise (trimmed, split, a few bars, a pickup): bounce the master over the beat's bars, and place the vocal there.
    expect(recipe).toMatch(/`export_audio`.{0,40}\(the master: leave out `tracks`/);
    expect(recipe).not.toContain("`tap: post_fx`");
    expect(recipe).toMatch(/`import_audio`[^.]*`bar`[^.]*`start_bar`[^.]*`end_bar`/);
    // The beat's bounds, and a short or looping clip bounced as long as the section the user wants.
    // The API refuses a beat of 30 s or less.
    expect(recipe).toContain("longer than 30 s and at most 6 min");
    expect(recipe).not.toMatch(/at least 30 s|30 s to 6 min/);
    expect(recipe).toMatch(/short or looping clip.{0,80}`export_audio`.{0,80}longer than 30 s/);
    // Lossless results: no decode offsets when they go into Live.
    expect(recipe).toContain('`audio_format: "wav"`');
    // Only the vocal alone goes in.
    expect(recipe).toContain("`_vocals`");
  }
});

test("vocals over a beat promises no re-render the assistant can't do", () => {
  const ws = openWorkspace("vocals4", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8").replace(/\s+/g, " ");
    const recipe = c.slice(c.indexOf("**Vocals over a beat.**"), c.indexOf("- Upload only the files the user names"));
    expect(recipe).not.toMatch(/free re-render/i);
    expect(recipe).toMatch(/own track/);
    expect(recipe).toMatch(/re-rendered[^.]*audialmusic\.ai/);
  }
  const notes = fs.readFileSync(path.join(__dirname, "../../release-notes/0.1.5.md"), "utf8").replace(/\s+/g, " ");
  expect(notes).not.toMatch(/free re-render/i);
  expect(notes).toMatch(/re-render[^.]*audialmusic\.ai/);
});

test("the instructions hold the mashup ask and import_audio's project", () => {
  const ws = openWorkspace("mashup1", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8").replace(/\s+/g, " ");
    expect(c).toContain("**Mashups.**");
    const recipe = c.slice(c.indexOf("**Mashups.**"), c.indexOf("- Upload only the files the user names"));
    // Asked once, before anything runs, unless the user said how they want it; with which song gives the beat.
    expect(recipe).toMatch(/hasn't said how they want it, ask first, in one short message \(with which song gives the beat/);
    expect(recipe).toContain(
      "\"Do you want it built in your Live set (both songs on new tracks, warped to <beat song>'s tempo, with its " +
      'sections as locators), or just the audio files?"');
    // In the set: the mashup as a Live project, then that project brought into the open set.
    const steps = ["`ableton_project: true`", "`import_audio` with `project: <the result's .als>`"].map((t) => recipe.indexOf(t));
    expect(steps.every((i) => i >= 0)).toBe(true);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(recipe).toContain("the tempo change (from → to) and the locators");
    // Just the files: no project and no import. Live not connected: no question, and the project's path to open.
    expect(recipe).toContain("Just the files: `mashup` without the project; give the files; don't import.");
    expect(recipe).toContain(
      "Live not connected: don't ask; `ableton_project: true`; give the files and the project's path to open.");
    expect(recipe).not.toContain("import_project");
  }
});

test("the instructions no longer say Live has nothing for vocals over a beat", () => {
  const ws = openWorkspace("vocals2", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8").replace(/\s+/g, " ");
        expect(c).toContain("Live has nothing for splitting stems, changing a voice, vocals from text, music from text, mashups");
    expect(c).toMatch(/vocals over a beat[^.]*`add_vocals`/);
    expect(c).toContain("Add Vocals");
  }
});

test("the instructions carry the fence, the files tool, and that every change can be undone", () => {
  const ws = openWorkspace("undo1", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8").replace(/\s+/g, " ");
    expect(c).toContain(FENCE_MESSAGE);
    expect(c).toMatch(/the files tool \(`files`\) saves \(copies\), moves, renames or removes/i);
    expect(c).toContain("Every change you make can be undone from Assist's History. Some things can't be undone exactly, so those tools refuse and say why: pass that on.");
    expect(c).toContain("won't remove or replace the open Live set");
  }
});

test("the instructions say deleted tracks and devices are kept, and what's refused while Assist records", () => {
  const ws = openWorkspace("undo2", "");
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const c = fs.readFileSync(path.join(ws.dir, f), "utf8").replace(/\s+/g, " ");
    // Kept, not deleted: muted or switched off, listed apart, and the user removes them for good from Assist.
    expect(c).toContain("A track you delete is kept, muted, and a device you delete is kept, switched off");
    expect(c).toContain("the user can remove them for good from Assist");
    expect(c).toMatch(/`get_set` lists kept tracks apart, under `kept`/);
    // Refused while Assist records: what Assist can't put back exactly, and the user can do it in Live.
    for (const what of ["a clip with automation or warping", "an instrument over another", "automation a clip already has",
      "Simpler", "the Looper", "a rack variation", "`dev.exec`"]) expect(c).toContain(what);
    expect(c).toContain("the user can do it in Live");
  }
});
