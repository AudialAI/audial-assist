import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileConflicts, undoFiles } from "../../src/main/undo/files";
import { type ActionRecord, UndoStore } from "../../src/main/undo/store";
import { WorkFolder } from "../../src/main/undo/workfolder";
import { FolderSteps, isAssistTool, stepTitle } from "../../src/main/undo/steps";
import { Undoer } from "../../src/main/undo/undoer";
import { tmpdir, WIN } from "./helpers";

let top: string, work: string, store: UndoStore, wf: WorkFolder;
const meta = { source: "claude" as const, tool: "Bash", title: "Ran a command", turn: "t1" };
const undo = (rec: ActionRecord) => {
  const u: ActionRecord = { v: 1, id: store.newId(), at: Date.now(), status: "done", source: rec.source, tool: "undo", title: "Undo", files: [], live: [] };
  undoFiles(store, rec, u);
};
const write = (rel: string, s: string) => { const p = path.join(work, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); return p; };

beforeEach(() => {
  process.env.AUDIAL_TEST_HOME = tmpdir();
  top = tmpdir();
  work = path.join(top, "work");
  fs.mkdirSync(work);
  store = new UndoStore(path.join(top, "undo"));
  wf = new WorkFolder([work], store, path.join(top, "base"));
});
afterEach(() => fs.rmSync(top, { recursive: true, force: true }));

