import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import { type ActionRecord, UndoStore, stateOf } from "../../src/main/undo/store";
import { TurnTracker } from "../../src/main/hub/turns";
import { LiveCallError } from "../../src/main/live/client";
import { Undoer, agentNotes, redoNote, undoNote } from "../../src/main/undo/undoer";
import type { UndoResult } from "../../src/shared/types";
import { tmpdir } from "./helpers";

process.env.AUDIAL_TEST_HOME = tmpdir();

let store: UndoStore;
let work: string;
let undone: [string, string][];
let undoer: Undoer;

beforeEach(() => {
  store = new UndoStore(tmpdir("afl-undo-"));
  work = tmpdir("afl-work-");
  undone = [];
  undoer = new Undoer(store, null, (r, u) => undone.push([r.id, u.id]));
});

/** An action, recorded the way the tool server records one, that wrote `after` to `p`. */
function wrote(p: string, after: string, o: Partial<ActionRecord> = {}): ActionRecord {
  const id = store.newId();
  const before = store.keep(p, id);
  fs.writeFileSync(p, after);
  const r: ActionRecord = { v: 1, id, at: Date.now(), status: "done", source: "audial-live", tool: "export_midi", title: "Export MIDI",
    turn: null, call: 1, files: [{ path: p, before, after: stateOf(p) }], live: [], irreversible: [], undone: null, undoOf: null, ...o };
  store.write(r);
  return r;
}

const file = (name: string, text: string) => { const p = path.join(work, name); fs.writeFileSync(p, text); return p; };
const read = (p: string) => fs.readFileSync(p, "utf8");
/** An action the tool server began and never closed: its `after` is still a placeholder. */
function interrupted(p: string, half: string, o: Partial<ActionRecord> = {}): ActionRecord {
  const id = store.newId();
  const before = store.keep(p, id);
  const r: ActionRecord = { v: 1, id, at: Date.now(), status: "pending", source: "audial-live", tool: "export_midi", title: "Export MIDI",
    turn: null, call: 1, files: [{ path: p, before, after: { exists: false } }], live: [], irreversible: [], undone: null, undoOf: null, ...o };
  store.write(r);
  fs.writeFileSync(p, half);
  return r;
}

const recordOf = (r: UndoResult) => { expect(r).toMatchObject({ ok: true }); return (r as { record: string }).record; };

test("undoes files and marks the action undone", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new");
  const u = recordOf(await undoer.undo(r.id));
  expect(read(p)).toBe("old");
  expect(store.get(r.id)!.undone).toMatchObject({ record: u });
  expect(store.get(u)).toMatchObject({ status: "done", source: "assist", undoOf: r.id });
  expect(undone).toEqual([[r.id, u]]);
  expect(undoer.entries().find((e) => e.id === r.id)).toMatchObject({ title: "Export MIDI", tool: "export_midi", source: "audial-live",
    files: 1, live: 0, undone: true, pending: false });
  expect(undoer.entries().find((e) => e.id === u)).toMatchObject({ undoOf: r.id, undone: false });
  // Once is enough: the second time changes nothing.
  expect(await undoer.undo(r.id)).toEqual({ ok: false, message: "That's already undone." });
  expect(store.list()).toHaveLength(2);
});

test("undoing the undo puts it back", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new");
  const u = recordOf(await undoer.undo(r.id));
  const redo = recordOf(await undoer.undo(u));
  expect(read(p)).toBe("new");
  expect(store.get(redo)!.undoOf).toBe(u);
  const shown = undoer.entries();
  expect(shown.find((e) => e.id === r.id)!.undone).toBe(false);
  expect(shown.find((e) => e.id === u)!.undone).toBe(true);
  // And it can be undone again.
  recordOf(await undoer.undo(r.id));
  expect(read(p)).toBe("old");
});

