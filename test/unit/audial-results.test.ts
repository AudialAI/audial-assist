import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test } from "vitest";
import { ChatSession } from "../../src/main/chat/session";
import type { ChatAdapter } from "../../src/main/chat/adapter";
import { mcpServers } from "../../src/main/mcp/servers";
import { AudialRuns, listResultFolders, namedRunFolders, recordNewResults, RESULTS_NOT_RECORDED, resultsRoot, withResults } from "../../src/main/undo/results";
import type { WorkSteps } from "../../src/main/undo/steps";
import { UndoStore } from "../../src/main/undo/store";
import { Undoer } from "../../src/main/undo/undoer";
import { History } from "../../src/renderer/session/History";
import type { ChatEvent } from "../../src/shared/chat";
import type { LaunchSpec } from "../../src/shared/types";
import { tmpdir } from "./helpers";

const MASHUP_RUN = "2026-12-26_144436_Night_Drive_-_Artist_A_x_Artist_B";

let home: string;
let root: string;
let store: UndoStore;

beforeEach(() => {
  home = process.env.AUDIAL_TEST_HOME = tmpdir();
  root = path.join(home, "Audial");
  store = new UndoStore(path.join(tmpdir(), "undo"));
});

/** A run folder as audial-mcp lays one out: <root>/<tool>/<stamp>_<slug>/<execution id>_<tool>/<files>. */
function run(tool: string, name: string, files: Record<string, string> = { "out.wav": "audio" }): string {
  const dir = path.join(root, tool, name);
  for (const [f, bytes] of Object.entries(files)) {
    const p = path.join(dir, `x1_${tool}`, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, bytes);
  }
  return dir;
}

const undoer = () => new Undoer(store, null, () => {});

test("the results folder is the Audial server's: $AUDIAL_RESULTS_DIR, else ~/Audial", () => {
  // As this platform writes them (on Windows a rooted path is on the current drive, with backslashes).
  const abs = (p: string) => path.resolve(p);
  const h = abs("/Users/p");
  expect(resultsRoot({}, h)).toBe(abs("/Users/p/Audial"));
  expect(resultsRoot({ AUDIAL_RESULTS_DIR: "" }, h)).toBe(abs("/Users/p/Audial"));
  expect(resultsRoot({ AUDIAL_RESULTS_DIR: "~/Music/Results" }, h)).toBe(abs("/Users/p/Music/Results"));
  expect(resultsRoot({ AUDIAL_RESULTS_DIR: "$DISK/Audial", DISK: "/Volumes/Big" }, h)).toBe(abs("/Volumes/Big/Audial"));
  expect(resultsRoot({ AUDIAL_RESULTS_DIR: "/Volumes/Big/R" }, h)).toBe(abs("/Volumes/Big/R"));
  // Under a test home, never the real one.
  expect(resultsRoot({})).toBe(path.join(home, "Audial"));
  // The server is told the same folder, so it downloads where Assist looks (Codex starts servers with a cleared environment).
  expect(mcpServers("/tmp/h.sock", "0.1.0", undefined, {}, undefined, "/Volumes/Big/R").audial.env.AUDIAL_RESULTS_DIR).toBe("/Volumes/Big/R");
  expect(mcpServers("/tmp/h.sock", "0.1.0").audial.env).not.toHaveProperty("AUDIAL_RESULTS_DIR");
});

test("the result folders are two levels down: <tool>/<run>", () => {
  expect(listResultFolders(root)).toEqual(new Set()); // nothing downloaded yet
  const a = run("stem_split", "2026-12-01_120000_Song");
  const b = run("mashup", MASHUP_RUN);
  fs.writeFileSync(path.join(root, "notes.txt"), "a file, not a tool's folder");
  fs.writeFileSync(path.join(root, "mashup", ".DS_Store"), "");
  fs.mkdirSync(path.join(root, ".hidden", "run"), { recursive: true });
  expect(listResultFolders(root)).toEqual(new Set([a, b]));
});