describe("WorkFolder", () => {
  it("records an overwritten file with its old copy", () => {
    const p = write("a.txt", "old");
    wf.baseline();
    fs.writeFileSync(p, "newer!");
    const rec = wf.settle(meta)!;
    expect(rec).toMatchObject({ v: 1, status: "done", source: meta.source, tool: "Bash", title: "Ran a command", turn: "t1", live: [] });
    expect(Number.isInteger(rec.at)).toBe(true);
    expect(store.get(rec.id)).toEqual(rec);
    expect(rec.files).toHaveLength(1);
    expect(rec.files[0].path).toBe(p);
    expect(rec.files[0].before.exists).toBe(true);
    expect(fs.readFileSync(store.copyPath(rec.files[0].before.copy), "utf8")).toBe("old");
    expect(rec.files[0].after).toMatchObject({ exists: true, size: 6 });
    // The undoer takes it as is.
    expect(fileConflicts(rec)).toEqual([]);
    undo(rec);
    expect(fs.readFileSync(p, "utf8")).toBe("old");
  });
  it("records a created file", () => {
    wf.baseline();
    const p = write("sub/new.txt", "hi");
    const rec = wf.settle(meta)!;
    expect(rec.files).toHaveLength(1);
    expect(rec.files[0].path).toBe(p);
    expect(rec.files[0].before).toEqual({ exists: false });
    expect(rec.files[0].after.exists).toBe(true);
    undo(rec);
    expect(fs.existsSync(p)).toBe(false);
  });
  it("records a removed file", () => {
    const p = write("gone.txt", "bye");
    wf.baseline();
    fs.rmSync(p);
    const rec = wf.settle(meta)!;
    expect(rec.files[0].after).toEqual({ exists: false });
    expect(fs.readFileSync(store.copyPath(rec.files[0].before.copy), "utf8")).toBe("bye");
    undo(rec);
    expect(fs.readFileSync(p, "utf8")).toBe("bye");
  });
  it("nothing changed gives null", () => {
    write("a.txt", "x");
    wf.baseline();
    expect(wf.settle(meta)).toBeNull();
    expect(store.list()).toEqual([]);
  });
  it("ignores .DS_Store and .asd files", () => {
    wf.baseline();
    write(".DS_Store", "x");
    write("clip.wav.asd", "x");
    expect(wf.settle(meta)).toBeNull();
  });
  it("skips paths already recorded", () => {
    const a = write("a.txt", "1");
    const b = write("b.txt", "1");
    wf.baseline();
    fs.writeFileSync(a, "22");
    fs.writeFileSync(b, "22");
    const rec = wf.settle({ ...meta, skip: new Set([a]) })!;
    expect(rec.files.map((f) => f.path)).toEqual([b]);
    // the skipped path is not blamed on a later tool
    expect(wf.settle(meta)).toBeNull();
  });
  it("two settles record separately", () => {
    const a = write("a.txt", "1");
    wf.baseline();
    fs.writeFileSync(a, "22");
    const r1 = wf.settle(meta)!;
    expect(wf.settle(meta)).toBeNull();
    fs.writeFileSync(a, "333");
    const r2 = wf.settle(meta)!;
    expect(r2.id).not.toBe(r1.id);
    expect(fs.readFileSync(store.copyPath(r2.files[0].before.copy), "utf8")).toBe("22");
    expect(fs.readFileSync(store.copyPath(r1.files[0].before.copy), "utf8")).toBe("1");
  });
  it("a file written with the same bytes is not a change", () => {
    const a = write("a.txt", "same");
    wf.baseline();
    fs.writeFileSync(a, "same");
    expect(wf.settle(meta)).toBeNull();
  });
  // Windows has no copy-on-write clone here (cp -c): the baseline copies each file, and its runners scan each new one.
  const limit = WIN ? 30_000 : 3000;
  it(`2,000 files baseline and settle in under ${limit / 1000} s`, WIN ? { timeout: 90_000 } : {}, () => {
    for (let i = 0; i < 2000; i++) write(`d${i % 20}/f${i}.txt`, `file ${i}`);
    const t0 = Date.now();
    wf.baseline();
    write("d1/new.txt", "n");
    fs.writeFileSync(path.join(work, "d2/f2.txt"), "changed!");
    const rec = wf.settle(meta)!;
    const ms = Date.now() - t0;
    console.log(`2,000-file baseline+settle: ${ms} ms`);
    expect(rec.files).toHaveLength(2);
    expect(ms).toBeLessThan(limit);
  });

  it("a link to an outside folder is recorded as a link, without walking what it points at", () => {
    const outside = path.join(top, "outside");
    fs.mkdirSync(path.join(outside, "locked"), { recursive: true });
    fs.writeFileSync(path.join(outside, "locked", "x"), "x");
    fs.chmodSync(path.join(outside, "locked"), 0o000);
    try {
      wf.baseline();
      const lnk = path.join(work, "lnk");
      fs.symlinkSync(outside, lnk);
      const rec = wf.settle(meta)!;
      expect(rec.files).toHaveLength(1);
      expect(rec.files[0]).toMatchObject({ path: lnk, before: { exists: false }, after: { exists: true, link: true } });
      expect(rec.files[0].after.dir).toBeUndefined();
      expect(wf.settle(meta)).toBeNull();
      // re-pointing it keeps the old link, and undo puts it back as a link with the same target
      fs.rmSync(lnk);
      fs.symlinkSync("relative-target", lnk);
      const r2 = wf.settle(meta)!;
      expect(fileConflicts(r2)).toEqual([]);
      undo(r2);
      expect(fs.lstatSync(lnk).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(lnk)).toBe(outside);
      undo(rec);
      expect(fs.existsSync(lnk)).toBe(false);
      expect(fs.readdirSync(outside)).toEqual(["locked"]);
    } finally {
      fs.chmodSync(path.join(outside, "locked"), 0o755);
    }
  });
  it("a relative link in the baseline is kept as it was", () => {
    const lnk = path.join(work, "rel");
    const target = path.join("..", "somewhere", "else"); // as this platform writes it (Windows stores a link's target with backslashes)
    fs.symlinkSync(target, lnk);
    wf.baseline();
    fs.rmSync(lnk);
    const rec = wf.settle(meta)!;
    expect(rec.files[0].before).toMatchObject({ exists: true, link: true });
    undo(rec);
    expect(fs.readlinkSync(lnk)).toBe(target);
  });
  it("a folder replaced by a file is one record, then nothing", () => {
    write("d/x.txt", "inside");
    wf.baseline();
    fs.rmSync(path.join(work, "d"), { recursive: true });
    fs.writeFileSync(path.join(work, "d"), "now a file");
    const rec = wf.settle(meta)!;
    expect(rec.files.map((f) => path.relative(work, f.path)).sort()).toEqual(["d", path.join("d", "x.txt")]);
    expect(wf.settle(meta)).toBeNull();
    expect(store.list()).toHaveLength(1);
    undo(rec);
    expect(fs.readFileSync(path.join(work, "d", "x.txt"), "utf8")).toBe("inside");
  });
  it("a file replaced by a folder is one record, then nothing", () => {
    write("d", "was a file");
    wf.baseline();
    fs.rmSync(path.join(work, "d"));
    write("d/x.txt", "new");
    const rec = wf.settle(meta)!;
    expect(wf.settle(meta)).toBeNull();
    undo(rec);
    expect(fs.readFileSync(path.join(work, "d"), "utf8")).toBe("was a file");
  });
  it("a file or link replaced by a folder has no conflict right after", () => {
    write("f", "was a file");
    fs.symlinkSync("elsewhere", path.join(work, "l"));
    wf.baseline();
    fs.rmSync(path.join(work, "f"));
    fs.rmSync(path.join(work, "l"));
    write("f/x.txt", "new");
    write("l/y.txt", "new");
    const rec = wf.settle(meta)!;
    expect(fileConflicts(rec)).toEqual([]);
    undo(rec);
    expect(fs.readFileSync(path.join(work, "f"), "utf8")).toBe("was a file");
    expect(fs.readlinkSync(path.join(work, "l"))).toBe("elsewhere");
  });
  it.runIf(process.platform === "darwin")("a case-only rename keeps the original bytes", () => {
    const a = write("a.wav", "original");
    if (fs.existsSync(path.join(work, "A.WAV"))) {
      wf.baseline();
      fs.renameSync(a, path.join(work, "A.wav"));
      const rec = wf.settle(meta)!;
      expect(rec.files).toHaveLength(1);
      expect(rec.files[0].path).toBe(a);
      expect(fs.readFileSync(store.copyPath(rec.files[0].before.copy), "utf8")).toBe("original");
      expect(wf.settle(meta)).toBeNull();
      // a later overwrite still has the original bytes kept
      fs.writeFileSync(path.join(work, "A.wav"), "changed");
      const r2 = wf.settle(meta)!;
      expect(fs.readFileSync(store.copyPath(r2.files[0].before.copy), "utf8")).toBe("original");
      undo(r2);
      undo(rec);
      expect(fs.readdirSync(work)).toEqual(["a.wav"]);
      expect(fs.readFileSync(a, "utf8")).toBe("original");
    }
  });
  it("settle without a baseline throws and records nothing", () => {
    write("a.txt", "x");
    expect(() => wf.settle(meta)).toThrow(/no baseline/);
    expect(store.list()).toEqual([]);
  });
  it("a baseline that failed leaves settle unusable", () => {
    write("a.txt", "x");
    wf.baseline();
    fs.writeFileSync(path.join(top, "afile"), "in the way");
    const broken = new WorkFolder([work], store, path.join(top, "afile", "base")); // the baseline folder can't be made
    expect(() => broken.baseline()).toThrow();
    expect(() => broken.settle(meta)).toThrow(/no baseline/);
    expect(store.list()).toEqual([]);
  });
  it("a baseline copy that went missing throws and records no creation", () => {
    const p = write("a.txt", "old");
    wf.baseline();
    fs.rmSync(path.join(top, "base"), { recursive: true });
    fs.writeFileSync(p, "newer!");
    expect(() => wf.settle(meta)).toThrow(/baseline copy/);
    expect(store.list()).toEqual([]);
    expect(fs.existsSync(path.join(store.dir, "copies"))).toBe(false);
    expect(() => wf.settle(meta)).toThrow(/baseline copy/); // the same honest failure, not junk
    expect(store.list()).toEqual([]);
  });
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder that can't be read, in place of a removed file, doesn't stop later steps being recorded", () => {
    const d = write("d", "file");
    wf.baseline();
    fs.rmSync(d);
    fs.mkdirSync(path.join(d, "locked"), { recursive: true });
    fs.chmodSync(path.join(d, "locked"), 0);
    try {
      const rec = wf.settle(meta)!;
      expect(rec.files).toEqual([expect.objectContaining({ path: d, after: { exists: true, dir: true } })]);
      expect(wf.settle(meta)).toBeNull();
      const other = write("other.txt", "a later change");
      expect(wf.settle(meta)!.files.map((f) => f.path)).toEqual([other]);
    } finally {
      fs.chmodSync(path.join(d, "locked"), 0o755);
    }
  });
  it("a skipped folder skips everything that was in it, whatever the letter case", () => {
    write("stems/a.wav", "a");
    write("stems/deep/b.wav", "b");
    const c = write("stemsNot/c.wav", "c");
    wf.baseline();
    fs.rmSync(path.join(work, "stems"), { recursive: true });
    fs.writeFileSync(c, "cc");
    const folder = process.platform === "darwin" ? path.join(work, "STEMS") : path.join(work, "stems");
    const rec = wf.settle({ ...meta, skip: new Set([folder]) })!;
    expect(rec.files.map((f) => f.path)).toEqual([c]);
    expect(wf.settle(meta)).toBeNull(); // the baseline moved on for what was skipped
  });
  it("a root given through a symbolic link is copied, not linked", () => {
    const link = path.join(top, "link");
    fs.symlinkSync(work, link);
    const viaLink = new WorkFolder([link], store, path.join(top, "base2"));
    write("a.txt", "old");
    viaLink.baseline();
    expect(fs.lstatSync(path.join(top, "base2", "0")).isDirectory()).toBe(true);
    fs.writeFileSync(path.join(work, "a.txt"), "new");
    const rec = viaLink.settle(meta)!;
    expect(rec.files.map((f) => f.path)).toEqual([path.join(link, "a.txt")]);
    expect(fs.readFileSync(store.copyPath(rec.files[0].before.copy), "utf8")).toBe("old");
  });
  it("absorb takes paths, and what is under them, into the baseline without a record; later changes are recorded against it", () => {
    const a = write("a.txt", "1");
    write("stems/x.wav", "x");
    const b = write("b.txt", "1");
    wf.baseline();
    fs.writeFileSync(a, "22"); // another record holds these
    fs.rmSync(path.join(work, "stems"), { recursive: true });
    fs.writeFileSync(b, "22"); // this one is the assistant's
    wf.absorb([process.platform === "darwin" ? path.join(work, "A.TXT") : a, path.join(work, "stems")]);
    expect(store.list()).toEqual([]);
    fs.writeFileSync(a, "333");
    const rec = wf.settle(meta)!;
    expect(rec.files.map((f) => f.path).sort()).toEqual([a, b]);
    const aChange = rec.files.find((f) => f.path === a)!;
    expect(fs.readFileSync(store.copyPath(aChange.before.copy), "utf8")).toBe("22");
    expect(wf.settle(meta)).toBeNull();
  });
  it.skipIf(process.platform === "win32")("a FIFO in the work folder is never opened or copied, and isn't recorded", () => {
    execFileSync("mkfifo", [path.join(work, "old-pipe")]); // there before the baseline
    wf.baseline();
    execFileSync("mkfifo", [path.join(work, "new-pipe")]); // and one made during the step
    write("a.txt", "1");
    const rec = wf.settle(meta)!;
    expect(rec.files.map((f) => path.basename(f.path))).toEqual(["a.txt"]);
    fs.rmSync(path.join(work, "old-pipe"));
    expect(wf.settle(meta)).toBeNull();
    expect(wf.hasBaseline).toBe(true);
  });
  it("a name starting with .. is an ordinary file", () => {
    wf.baseline();
    const p = write("..notes", "n");
    const rec = wf.settle(meta)!;
    expect(rec.files[0].path).toBe(p);
    fs.writeFileSync(p, "nn");
    const r2 = wf.settle(meta)!;
    expect(fs.readFileSync(store.copyPath(r2.files[0].before.copy), "utf8")).toBe("n");
  });
});