test("undoing a redo record undoes the action again, and it shows as undone", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new");
  const u = recordOf(await undoer.undo(r.id));
  const redo = recordOf(await undoer.undo(u));
  recordOf(await undoer.undo(redo));
  expect(read(p)).toBe("old");
  const shown = undoer.entries();
  expect(shown.find((e) => e.id === r.id)).toMatchObject({ undone: true });
  expect(shown.find((e) => e.id === u)).toMatchObject({ undone: false }); // its Redo works again
  expect(store.get(r.id)!.undone!.record).toBe(u);
});

test("returns conflicts and changes nothing without force", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new");
  fs.writeFileSync(p, "later");
  const res = await undoer.undo(r.id);
  expect(res).toEqual({ ok: false, conflicts: [{ kind: "file", what: p, why: expect.stringContaining("changed") }] });
  expect(read(p)).toBe("later");
  expect(store.list().map((x) => x.id)).toEqual([r.id]);
  expect(store.get(r.id)!.undone ?? null).toBeNull();
  expect(undone).toEqual([]);
});

test("force applies and records the overwritten version", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new");
  fs.writeFileSync(p, "later");
  const u = recordOf(await undoer.undo(r.id, true));
  expect(read(p)).toBe("old");
  const kept = store.get(u)!.files[0].before.copy!;
  expect(read(path.join(store.dir, kept))).toBe("later");
  // Undo anyway can be undone too: the later version comes back.
  recordOf(await undoer.undo(u));
  expect(read(p)).toBe("later");
});

test("a pending record can be undone", async () => {
  // The tool server stopped after the write, before it closed the record: its `after` is still a placeholder.
  const p = file("song.mid", "old");
  const id = store.newId();
  const before = store.keep(p, id);
  store.write({ v: 1, id, at: Date.now(), status: "pending", source: "audial-live", tool: "export_midi", title: "Export MIDI",
    turn: null, call: 1, files: [{ path: p, before, after: { exists: false } }], live: [], irreversible: [], undone: null, undoOf: null });
  fs.writeFileSync(p, "half");
  expect(undoer.entries()[0]).toMatchObject({ id, pending: true, undone: false, call: 1 });
  // What's there may be a later change, so it asks first; Undo anyway puts back what it changed.
  expect(await undoer.undo(id)).toEqual({ ok: false,
    conflicts: [{ kind: "file", what: p, why: "this step was interrupted, so Assist can't tell what changed since" }] });
  expect(read(p)).toBe("half");
  recordOf(await undoer.undo(id, true));
  expect(read(p)).toBe("old");
  expect(undoer.entries().find((e) => e.id === id)!.undone).toBe(true);
});

test("undoTurn stops at the first conflict", async () => {
  const a = file("a.mid", "a-old");
  const b = file("b.mid", "b-old");
  const older = wrote(a, "a-new", { at: Date.now() - 1000 });
  const newer = wrote(b, "b-new");
  fs.writeFileSync(a, "a-later");
  // Given oldest first: still undone newest first, so the newer one goes before the older one's conflict stops it.
  const res = await undoer.undoTurn([older.id, newer.id]);
  // It says which action it stopped at, by its title in History.
  expect(res).toEqual({ ok: false, conflicts: [{ kind: "file", what: a, why: expect.stringContaining("changed") }], stoppedAt: "Export MIDI" });
  expect(read(b)).toBe("b-old");
  expect(read(a)).toBe("a-later");
  expect(store.get(newer.id)!.undone).toBeTruthy();
  expect(store.get(older.id)!.undone ?? null).toBeNull();
  // Undo anyway finishes the turn.
  recordOf(await undoer.undoTurn([older.id, newer.id], true));
  expect(read(a)).toBe("a-old");
});

test("live changes without Live connected say so", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new", { live: [VOLUME] });
  expect(await undoer.undo(r.id)).toEqual({ ok: false, message: "Live isn't connected." });
  expect(read(p)).toBe("new");
  expect(store.get(r.id)!.undone ?? null).toBeNull();
});

// ---- Live's part ------------------------------------------------------------------------------------------------

