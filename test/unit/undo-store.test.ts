import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { paths, undoDir } from "../../src/main/paths";
import { type ActionRecord, UndoStore, linkState, stateOf, treeSignature } from "../../src/main/undo/store";
import { tmpdir, WIN } from "./helpers";

let dir: string;
let store: UndoStore;
beforeEach(() => { process.env.AUDIAL_TEST_HOME = tmpdir(); dir = tmpdir("afl-undo-"); store = new UndoStore(dir); });
afterEach(() => { delete process.env.AUDIAL_TEST_HOME; });

const rec = (id: string, at: number, extra: Partial<ActionRecord> = {}): ActionRecord => ({
  v: 1, id, at, status: "done", source: "assist", tool: "t", title: "T", turn: null, call: null, files: [], live: [], ...extra,
});

test("undoDir sits under the set's agent config", () => {
  expect(undoDir("s1")).toBe(path.join(paths().agentConfig, "s1", "undo"));
});

test("writes atomically and lists newest first", () => {
  store.write(rec("a-1000000000000-aaaaaa", 1000));
  store.write(rec("a-3000000000000-bbbbbb", 3000));
  store.write(rec("a-2000000000000-cccccc", 2000));
  expect(store.list().map((r) => r.id)).toEqual(["a-3000000000000-bbbbbb", "a-2000000000000-cccccc", "a-1000000000000-aaaaaa"]);
  expect(fs.readdirSync(path.join(dir, "actions")).every((f) => f.endsWith(".json"))).toBe(true);
  expect(store.get("a-2000000000000-cccccc")?.at).toBe(2000);
  expect(store.get("a-9999999999999-ffffff")).toBeNull();
  expect(() => store.get("nope")).toThrow();
});

test("lists a pending record", () => {
  store.write(rec("a-0000000000001-aaaaaa", 1, { status: "pending" }));
  expect(store.list()[0].status).toBe("pending");
});

test("newId has Python's format", () => {
  expect(store.newId()).toMatch(/^a-\d{13}-[0-9a-f]{6}$/);
  expect(store.newId()).not.toBe(store.newId());
});

test("keep copies to the next free slot and returns the state", () => {
  const f = path.join(dir, "x.txt");
  fs.writeFileSync(f, "abc");
  const a = store.keep(f, "a-1700000000020-000001");
  const b = store.keep(f, "a-1700000000020-000001");
  expect(a).toMatchObject({ exists: true, size: 3, copy: "copies/a-1700000000020-000001/0" });
  expect(a.sha256).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(b.copy).toBe("copies/a-1700000000020-000001/1");
  expect(fs.readFileSync(path.join(dir, "copies/a-1700000000020-000001/0"), "utf8")).toBe("abc");
  expect(store.keep(path.join(dir, "missing"), "a-1700000000020-000001")).toEqual({ exists: false });
});

test("keep copies a folder", () => {
  const d = path.join(dir, "d");
  fs.mkdirSync(path.join(d, "sub"), { recursive: true });
  fs.writeFileSync(path.join(d, "sub", "f"), "z");
  const s = store.keep(d, "a-1700000000021-000002");
  expect(s).toEqual({ exists: true, dir: true, sha256: treeSignature(d), copy: "copies/a-1700000000021-000002/0" });
  expect(fs.readFileSync(path.join(dir, "copies/a-1700000000021-000002/0/sub/f"), "utf8")).toBe("z");
});

test("keep throws, naming the path, when no copy can be made", () => {
  const f = path.join(dir, "x.txt");
  fs.writeFileSync(f, "abc");
  fs.writeFileSync(path.join(dir, "copies"), "in the way");
  expect(() => store.keep(f, "a-1700000000022-000003")).toThrow(f);
});

test("prunes records and copies older than 30 days only", () => {
  const now = Date.UTC(2027, 0, 31);
  const day = 86400000;
  const f = path.join(dir, "x.txt");
  fs.writeFileSync(f, "abc");
  store.write(rec("a-1700000000010-aaaaaa", now - 31 * day));
  store.keep(f, "a-1700000000010-aaaaaa");
  store.write(rec("a-1700000000011-bbbbbb", now - 29 * day));
  store.keep(f, "a-1700000000011-bbbbbb");
  expect(store.prune(now)).toBe(1);
  expect(store.get("a-1700000000010-aaaaaa")).toBeNull();
  expect(fs.existsSync(path.join(dir, "copies/a-1700000000010-aaaaaa"))).toBe(false);
  expect(store.get("a-1700000000011-bbbbbb")).not.toBeNull();
  expect(fs.existsSync(path.join(dir, "copies/a-1700000000011-bbbbbb/0"))).toBe(true);
});