test("a new run folder is recorded and marked as using credits", () => {
  run("stem_split", "2026-12-01_120000_Song");
  const before = listResultFolders(root);
  const dir = run("mashup", MASHUP_RUN, { "mashup.wav": "mix", "mashup_vocal.wav": "vox" });
  const rec = recordNewResults(store, before, { root, source: "claude", turn: "t1" })!;
  expect(rec).not.toBeNull();
  expect(rec.irreversible).toEqual(["credits"]);
  expect(rec.title).toBe("Mashup Maker results: Night Drive – Artist A x Artist B");
  expect(rec.tool).toBe("mashup");
  expect([rec.source, rec.turn, rec.status]).toEqual(["claude", "t1", "done"]);
  expect(rec.files.map((f) => f.path)).toEqual([dir]);
  expect(rec.files[0].before).toEqual({ exists: false });
  expect(rec.files[0].after).toMatchObject({ exists: true, dir: true });
  expect(store.list().map((r) => r.id)).toEqual([rec.id]);
  // History says the credits don't come back.
  expect(undoer().entries()[0].irreversible).toEqual(["credits"]);
  const row = renderToStaticMarkup(createElement(History, { entries: undoer().entries(), turns: [] })).replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;/g, "'");
  expect(row).toContain("Mashup Maker results: Night Drive – Artist A x Artist B");
  expect(row).toContain("Undo can't take back: credits");
});

test("undo moves the run folder into history", async () => {
  const before = listResultFolders(root);
  const dir = run("mashup", MASHUP_RUN, { "mashup.wav": "mix" });
  const rec = recordNewResults(store, before, { root, source: "codex", turn: null })!;
  const r = await undoer().undo(rec.id);
  expect(r.ok).toBe(true);
  expect(fs.existsSync(dir)).toBe(false);
  // Its bytes are in the history, not deleted: Redo puts the folder back.
  const undo = store.list().find((x) => x.undoOf === rec.id)!;
  const kept = store.copyPath(undo.files[0].before.copy);
  expect(fs.readFileSync(path.join(kept, "x1_mashup", "mashup.wav"), "utf8")).toBe("mix");
  expect((await undoer().undo(undo.id)).ok).toBe(true);
  expect(fs.readFileSync(path.join(dir, "x1_mashup", "mashup.wav"), "utf8")).toBe("mix");
});

test("a run folder whose files changed since asks before it goes", async () => {
  const before = listResultFolders(root);
  const dir = run("stem_split", "2026-12-26_150000_Song");
  const rec = recordNewResults(store, before, { root, source: "claude" })!;
  fs.writeFileSync(path.join(dir, "x1_stem_split", "vocals.wav"), "the producer's edit");
  fs.writeFileSync(path.join(dir, ".DS_Store"), "Finder's"); // Finder's own file isn't a change
  const r = await undoer().undo(rec.id);
  expect(r).toEqual({ ok: false, conflicts: [{ kind: "file", what: dir, why: "files in it changed since" }] });
  expect(fs.existsSync(path.join(dir, "x1_stem_split", "vocals.wav"))).toBe(true);
  expect((await undoer().undo(rec.id, true)).ok).toBe(true); // Undo anyway: into history too
  expect(fs.existsSync(dir)).toBe(false);
});

test("folders that were already there are left alone", () => {
  const old = run("stem_split", "2026-12-01_120000_Song");
  const before = listResultFolders(root);
  fs.writeFileSync(path.join(old, "x1_stem_split", "more.wav"), "a later file in an old run");
  fs.writeFileSync(path.join(root, "stem_split", "loose.wav"), "a file beside the runs");
  expect(recordNewResults(store, before, { root, source: "claude" })).toBeNull();
  expect(store.list()).toEqual([]);
  // A new one beside them is recorded alone.
  const fresh = run("stem_split", "2026-12-26_150000_Other_Song");
  expect(recordNewResults(store, before, { root, source: "claude" })!.files.map((f) => f.path)).toEqual([fresh]);
});

test("the title names the tool as Audial's site does and the run, or how many runs", () => {
  const title = (...folders: [string, string][]) => {
    const before = listResultFolders(root);
    for (const [tool, name] of folders) run(tool, name);
    return recordNewResults(store, before, { root, source: "claude" })!.title;
  };
  expect(title(["stem_split", "2026-12-26_150000_Song_A"], ["stem_split", "2026-12-26_150100_Song_B"])).toBe("AI Stem Splitter results: Song A and 1 more");
  expect(title(["add_vocals", "2026-12-26_151000_Beat"], ["mashup", MASHUP_RUN])).toBe("Audial results: Add Vocals, Mashup Maker");
  expect(title(["text2vox", "2026-12-26_152000_Hook"])).toBe("Text to Vocal results: Hook");
  expect(title(["tag_audio", "2026-12-26_152100_Song"])).toBe("Music tagging results: Song");
  // A name with no letters Audial keeps (all non-ASCII) slugs to "job", or "x" for a mashup: the run's date and time.
  expect(title(["sound2vital", "2026-12-26_153000_job"])).toBe("Vital Preset Generator results: Dec 26, 15:30");
  expect(title(["mashup", "2026-12-26_153100_x"])).toBe("Mashup Maker results: Dec 26, 15:31");
});