const BASS = { track: { index: 1, name: "Bass", kind: "midi" } };
/** A change as ops_undo records one: a tool set Bass's volume from 0.85 to 0.5. */
const VOLUME = { unit: "track", at: BASS, kind: "set", path: "mixer_device.volume.value", before: 0.85, after: 0.5 };
const flip = (c: typeof VOLUME, now = c.after) => ({ ...c, before: now, after: c.before });

/** Live as the app's connection reaches it: each undo.apply is answered by `reply` (a value, or a LiveCallError). */
function fakeLive(reply: (args: any) => unknown) {
  const sent: { op: string; args: any; timeout?: number }[] = [];
  return {
    sent,
    async call(op: string, args: any = {}, timeout?: number) {
      sent.push({ op, args, timeout });
      const r = reply(args);
      if (r instanceof Error) throw r;
      return r;
    },
  };
}
const liveRecord = (o: Partial<ActionRecord> = {}): ActionRecord => {
  const id = store.newId();
  const r: ActionRecord = { v: 1, id, at: Date.now(), status: "done", source: "audial-live", tool: "set_tracks", title: "Set tracks",
    turn: null, call: 2, files: [], live: [VOLUME], irreversible: [], undone: null, undoOf: null, ...o };
  store.write(r);
  return r;
};

test("sends the Live part to Live and records the result", async () => {
  const r = liveRecord();
  const lv = fakeLive((a) => ({ ok: true, changes: a.changes.map((c: typeof VOLUME) => flip(c)) }));
  const u = new Undoer(store, lv, (x, y) => undone.push([x.id, y.id]));
  const undo = recordOf(await u.undo(r.id));
  expect(lv.sent).toEqual([{ op: "undo.apply", args: { changes: [VOLUME], force: false, action: undo }, timeout: 36_000 }]);
  expect(store.get(undo)).toMatchObject({ status: "done", source: "assist", undoOf: r.id, files: [], live: [flip(VOLUME)] });
  expect(store.get(r.id)!.undone).toMatchObject({ record: undo });
  expect(u.entries().find((e) => e.id === r.id)).toMatchObject({ live: 1, undone: true });
  expect(undone).toEqual([[r.id, undo]]);
  // Redo sends the undo's own changes.
  const redo = recordOf(await u.undo(undo));
  expect(lv.sent[1].args).toEqual({ changes: [flip(VOLUME)], force: false, action: redo });
  expect(store.get(r.id)!.undone ?? null).toBeNull();
});

test("CHANGED becomes conflicts", async () => {
  const r = liveRecord();
  const changed = (forceable: boolean) => new LiveCallError("CHANGED", "What this would undo changed since, so nothing was undone.", {
    conflicts: [{ what: "Bass: volume", why: "it's 0.7 now, not 0.5 as Assist left it", forceable, path: "mixer_device.volume.value" }],
    forceable });
  let lv = fakeLive(() => changed(true));
  expect(await new Undoer(store, lv, () => {}).undo(r.id)).toEqual({ ok: false,
    conflicts: [{ kind: "live", what: "Bass: volume", why: "it's 0.7 now, not 0.5 as Assist left it", forceable: true }] });
  expect(store.list().map((x) => x.id)).toEqual([r.id]); // nothing recorded
  expect(store.get(r.id)!.undone ?? null).toBeNull();
  // One Undo anyway can't override: it says so, and the window leaves Undo anyway out.
  lv = fakeLive(() => changed(false));
  expect(await new Undoer(store, lv, () => {}).undo(r.id, true)).toMatchObject({ ok: false, conflicts: [{ forceable: false }] });
  expect(lv.sent[0].args.force).toBe(true);
  expect(store.list().map((x) => x.id)).toEqual([r.id]);
});