test("reads the Python fixture", () => {
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "../../live/tests/fixtures/undo/record-v1.json"), "utf8"));
  store.write(fx);
  const r = store.get(fx.id);
  expect(r?.files[0].path).toBe("/tmp/example/song.mid");
  expect(r?.files[0].before.copy).toBe("copies/a-1766707200000-3f9c2a/0");
});

test("a record with a bad id or no time can't make prune delete anything else", () => {
  const f = path.join(dir, "x.txt");
  fs.writeFileSync(f, "abc");
  store.keep(f, "a-1700000000000-aaaaaa");
  store.write(rec("a-1700000000000-aaaaaa", 1700000000000));
  fs.mkdirSync(path.join(dir, "actions"), { recursive: true });
  fs.writeFileSync(path.join(dir, "actions", "empty.json"), JSON.stringify({ ...rec("", 1), id: "" }));
  fs.writeFileSync(path.join(dir, "actions", "dots.json"), JSON.stringify({ ...rec("..", 1), id: ".." }));
  fs.writeFileSync(path.join(dir, "actions", "a-1700000000001-bbbbbb.json"), JSON.stringify({ ...rec("..", 1) }));
  const noAt = { ...rec("a-1700000000002-cccccc", 1) } as Partial<ActionRecord>;
  delete noAt.at;
  fs.writeFileSync(path.join(dir, "actions", "a-1700000000002-cccccc.json"), JSON.stringify(noAt));
  const noId = { ...rec("x", 1) } as Partial<ActionRecord>;
  delete noId.id;
  fs.writeFileSync(path.join(dir, "actions", "a-1700000000003-dddddd.json"), JSON.stringify(noId));
  expect(store.list().map((r) => r.id)).toEqual(["a-1700000000000-aaaaaa"]);
  expect(store.prune(Date.UTC(2030, 0, 1))).toBe(1);
  expect(fs.existsSync(dir)).toBe(true);
  expect(fs.existsSync(path.join(dir, "copies"))).toBe(true);
  expect(fs.existsSync(path.join(dir, "actions", "empty.json"))).toBe(true);
  expect(() => store.get("..")).toThrow();
  expect(() => store.keep(f, "../x")).toThrow();
});

test("a kept copy pointing outside copies/ is refused", () => {
  expect(() => store.copyPath("../actions/x.json")).toThrow();
  expect(() => store.copyPath("copies")).toThrow();
  expect(store.copyPath("copies/a/0")).toBe(path.join(dir, "copies/a/0"));
});

// The same constant is asserted in live/tests/undo/test_store.py.
test("tree signature matches the shared vector", () => {
  const root = path.join(dir, "t");
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "a.txt"), "a");
  fs.writeFileSync(path.join(root, "sub", "b.txt"), "bb");
  for (const f of ["a.txt", "sub/b.txt"]) fs.utimesSync(path.join(root, f), 1700000000, 1700000000);
  expect(treeSignature(root)).toBe("433a100a6d63e5678f67ca3fcc6587e8bf205131ac20f6fd6455ab079cb69a31");
});

test("tree signature ignores .DS_Store and .asd files", () => {
  const root = path.join(dir, "t2");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.wav"), "a");
  const before = treeSignature(root);
  fs.writeFileSync(path.join(root, ".DS_Store"), "x");
  fs.writeFileSync(path.join(root, "x.wav.asd"), "y");
  expect(treeSignature(root)).toBe(before);
});

// Reading a FIFO waits for a writer forever: what is at one is known by its existence alone, and no copy is made.
test.skipIf(WIN)("a FIFO is never opened: its state is that it's there, and keep refuses to copy one", () => {
  const p = path.join(dir, "pipe");
  execFileSync("mkfifo", [p]);
  fs.symlinkSync(p, path.join(dir, "to-pipe"));
  expect(stateOf(p)).toEqual({ exists: true });
  expect(linkState(p)).toEqual({ exists: true });
  expect(stateOf(path.join(dir, "to-pipe"))).toEqual({ exists: true }); // followed: what it points at
  const id = store.newId();
  expect(() => store.keep(p, id)).toThrow(/^Couldn't keep a copy of .*pipe \(it's not a regular file\)$/);
  expect(fs.existsSync(path.join(dir, "copies", id))).toBe(false);
});