class FakeAdapter extends EventEmitter implements ChatAdapter {
  async start() { this.emit("event", { type: "ready", model: "m1" } satisfies ChatEvent); }
  send() {} interrupt() {} answer() {} async models() { return []; } async setModel() {}
  async setSpeed() { return "applied" as const; } async reconnectTools() { return "done" as const; } async kill() {}
  say(e: ChatEvent) { this.emit("event", e); }
}
const spec: LaunchSpec = { file: "x", args: [], env: {}, cwd: "/", files: [], chat: { resumeId: null, title: "t" } };

async function chat(agent: "claude" | "codex" | "opencode" = "claude", gate?: ConstructorParameters<typeof ChatSession>[0]["gate"]) {
  let changed = 0;
  const runs = new AudialRuns({ root: () => root, store, changed: () => changed++ });
  const adapter = new FakeAdapter();
  const session = new ChatSession({ agent, adapter, logFile: path.join(tmpdir(), "chat.json"), now: () => 1000, results: runs, gate });
  await session.start(spec, {});
  return { adapter, session, changed: () => changed };
}
/** What an Audial job's call returns (audial-mcp 0.14.0's JobResult, as its text): the folder it made and its files. */
const result = (dir: string) => JSON.stringify({ tool: path.basename(path.dirname(dir)), execution_id: "x1", output_dir: dir,
  files: [{ name: "out.wav", path: path.join(dir, "x1", "out.wav"), size_bytes: 5 }], metadata: {}, summary: "done" }, null, 2);
/** A tool call that does `act` while it runs; its result names the folder `act` returns, if any. */
const call = (a: FakeAdapter, id: string, name: string, act?: () => string | void) => {
  a.say({ type: "tool", id, name, status: "running" });
  const dir = act?.();
  a.say({ type: "tool", id, status: "done", output: dir ? result(dir) : "" });
};
const pathsOf = () => store.list().map((r) => r.files.map((f) => f.path).sort()).sort();

test("in the chat, what each Audial call downloads becomes one action of that turn", async () => {
  const { adapter, session, changed } = await chat();
  run("stem_split", "2026-12-01_120000_Before_the_chat");
  session.send("make a mashup", []);
  const turn = session.state.items[0].id;
  // Made outside the call (another app's Audial run, or the assistant's own command): not this call's.
  run("stem_split", "2026-12-26_140000_Elsewhere");
  call(adapter, "m1", "mcp__audial__mashup", () => run("mashup", MASHUP_RUN));
  call(adapter, "b1", "Bash", () => run("stem_split", "2026-12-26_141000_From_a_command"));
  call(adapter, "l1", "mcp__audial-live__set_tempo", () => run("stem_split", "2026-12-26_142000_During_Live"));
  const recs = store.list();
  expect(recs.map((r) => r.title)).toEqual(["Mashup Maker results: Night Drive – Artist A x Artist B"]);
  expect(recs[0]).toMatchObject({ source: "claude", turn, irreversible: ["credits"] });
  expect(changed()).toBe(1); // History is told
  adapter.say({ type: "turn-end", stopped: false });
  expect(store.list()).toHaveLength(1);
});

test("OpenCode's and Codex's names for Audial's tools are Audial's too; Codex may ask before the call shows", async () => {
  const oc = await chat("opencode");
  oc.session.send("split it", []);
  call(oc.adapter, "o1", "audial_stem_split", () => run("stem_split", "2026-12-26_150000_Song"));
  expect(store.list().map((r) => [r.source, r.title])).toEqual([["opencode", "AI Stem Splitter results: Song"]]);

  const cx = await chat("codex");
  cx.session.send("add vocals", []);
  // The job starts as soon as it's allowed: its folder may be there before the call's first event.
  cx.adapter.say({ type: "permission", id: "codex-1", title: "Allow: Add vocals", detail: "", canAlways: true, tool: "audial/add_vocals" });
  run("add_vocals", "2026-12-26_151000_Beat");
  call(cx.adapter, "c1", "mcp__audial__add_vocals");
  expect(store.list().map((r) => r.title)).toContain("Add Vocals results: Beat");
});