test("an action whose files changed too asks Live what changed there before anything is put back", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new", { live: [VOLUME] });
  fs.writeFileSync(p, "later");
  // Live has nothing changed since: it only says so, and nothing is undone until the user has seen the file.
  let lv = fakeLive((a) => (a.check ? { ok: true, changes: null } : new Error("not checked")));
  expect(await new Undoer(store, lv, () => {}).undo(r.id)).toEqual({ ok: false, conflicts: [{ kind: "file", what: p, why: expect.stringContaining("changed") }] });
  expect(lv.sent.map((c) => c.args.check)).toEqual([true]);
  expect(read(p)).toBe("later");
  // Something changed in Live too: both are listed.
  lv = fakeLive(() => new LiveCallError("CHANGED", "changed", { conflicts: [{ what: "Bass: volume", why: "it changed", forceable: true }], forceable: true }));
  expect((await new Undoer(store, lv, () => {}).undo(r.id)) as { conflicts: unknown[] }).toMatchObject({ conflicts: [{ kind: "file" }, { kind: "live" }] });
  // Undo anyway: Live's part goes back (forced), then the file.
  lv = fakeLive((a) => ({ ok: true, changes: a.changes.map((c: typeof VOLUME) => flip(c, 0.7)) }));
  const undo = recordOf(await new Undoer(store, lv, () => {}).undo(r.id, true));
  expect(lv.sent.map((c) => [c.args.force, c.args.check])).toEqual([[true, undefined]]);
  expect(read(p)).toBe("old");
  expect(store.get(undo)).toMatchObject({ live: [flip(VOLUME, 0.7)], files: [{ path: p }] });
});

test("an undo Live stopped partway records what it did put back, and says so in plain words", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new", { live: [VOLUME, { ...VOLUME, path: "mute", before: false, after: true }] });
  const raw = "Live stopped this undo partway (RuntimeError('mute is read-only')), so only part of it was put back.";
  const lv = fakeLive(() => new LiveCallError("PARTLY", raw, { changes: [flip(VOLUME)] }));
  const log: string[] = [];
  let marked = 0;
  const u = new Undoer(store, lv, () => {}, { log: (l) => log.push(l), liveChanged: () => { marked++; } });
  const plain = "Live stopped this undo partway, so only part of it was put back.";
  expect(await u.undo(r.id)).toEqual({ ok: false, message: `Couldn't finish undoing "Export MIDI". ${plain}` });
  expect(log.join("\n")).toContain("RuntimeError('mute is read-only')"); // the raw text goes to the log only
  expect(marked).toBe(1); // something did change in Live
  expect(read(p)).toBe("new"); // it stopped before the files
  expect(store.get(r.id)!.undone ?? null).toBeNull();
  const part = u.entries().find((e) => e.undoOf === r.id)!;
  expect(part).toMatchObject({ live: 1, problem: plain, pending: false });
  expect(store.get(part.id)!.live).toEqual([flip(VOLUME)]); // so its own Undo puts that part back
  // Stopped partway and couldn't read what it put back: nothing is recorded that would claim it can be put back.
  const lv2 = fakeLive(() => new LiveCallError("PARTLY", "raw (KeyError('x'))", { unread: "Assist couldn't read (KeyError('x'))" }));
  expect(await new Undoer(store, lv2, () => {}).undo(r.id)).toEqual({ ok: false,
    message: `Couldn't finish undoing "Export MIDI". Live stopped this undo partway, and Assist couldn't record what it did put back.` });
  expect(store.list().filter((x) => x.undoOf === r.id).map((x) => x.live.length)).toEqual([1]); // no empty record for it
});

test("an undo Live did but couldn't read goes on with the files, and says Redo can't put Live's part back", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new", { live: [VOLUME] });
  const lv = fakeLive(() => new LiveCallError("NOT_RECORDED", "The undo went through, but Assist couldn't read what it changed in Live (KeyError('x')).",
    { unread: "x" }));
  let marked = 0;
  const u = new Undoer(store, lv, () => {}, { liveChanged: () => { marked++; } });
  const undo = recordOf(await u.undo(r.id));
  expect(read(p)).toBe("old");
  expect(marked).toBe(1);
  expect(store.get(r.id)!.undone).toMatchObject({ record: undo });
  expect(store.get(undo)).toMatchObject({ status: "done", live: [], files: [{ path: p }],
    problem: "Assist couldn't record what this undo changed in Live, so Redo can't put that back." });
});