describe("FolderSteps", () => {
  it("knows Assist's own tools by each assistant's name for them, and titles a step on one line", () => {
    for (const n of ["mcp__audial-live__export_audio", "mcp__audial__stem_split", "audial-live_files", "audial_stem_split"]) expect(isAssistTool(n)).toBe(true);
    for (const n of ["Bash", "commandExecution", "fileChange", "bash", "mcp__other__x", "audialx_y", "audial_"]) expect(isAssistTool(n)).toBe(false);
    expect(stepTitle("Change a file", "/w/a.txt")).toBe("Change a file: /w/a.txt");
    expect(stepTitle("Run a command", "")).toBe("Run a command");
  });
  it("a turn that never ended is recorded, as it began, before the next one starts; the first start records nothing", () => {
    const logs: string[] = [];
    const steps = new FolderSteps({ dir: work, store, baseDir: path.join(top, "base"), log: (l) => logs.push(l) });
    const open = { source: "codex" as const, tool: "terminal", title: "Changes made in the terminal", turn: "t-old" };
    expect(steps.end()).toBe(true); // nothing begun: nothing to record, and no error
    write("before.txt", "the producer's");
    expect(steps.begin(open)).toBe(true); // the first baseline: nothing before it is recorded
    write("a.txt", "1"); // then the turn stops without its end
    expect(steps.begin({ ...open, turn: "t-new" })).toBe(true);
    expect(store.list().map((r) => [r.turn, r.title, r.files.map((f) => path.basename(f.path))])).toEqual([["t-old", open.title, ["a.txt"]]]);
    write("b.txt", "2");
    expect(steps.end()).toBe(true);
    expect(steps.end()).toBe(true); // already ended: nothing more
    expect(store.list().map((r) => r.turn).sort()).toEqual(["t-new", "t-old"]);
    expect(logs).toEqual([]);
  });
  it("Codex's steps are recorded where Assist stages presets too; the other assistants' only in the work folder", () => {
    // app.ts: a Codex launch records in codexRoots (its sandbox lets its commands write there as well).
    const stage = path.join(top, "Presets", "Audial");
    const logs: string[] = [];
    const steps = new FolderSteps({ dir: work, store, baseDir: path.join(top, "base"), log: (l) => logs.push(l) });
    expect(steps.recordIn([work, stage])).toBe(steps);
    expect(steps.begin(meta)).toBe(true); // the stage folder isn't there yet
    write("a.txt", "1");
    fs.mkdirSync(stage, { recursive: true });
    fs.writeFileSync(path.join(stage, "Pad.adv"), "preset");
    expect(steps.end()).toBe(true);
    const [rec] = store.list();
    expect(rec.files.map((f) => f.path).sort()).toEqual([path.join(work, "a.txt"), path.join(stage, "Pad.adv")].sort());
    // Assist's own tool staging a preset there keeps its own record: taken in, not recorded again.
    expect(steps.begin({ ...meta, turn: "t2" })).toBe(true);
    fs.writeFileSync(path.join(stage, "Pad.adv"), "preset, staged again");
    const id = store.newId();
    store.write({ v: 1, id, at: Date.now(), status: "done", source: "audial-live", tool: "load_device", title: "Load a device", turn: null,
      files: [{ path: path.join(stage, "Pad.adv"), before: { exists: true }, after: { exists: true } }], live: [] });
    steps.absorbRecord(id);
    expect(steps.end()).toBe(true);
    expect(store.list().filter((r) => r.turn === "t2")).toEqual([]);
    // Back to the work folder alone (another assistant): a turn still open is recorded first, as it began.
    expect(steps.begin({ ...meta, turn: "t3" })).toBe(true);
    fs.writeFileSync(path.join(stage, "Pad.adv"), "edited by a Codex command");
    expect(steps.recordIn([work])).toBe(steps);
    expect(store.list().filter((r) => r.turn === "t3").map((r) => r.files.map((f) => path.basename(f.path)))).toEqual([["Pad.adv"]]);
    expect(steps.recordIn([work])).toBe(steps); // the same folders: nothing changes
    expect(steps.begin({ ...meta, turn: "t4" })).toBe(true);
    fs.writeFileSync(path.join(stage, "Bass.adv"), "not the work folder");
    write("b.txt", "2");
    expect(steps.end()).toBe(true);
    expect(store.list().filter((r) => r.turn === "t4").map((r) => r.files.map((f) => path.basename(f.path)))).toEqual([["b.txt"]]);
    expect(logs).toEqual([]);
  });
  it("a turn whose baseline was lost mid-turn says it couldn't record, at its end or when the next one begins", () => {
    const logs: string[] = [];
    const steps = new FolderSteps({ dir: work, store, baseDir: path.join(top, "base"), log: (l) => logs.push(l) });
    // Assist's own tool wrote a.txt; taking its record into the baseline fails (the baseline's folder is gone, a file
    // in its place), so the baseline can't be trusted any more.
    const lose = (turn: string) => {
      expect(steps.begin({ ...meta, turn })).toBe(true);
      const p = write("a.txt", turn);
      const id = store.newId();
      store.write({ v: 1, id, at: Date.now(), status: "done", source: "audial-live", tool: "export_midi", title: "Export MIDI", turn: null,
        files: [{ path: p, before: { exists: false }, after: { exists: true } }], live: [] });
      fs.rmSync(path.join(top, "base", "0"), { recursive: true, force: true });
      fs.writeFileSync(path.join(top, "base", "0"), "not a folder");
      steps.absorbRecord(id);
      write("b.txt", turn); // then the assistant's own command changes the work folder
    };
    lose("t1");
    expect(steps.end()).toBe(false); // the caller says the turn couldn't be recorded
    expect(logs.at(-1)).toMatch(/couldn't record "Ran a command" in the work folder: .*baseline/);
    lose("t2");
    logs.length = 0;
    expect(steps.begin({ ...meta, turn: "t3" })).toBe(false); // the turn left open couldn't be recorded either
    expect(logs).toHaveLength(1);
    write("c.txt", "t3"); // the next turn has a baseline again
    expect(steps.end()).toBe(true);
    expect(store.list().filter((r) => r.turn === "t3").map((r) => r.files.map((f) => path.basename(f.path)))).toEqual([["c.txt"]]);
    expect(steps.end()).toBe(true); // nothing begun: nothing to say
  });
  it("an undo run from History mid-turn isn't the assistant's, and its edit after the undo is recorded against it", async () => {
    const logs: string[] = [];
    let changed = 0;
    const steps = new FolderSteps({ dir: work, store, baseDir: path.join(top, "base"), log: (l) => logs.push(l), changed: () => changed++ });
    const p = write("a.txt", "old");
    expect(steps.begin(meta)).toBe(true);
    fs.writeFileSync(p, "new");
    expect(steps.end()).toBe(true);
    expect(changed).toBe(1);
    const [rec] = store.list();
    expect(steps.begin({ ...meta, turn: "t2" })).toBe(true);
    const r = await new Undoer(store, null, () => {}).undo(rec.id); // mid-turn
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(p, "utf8")).toBe("old");
    if (r.ok) steps.absorbRecord(r.record); // what the app does after an undo (app.ts)
    fs.writeFileSync(p, "newer"); // then the assistant edits it again
    expect(steps.end()).toBe(true);
    const own = store.list().filter((x) => x.turn === "t2");
    expect(own).toHaveLength(1);
    expect(fs.readFileSync(store.copyPath(own[0].files[0].before.copy), "utf8")).toBe("old");
    expect(store.list().map((x) => x.tool).sort()).toEqual(["Bash", "Bash", "undo"]);
    expect(logs).toEqual([]);
  });
});
