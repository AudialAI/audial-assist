// Undo one action from History. The Live tool server is played the way the other specs play it: its history record
// and kept copy are written as audial-live's undo_store.py writes them (into the AUDIAL_UNDO_DIR the app gave it), and
// its log events are posted straight to the app's hub.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, hubPost, launch, tempHome } from "./helpers";

let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive; let app: ElectronApplication; let w: Page;
let undoDir: string; let song: string;

async function start(): Promise<void> {
  app = await launch(home, appEnv(home, f));
  w = await app.firstWindow();
}

test.beforeEach(async () => {
  home = tempHome();
  f = fakeBin(home);
  const sdir = appDir(home);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "terminal" }));
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  await start();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
  // The history the app gave the Live tool server: in its config for this set.
  const first = agentStarts(f.agentLog)[0];
  const mcp = JSON.parse(fs.readFileSync(first.args[first.args.indexOf("--mcp-config") + 1], "utf8"));
  undoDir = mcp.mcpServers["audial-live"].env.AUDIAL_UNDO_DIR;
  expect(undoDir).toBe(path.join(appDir(home), "agents", path.basename(first.cwd), "undo"));
  // And the set's work folder, where a project brought into a set never saved gets its samples.
  expect(mcp.mcpServers["audial-live"].env.AUDIAL_WORK_DIR).toBe(first.cwd);
  song = path.join(home, "Music", "song.mid");
  fs.mkdirSync(path.dirname(song), { recursive: true });
  fs.writeFileSync(song, "old bytes");
});
test.afterEach(async () => { await app.close(); await live.stop(); });

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
function writeRecord(rec: { id: string }): void {
  const p = path.join(undoDir, "actions", `${rec.id}.json`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(`${p}.tmp`, JSON.stringify(rec, null, 2));
  fs.renameSync(`${p}.tmp`, p);
}

/** The tool server's export_midi over `song`: keep the old file, write the pending record, write the file, close the
 * record (unless it's interrupted), then log the call's end (unless `running`: the call hasn't ended yet). */
async function exportOver(bytes: string, o: { interrupted?: boolean; running?: boolean } = {}): Promise<string> {
  const now = Date.now();
  const id = `a-${now}-${crypto.randomBytes(3).toString("hex")}`;
  const ev = { type: "tool", call: 1, tool: "export_midi", title: "Export MIDI", kind: "write" };
  await hubPost(home, "/log", { ...ev, phase: "start", args: { file: song }, ts: now / 1000 });
  const old = fs.readFileSync(song);
  const copy = `copies/${id}/0`;
  fs.mkdirSync(path.join(undoDir, "copies", id), { recursive: true });
  fs.copyFileSync(song, path.join(undoDir, copy));
  const rec = { v: 1, id, at: now, status: "pending", source: "audial-live", tool: "export_midi", title: "Export MIDI", turn: null, call: 1,
    files: [{ path: song, before: { exists: true, sha256: sha(old), size: old.length, copy }, after: { exists: false } as object }],
    live: [], irreversible: [], undone: null, undoOf: null };
  writeRecord(rec);
  fs.writeFileSync(song, bytes);
  if (o.running) return id;
  const end = { ...ev, phase: "end", ok: true, ms: 5, summary: "{}", ts: Date.now() / 1000 };
  if (o.interrupted) {
    await hubPost(home, "/log", { ...end, undo_error: "couldn't close the record" });
    return id;
  }
  rec.status = "done";
  rec.files[0].after = { exists: true, sha256: sha(Buffer.from(bytes)), size: Buffer.byteLength(bytes) };
  writeRecord(rec);
  await hubPost(home, "/log", { ...end, undo: { id, files: 1, live: 0 } });
  return id;
}

const contents = () => fs.readFileSync(song, "utf8");

test("an export that overwrote a file is undone from History, and stays undone after a restart", async () => {
  await exportOver("new bytes");
  const history = w.getByTestId("history");
  await expect(history).toContainText("Export MIDI");
  await expect(w.getByTestId("card").getByRole("button", { name: "Undo", exact: true })).toBeVisible();

  await history.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(contents).toBe("old bytes");
  await expect(history).toContainText("Undone");
  await expect(history.getByRole("button", { name: "Redo" })).toBeVisible();
  await expect(w.getByTestId("card")).toContainText("Undone"); // the card follows
  // Claude hears about it with its next prompt.
  expect(await hubPost(home, "/hook/claude/prompt", { prompt: "next" })).toContain('The user undid "Export MIDI" from the app');

  // An action from 31 days ago, kept with its copy: the next start prunes it.
  const oldAt = Date.now() - 31 * 86400000;
  const oldId = `a-${oldAt}-0a0a0a`;
  fs.mkdirSync(path.join(undoDir, "copies", oldId), { recursive: true });
  fs.writeFileSync(path.join(undoDir, "copies", oldId, "0"), "ancient");
  writeRecord({ v: 1, id: oldId, at: oldAt, status: "done", source: "audial-live", tool: "export_audio", title: "Export audio", turn: null,
    call: 1, files: [], live: [], irreversible: [], undone: null, undoOf: null } as { id: string });

  await app.close();
  await start();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(2);
  expect(fs.existsSync(path.join(undoDir, "actions", `${oldId}.json`))).toBe(false);
  expect(fs.existsSync(path.join(undoDir, "copies", oldId))).toBe(false);
  await expect(w.getByTestId("history")).toContainText("Export MIDI");
  await expect(w.getByTestId("history")).not.toContainText("Export audio");
  await expect(w.getByTestId("history")).toContainText("Undone");
  // Redo, after the restart: the export's bytes come back.
  await w.getByTestId("history").getByRole("button", { name: "Redo" }).click();
  await expect.poll(contents).toBe("new bytes");
  await expect(w.getByTestId("history").getByRole("button", { name: "Undo", exact: true })).toBeVisible();
  expect(await hubPost(home, "/hook/claude/prompt", { prompt: "and now" })).toContain('The user redid "Export MIDI" from the app, so it\'s in place again.');
});

test("a file changed since asks first; Cancel leaves it, Undo anyway puts the old one back", async () => {
  await exportOver("new bytes");
  fs.writeFileSync(song, "my later edit");
  const history = w.getByTestId("history");
  await history.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(history).toContainText("Changed since then:");
  await expect(history).toContainText(`${song}: it changed since`);
  await expect(history).toContainText("Undo anyway can be undone too.");
  await history.getByRole("button", { name: "Cancel" }).click();
  await expect(history).not.toContainText("Changed since then:");
  expect(contents()).toBe("my later edit");

  await history.getByRole("button", { name: "Undo", exact: true }).click();
  await history.getByRole("button", { name: "Undo anyway" }).click();
  await expect.poll(contents).toBe("old bytes");
  await history.getByRole("button", { name: "Redo" }).click();
  await expect.poll(contents).toBe("my later edit"); // the later edit was kept
});

test("an unfinished action is in progress while its call runs, then interrupted; its Undo asks first", async () => {
  await exportOver("half", { running: true });
  await w.reload(); // History reads the history again, mid-call
  const history = w.getByTestId("history");
  // Its own call is still running: the record may still be being written, so there's no Undo yet.
  await expect(history).toContainText("In progress…");
  await expect(history).not.toContainText("Interrupted");
  await expect(history.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  // The call ends without closing its record: interrupted. Another call running meanwhile doesn't hold it back.
  const ev = { type: "tool", tool: "export_midi", title: "Export MIDI", kind: "write" };
  await hubPost(home, "/log", { ...ev, call: 1, phase: "end", ok: true, ms: 5, summary: "{}", undo_error: "couldn't close the record", ts: Date.now() / 1000 });
  await hubPost(home, "/log", { ...ev, call: 2, phase: "start", args: {}, ts: Date.now() / 1000 });
  await expect(history).toContainText("Interrupted: this may be half done. Undo puts back what it changed.");
  await history.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(history).toContainText("Changed since then:");
  await expect(history).toContainText(`${song}: this step was interrupted, so Assist can't tell what changed since`);
  expect(contents()).toBe("half");
  await history.getByRole("button", { name: "Undo anyway" }).click();
  await expect.poll(contents).toBe("old bytes");
  await expect(history).toContainText("Undone");
});

// ---- Live's part, on fake Live --------------------------------------------------------------------------------------

const BASS = { track: { index: 1, name: "Bass", kind: "midi" } };
const VOLUME = "Bass/mixer_device.volume.value"; // where fake Live keeps Bass's volume

/** The tool server's write tool that changed the set in Live: its record, closed with what Live's undo.end said it
 * changed (as undo_store.py writes it), then the call's log events. */
async function changedLive(title: string, tool: string, changes: object[], call = 2): Promise<string> {
  const now = Date.now();
  const id = `a-${now}-${crypto.randomBytes(3).toString("hex")}`;
  const ev = { type: "tool", call, tool, title, kind: "write" };
  await hubPost(home, "/log", { ...ev, phase: "start", args: {}, ts: now / 1000 });
  writeRecord({ v: 1, id, at: now, status: "done", source: "audial-live", tool, title, turn: null, call, files: [], live: changes,
    irreversible: [], undone: null, undoOf: null } as { id: string });
  await hubPost(home, "/log", { ...ev, phase: "end", ok: true, ms: 5, summary: "{}", undo: { id, files: 0, live: changes.length }, ts: Date.now() / 1000 });
  return id;
}

test("a volume the user changed again asks first; Undo anyway sets it back, and Redo returns it", async () => {
  live.values[VOLUME] = 0.5; // the tool set Bass's volume from 0.85 to 0.5
  await changedLive("Set tracks", "set_tracks", [{ unit: "track", at: BASS, kind: "set", path: "mixer_device.volume.value", before: 0.85, after: 0.5 }]);
  live.values[VOLUME] = 0.7; // and the user changed it again
  const history = w.getByTestId("history");
  await expect(history).toContainText("Set tracks");

  await history.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(history).toContainText("Changed since then:");
  await expect(history).toContainText("Bass: volume: it's 0.7 now, not 0.5 as Assist left it");
  expect(live.values[VOLUME]).toBe(0.7);

  await history.getByRole("button", { name: "Undo anyway" }).click();
  await expect.poll(() => live.values[VOLUME]).toBe(0.85);
  await expect(history).toContainText("Undone");
  await history.getByRole("button", { name: "Redo" }).click();
  await expect.poll(() => live.values[VOLUME]).toBe(0.7); // the user's own change is back
  await expect(history.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
  // The app's own connection undid it each time: asked, forced, then Redo.
  const applies = live.calls.filter((c) => c.op === "undo.apply");
  expect(applies.map((c) => [c.client, c.args.force])).toEqual([["audial-app", false], ["audial-app", true], ["audial-app", false]]);
  // And after each that changed the set, Live takes it as the baseline: the next message doesn't report it as the user's.
  const ops = live.calls.map((c) => c.op);
  const forced = ops.indexOf("undo.apply", ops.indexOf("undo.apply") + 1);
  expect(ops.indexOf("mirror.mark", forced)).toBeGreaterThan(forced);
});

test("an undo Live did but couldn't record says Redo can't put it back, in plain words", async () => {
  live.values[VOLUME] = 0.5;
  await changedLive("Set tracks", "set_tracks", [{ unit: "track", at: BASS, kind: "set", path: "mixer_device.volume.value", before: 0.85, after: 0.5 }]);
  live.applyFails = { code: "NOT_RECORDED", message: "The undo went through, but Assist couldn't read what it changed in Live (KeyError('mixer'))." };
  const history = w.getByTestId("history");
  await history.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(history).toContainText("Undone");
  await expect(history).toContainText("Assist couldn't record what this undo changed in Live, so Redo can't put that back.");
  await expect(history.getByRole("button", { name: "Redo" })).toHaveCount(0); // nothing it could put back
  await expect(history).not.toContainText("KeyError");
  await expect(history.locator(".card")).toHaveCount(1); // the undo shows on its action, not as a row of its own
  expect(live.values[VOLUME]).toBe(0.85);
});

test("a change Live can't put back says so, and doesn't offer Undo anyway", async () => {
  await changedLive("Set tracks", "set_tracks", [{ unit: "track", at: BASS, kind: "set", path: "mixer_device.volume.value", before: 0.85, after: 0.5 }]);
  const history = w.getByTestId("history"); // fake Live has no Bass now
  await history.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(history).toContainText("Part of this can't be undone:");
  await expect(history).toContainText("Bass: volume: Assist can't find it now, so it can't put it back.");
  await expect(history.getByRole("button", { name: "Undo anyway" })).toHaveCount(0);
  await expect(history).not.toContainText("Undo anyway can be undone too.");
  await history.getByRole("button", { name: "Close" }).click();
  await expect(history).not.toContainText("Part of this can't be undone:");
});

test("what Assist kept instead of deleting is removed for good on request, and the action that kept it can't be undone after", async () => {
  const kept = (name: string, index: number, action: string) => ({ track: { index, name, kind: "midi" }, kept: { action, at: { track: { index, name, kind: "midi" } } } });
  const id = `a-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  live.kept = { tracks: [kept("Bass", 1, id), kept("Lead", 2, id)], devices: [{ ...kept("Keys", 0, id), device: [0], names: ["Reverb"] }] };
  const before = { mute: false, solo: false, fold_state: 0, "view.is_collapsed": false };
  const changes = ["Bass", "Lead"].map((name, index) => ({ unit: "track", at: { track: { index: index + 1, name, kind: "midi" } }, kind: "kept", path: "",
    before, after: { ...before, mute: true, kept: { action: id } } }));
  const ev = { type: "tool", call: 3, tool: "delete_tracks", title: "Delete tracks", kind: "destructive" };
  await hubPost(home, "/log", { ...ev, phase: "start", args: {}, ts: Date.now() / 1000 });
  writeRecord({ v: 1, id, at: Date.now(), status: "done", source: "audial-live", tool: "delete_tracks", title: "Delete tracks", turn: null, call: 3,
    files: [], live: changes, irreversible: [], undone: null, undoOf: null } as { id: string });
  await hubPost(home, "/log", { ...ev, phase: "end", ok: true, ms: 5, summary: "{}", undo: { id, files: 0, live: 2 }, ts: Date.now() / 1000 });

  const row = w.getByTestId("kept");
  await expect(row).toContainText("Kept for undo: 2 tracks, 1 device (muted or switched off).");
  await row.getByRole("button", { name: "Remove for good…" }).click();
  await expect(row).toContainText("Remove them from the set? Live's Undo (⌘Z) still works right after, but Assist can no longer undo the actions that kept them.");
  await row.getByRole("button", { name: "Cancel" }).click();
  expect(live.calls.some((c) => c.op === "undo.purge_kept")).toBe(false);

  await row.getByRole("button", { name: "Remove for good…" }).click();
  await row.getByRole("button", { name: "Remove for good", exact: true }).click();
  await expect(w.getByTestId("kept")).toHaveCount(0); // nothing kept any more
  const purge = live.calls.find((c) => c.op === "undo.purge_kept")!;
  expect(purge.client).toBe("audial-app");
  expect(purge.args.items.map((x: { track: { name: string } }) => x.track.name)).toEqual(["Bass", "Lead", "Keys"]);
  const history = w.getByTestId("history");
  await expect(history).toContainText("Removed for good by you");
  await expect(history.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  expect(JSON.parse(fs.readFileSync(path.join(undoDir, "actions", `${id}.json`), "utf8"))).toMatchObject({ purged: true, problem: "Removed for good by you" });
});