test("Live is told its set changed only when Live's part went back", async () => {
  const r = liveRecord();
  let marked = 0;
  const liveChanged = () => { marked++; };
  await new Undoer(store, fakeLive(() => new LiveCallError("CHANGED", "c", { conflicts: [{ what: "a", why: "b", forceable: true }] })), () => {}, { liveChanged }).undo(r.id);
  expect(marked).toBe(0);
  recordOf(await new Undoer(store, fakeLive((a) => ({ ok: true, changes: a.changes.map((c: typeof VOLUME) => flip(c)) })), () => {}, { liveChanged }).undo(r.id));
  expect(marked).toBe(1);
  recordOf(await new Undoer(store, null, () => {}, { liveChanged }).undo(wrote(file("a.mid", "a"), "b").id)); // files only
  expect(marked).toBe(1);
});

test("Live is told before its part goes back, so what the producer changed until then isn't lost; never for a check", async () => {
  const r = liveRecord();
  const order: string[] = [];
  const opts = { liveChanging: () => { order.push("before"); }, liveChanged: () => { order.push("after"); } };
  const lv = fakeLive((a) => { order.push(a.check ? "check" : "apply"); return { ok: true, changes: a.changes.map((c: typeof VOLUME) => flip(c)) }; });
  recordOf(await new Undoer(store, lv, () => {}, opts).undo(r.id));
  expect(order).toEqual(["before", "apply", "after"]);
  // An action whose file changed since: Live is only asked what changed there too, and nothing changes yet.
  order.length = 0;
  const p = file("song.mid", "old");
  const both = wrote(p, "new", { live: [VOLUME] });
  fs.writeFileSync(p, "edited since");
  expect(await new Undoer(store, lv, () => {}, opts).undo(both.id)).toMatchObject({ ok: false, conflicts: expect.any(Array) });
  expect(order).toEqual(["check"]);
});

test("the wait for Live grows with the changes, past Live's own deadline", async () => {
  const r = liveRecord({ live: Array.from({ length: 20 }, (_v, i) => ({ ...VOLUME, path: `mixer_device.sends[${i}].value` })) });
  const lv = fakeLive((a) => ({ ok: true, changes: a.changes.map((c: typeof VOLUME) => flip(c)) }));
  recordOf(await new Undoer(store, lv, () => {}).undo(r.id));
  expect(lv.sent[0].timeout).toBe(30_000 + 6_000 * 20); // Live's own: at most 2 s × (3 per change + 2 + 1) + 5 s + 10 s
});

test("a file that can't come back after Live's part went back leaves Live's part recorded", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new", { live: [VOLUME] });
  fs.rmSync(path.join(store.dir, r.files[0].before.copy!));
  const lv = fakeLive((a) => ({ ok: true, changes: a.changes.map((c: typeof VOLUME) => flip(c)) }));
  const u = new Undoer(store, lv, () => {});
  expect(await u.undo(r.id)).toEqual({ ok: false, message: `Couldn't undo "Export MIDI". The saved copy of song.mid is gone, so it can't be put back.` });
  const part = u.entries().find((e) => e.undoOf === r.id)!;
  expect(part).toMatchObject({ live: 1, problem: "The saved copy of song.mid is gone, so it can't be put back." });
  expect(store.get(part.id)!.live).toEqual([flip(VOLUME)]);
});