test("two Audial calls at once: each records the folder its result names, even while the other still downloads", async () => {
  const { adapter, session } = await chat();
  session.send("split both", []);
  adapter.say({ type: "tool", id: "a", name: "mcp__audial__stem_split", status: "running" });
  adapter.say({ type: "tool", id: "b", name: "mcp__audial__stem_split", status: "running" });
  // The server makes each job's folder as it starts. A finishes while B is still downloading.
  const a = run("stem_split", "2026-12-26_150000_A", { "vocals.wav": "a", "drums.wav": "a" });
  const b = run("stem_split", "2026-12-26_150001_B", { "vocals.wav": "half" });
  adapter.say({ type: "tool", id: "a", status: "done", output: result(a) });
  expect(pathsOf()).toEqual([[a]]); // none of B's
  fs.writeFileSync(path.join(b, "x1_stem_split", "drums.wav"), "the rest");
  adapter.say({ type: "tool", id: "b", status: "done", output: result(b) });
  expect(pathsOf()).toEqual([[a], [b]]);
  // B's record holds its whole tree: its Undo doesn't ask.
  const recB = store.list().find((r) => r.files[0].path === b)!;
  expect(await undoer().undo(recB.id)).toMatchObject({ ok: true });
  expect(fs.existsSync(b)).toBe(false);
});

test("a call whose result names no folder takes only new ones of its own tool that no other open call could own", async () => {
  const { adapter, session } = await chat();
  session.send("split and mash", []);
  for (const [id, tool] of [["a", "stem_split"], ["b", "stem_split"], ["m", "mashup"]]) {
    adapter.say({ type: "tool", id, name: `mcp__audial__${tool}`, status: "running" });
  }
  const a = run("stem_split", "2026-12-26_150000_A");
  const b = run("stem_split", "2026-12-26_150001_B");
  const m = run("mashup", MASHUP_RUN);
  // A fails, its result naming nothing: B is still open and could own either folder, so A takes none.
  adapter.say({ type: "tool", id: "a", status: "error", output: "Error: the job failed" });
  expect(store.list()).toEqual([]);
  // The mashup names nothing either: only its own tool's new folder is its.
  adapter.say({ type: "tool", id: "m", status: "done", output: "" });
  expect(pathsOf()).toEqual([[m]]);
  // The last stem_split call open, naming nothing, takes what's left of its tool.
  adapter.say({ type: "tool", id: "b", status: "done", output: "" });
  expect(pathsOf()).toEqual([[m], [a, b]]);
});

test("allowed without asking, a call whose folder is made before its first event is still recorded", async () => {
  const { adapter, session } = await chat("codex");
  session.send("split it", []);
  // Always allowed: no ask comes, and the job's folder is there before the call's first event reaches the app.
  const named = run("stem_split", "2026-12-26_150000_Song");
  adapter.say({ type: "tool", id: "c1", name: "mcp__audial__stem_split", status: "running" });
  adapter.say({ type: "tool", id: "c1", status: "done", output: result(named) });
  const unnamed = run("stem_split", "2026-12-26_150100_Other");
  adapter.say({ type: "tool", id: "c2", name: "mcp__audial__stem_split", status: "running" });
  adapter.say({ type: "tool", id: "c2", status: "done", output: "" }); // the turn's start is its baseline
  expect(pathsOf()).toEqual([[named], [unnamed]]);
});

test("an ask that's turned down leaves nothing behind for the next call", async () => {
  const gate = (tool: string | undefined) => (tool === "audial/mashup" ? { do: "deny" as const, message: "Not run." } : { do: "pass" as const });
  const { adapter, session } = await chat("codex", gate);
  session.send("mash them", []);
  adapter.say({ type: "permission", id: "codex-1", title: "Allow: Mashup", detail: "", canAlways: true, tool: "audial/mashup" });
  const elsewhere = run("mashup", "2026-12-26_150000_Made_elsewhere"); // not by Assist's call
  call(adapter, "c1", "mcp__audial__mashup", () => run("mashup", "2026-12-26_150100_Mine"));
  expect(pathsOf()).toEqual([[path.join(root, "mashup", "2026-12-26_150100_Mine")]]);
  expect(store.list().some((r) => r.files.some((f) => f.path === elsewhere))).toBe(false);
});