test("Live refusing for now says why in plain words, and changes nothing", async () => {
  const r = liveRecord();
  for (const [code, text] of [["TURN_OPEN", "Wait until the assistant has finished, then undo."],
    ["BUSY", "Assist is still busy with another change in Live. Try again when it's done."],
    ["LIVE_ERROR", "Live couldn't undo it, so nothing was undone."]]) {
    const lv = fakeLive(() => new LiveCallError(code, "raw"));
    expect(await new Undoer(store, lv, () => {}).undo(r.id)).toEqual({ ok: false, message: `Couldn't undo "Set tracks". ${text}` });
  }
  expect(store.list().map((x) => x.id)).toEqual([r.id]);
});

test("removing what Assist kept for good leaves the actions that kept them unable to undo", async () => {
  const a = liveRecord({ tool: "delete_tracks", title: "Delete tracks" });
  const b = liveRecord({ tool: "delete_devices", title: "Delete a device" });
  const kept = { tracks: [{ track: BASS.track, kept: { action: a.id, at: 1 } }],
    devices: [{ track: BASS.track, device: [0], names: ["Reverb"], kept: { action: b.id, at: 2 } }] };
  const lv = fakeLive((args) => (args.items ? { removed: [args.items[0]], gone: [], failed: [{ item: args.items[1], why: "It's on." }] } : kept));
  const u = new Undoer(store, lv, () => {});
  expect(await u.kept()).toEqual(kept);
  expect(await u.purgeKept([...kept.tracks, ...kept.devices])).toEqual({ ok: true, removed: 1, failed: ["It's on."] });
  expect(lv.sent.map((c) => c.op)).toEqual(["undo.kept", "undo.purge_kept"]);
  expect(u.entries().find((e) => e.id === a.id)).toMatchObject({ purged: true, problem: "Removed for good by you" });
  expect(u.entries().find((e) => e.id === b.id)).toMatchObject({ purged: false, problem: null });
  expect(await u.undo(a.id, true)).toEqual({ ok: false, message: "Assist can't undo this any more: you removed what it kept for good." });
  expect(lv.sent).toHaveLength(2);
  // Without Live there's nothing to list or remove.
  expect(await new Undoer(store, null, () => {}).kept()).toBeNull();
});

test("an id that isn't in the history is not found, without throwing", async () => {
  for (const id of ["../../etc/passwd", "a-1766707200000-000000"]) {
    expect(await undoer.undo(id)).toEqual({ ok: false, message: "That action isn't in the history any more." });
  }
});

test("the note to the agent names what the user undid", () => {
  const r = wrote(file("song.mid", "old"), "new");
  expect(undoNote(r)).toBe(`[Audial Assist] The user undid "Export MIDI" from the app and it's back as it was. Don't do it again unless they ask.`);
});

test("a pending record whose tool call is running can't be undone; an old one stays undoable while another call runs", async () => {
  const p = file("song.mid", "old");
  const q = file("old.mid", "q-old");
  const r = interrupted(p, "half"); // export_midi, call 1
  const old = interrupted(q, "q-half", { call: 7 }); // from a call that's long over
  const done = wrote(file("other.mid", "o-old"), "o-new", { call: 1 });
  let calls = [["export_midi", 1]];
  const u = new Undoer(store, null, () => {}, { running: (tool, call) => calls.some(([t, c]) => t === tool && c === call) });
  // Its call is still running: the record may still be being written.
  expect(await u.undo(r.id, true)).toEqual({ ok: false, message: "Wait for the current step to finish." });
  expect(await u.undoTurn([r.id], true)).toEqual({ ok: false, message: "Wait for the current step to finish." });
  expect(read(p)).toBe("half");
  expect(store.get(r.id)!.undone ?? null).toBeNull();
  // An unrelated pending record, and a finished action with the same call number, can be undone meanwhile.
  recordOf(await u.undo(old.id, true));
  expect(read(q)).toBe("q-old");
  recordOf(await u.undo(done.id));
  calls = [];
  recordOf(await u.undo(r.id, true));
  expect(read(p)).toBe("old");
});

test("an undo that stopped partway (pending, with a problem) can be undone while a call runs", async () => {
  const p = file("song.mid", "old");
  const r = interrupted(p, "half");
  store.write({ ...r, problem: "1 of 2 files were already put back; the rest weren't." });
  const u = new Undoer(store, null, () => {}, { running: () => true });
  recordOf(await u.undo(r.id, true));
  expect(read(p)).toBe("old");
});

test("a failed undo says why in plain words, and the details go to the log", async () => {
  const p = file("song.mid", "old");
  const r = wrote(p, "new");
  fs.rmSync(path.join(store.dir, r.files[0].before.copy!));
  const log: string[] = [];
  const u = new Undoer(store, null, () => {}, { log: (l) => log.push(l) });
  expect(await u.undo(r.id)).toEqual({ ok: false, message: `Couldn't undo "Export MIDI". The saved copy of song.mid is gone, so it can't be put back.` });
  expect(log.join("\n")).toContain(p); // the full path, for Report a problem
});

test("the redo note names the action that's back", () => {
  const r = wrote(file("song.mid", "old"), "new");
  expect(redoNote(r)).toBe(`[Audial Assist] The user redid "Export MIDI" from the app, so it's in place again.`);
});

/** An Undoer that tells a real turn tracker's agent about each undo, as the app's does. */
function told() {
  const tracker = new TurnTracker({ live: { call: async () => null }, agent: () => "claude" });
  return { tracker, u: new Undoer(store, null, agentNotes(store, tracker)) };
}

test("a redo before the undo note went takes it back, and neither is sent", async () => {
  const r = wrote(file("song.mid", "old"), "new");
  const { tracker, u } = told();
  const undo = recordOf(await u.undo(r.id));
  expect(tracker.peekUndoNote("claude")).toBe(undoNote(r));
  recordOf(await u.undo(undo));
  expect(tracker.takeUndoNote("claude")).toBeNull();
});

test("a redo after the undo note went says it's back; an undo before that note went takes it back", async () => {
  const r = wrote(file("song.mid", "old"), "new");
  const { tracker, u } = told();
  const undo = recordOf(await u.undo(r.id));
  expect(tracker.takeUndoNote("claude")).toBe(undoNote(r)); // sent with a prompt
  recordOf(await u.undo(undo));
  expect(tracker.peekUndoNote("claude")).toBe(redoNote(r));
  recordOf(await u.undo(r.id)); // undone again before the redo note went: the agent's view is right as it is
  expect(tracker.takeUndoNote("claude")).toBeNull();
});

test("two actions with the same title keep their own notes", async () => {
  const a = wrote(file("a.mid", "a-old"), "a-new");
  const b = wrote(file("b.mid", "b-old"), "b-new"); // also "Export MIDI"
  // Undo A, undo B, then redo A before the next prompt: the agent still hears that B was undone.
  let { tracker, u } = told();
  const ua = recordOf(await u.undo(a.id));
  recordOf(await u.undo(b.id));
  recordOf(await u.undo(ua));
  expect(tracker.takeUndoNote("claude")).toBe(undoNote(b));
  // Undo C (that note goes), redo C, then undo D: the agent hears both.
  const c = wrote(file("c.mid", "c-old"), "c-new");
  const d = wrote(file("d.mid", "d-old"), "d-new");
  ({ tracker, u } = told());
  const uc = recordOf(await u.undo(c.id));
  expect(tracker.takeUndoNote("claude")).toBe(undoNote(c));
  recordOf(await u.undo(uc));
  const ud = recordOf(await u.undo(d.id));
  expect(tracker.takeUndoNote("claude")).toBe(`${redoNote(c)}\n${undoNote(d)}`);
  // Undoing an undo's undo (D's redo, undone) is an undo of D again.
  const rd = recordOf(await u.undo(ud));
  expect(tracker.takeUndoNote("claude")).toBe(redoNote(d));
  recordOf(await u.undo(rd));
  expect(tracker.takeUndoNote("claude")).toBe(undoNote(d));
  expect(read(path.join(work, "d.mid"))).toBe("d-old");
});