test("a result names its folder by where it really is, or through a linked results folder", () => {
  fs.mkdirSync(path.join(home, "Disk", "Audial"), { recursive: true });
  // Where it really is, as the server names its files (Python's resolve: on Windows the long names, not RUNNER~1).
  const real = fs.realpathSync.native(path.join(home, "Disk", "Audial"));
  const linked = path.join(home, "Linked");
  fs.symlinkSync(real, linked);
  const dir = path.join(linked, "stem_split", "2026-12-26_150000_Song");
  expect(namedRunFolders(result(dir), linked)).toEqual(new Set([dir]));
  const files = JSON.stringify({ files: [{ path: path.join(real, "stem_split", "2026-12-26_150000_Song", "x1", "a.wav") }] });
  expect(namedRunFolders(files, linked)).toEqual(new Set([dir]));
  expect(namedRunFolders(JSON.stringify({ output_dir: "/elsewhere/stem_split/run" }), linked)).toEqual(new Set());
  expect(namedRunFolders(`${result(dir).slice(0, 200)}…`, linked)).toEqual(new Set([dir])); // a clipped result still names it
});

test("a call still running when the reply is stopped is recorded with what it made so far", async () => {
  const { adapter, session } = await chat();
  session.send("split it", []);
  adapter.say({ type: "tool", id: "s1", name: "mcp__audial__stem_split", status: "running" });
  run("stem_split", "2026-12-26_150000_Song");
  adapter.say({ type: "turn-end", stopped: true });
  expect(store.list().map((r) => r.title)).toEqual(["AI Stem Splitter results: Song"]);
});

test("results that can't be recorded say so in the chat", async () => {
  const runs = { root: () => root, list: () => new Set<string>(), record: () => false };
  const adapter = new FakeAdapter();
  const session = new ChatSession({ agent: "claude", adapter, logFile: path.join(tmpdir(), "chat.json"), results: runs });
  await session.start(spec, {});
  session.send("split it", []);
  call(adapter, "s1", "mcp__audial__stem_split", () => run("stem_split", "2026-12-26_150000_Song"));
  const errors = session.state.items.flatMap((i) => i.parts).filter((p) => p.kind === "error");
  expect(errors).toEqual([expect.objectContaining({ text: RESULTS_NOT_RECORDED })]);
});

/** The terminal view's steps (the work folder's), recording nothing themselves. */
const noSteps = (): WorkSteps & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, begin: () => { calls.push("begin"); return true; }, settle: () => true, end: () => { calls.push("end"); return true; } };
};

test("in the terminal, what a turn's Audial runs download is one action, listed at its start and recorded at its end", () => {
  const steps = noSteps();
  const notices: string[] = [];
  const t = withResults(steps, new AudialRuns({ root: () => root, store }), (n) => notices.push(n));
  run("stem_split", "2026-12-01_120000_Before");
  const meta = { source: "claude" as const, tool: "terminal", title: "Changes made in the terminal", turn: "turn-1" };
  expect(t.begin(meta)).toBe(true);
  run("stem_split", "2026-12-26_150000_A");
  run("mashup", MASHUP_RUN);
  expect(t.end()).toBe(true);
  expect(steps.calls).toEqual(["begin", "end"]); // the work folder's steps still run
  const recs = store.list();
  expect(recs).toHaveLength(1);
  expect(recs[0]).toMatchObject({ source: "claude", turn: "turn-1", irreversible: ["credits"], title: "Audial results: Mashup Maker, AI Stem Splitter" });
  expect(recs[0].files).toHaveLength(2);
  // After the turn's end, nothing more is the assistant's.
  run("stem_split", "2026-12-26_160000_After");
  expect(t.end()).toBe(true);
  expect(store.list()).toHaveLength(1);
  // A turn never ended (Esc) is recorded when the next begins, as it began.
  t.begin({ ...meta, turn: "turn-2" });
  run("stem_split", "2026-12-26_170000_C");
  t.begin({ ...meta, turn: "turn-3" });
  expect(store.list().find((r) => r.turn === "turn-2")?.title).toBe("AI Stem Splitter results: C");
  t.end();
  expect(store.list()).toHaveLength(2);
  expect(notices).toEqual([]);
});

test("in the terminal, results that can't be recorded say so once, and don't hide the work folder's own result", () => {
  const notices: string[] = [];
  const failing = { root: () => root, list: () => new Set<string>(), record: () => false };
  const t = withResults(noSteps(), failing, (n) => notices.push(n));
  const meta = { source: "codex" as const, tool: "terminal", title: "Changes made in the terminal", turn: "t" };
  t.begin(meta);
  expect(t.end()).toBe(true);
  expect(notices).toEqual([RESULTS_NOT_RECORDED]);
});
