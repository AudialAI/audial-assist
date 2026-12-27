import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, hubPath, launch, tempHome, openDialog } from "./helpers";

let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive; let app: ElectronApplication; let w: Page;

function post(url: string, body: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: hubPath(home), path: url, method: "POST" }, (res) => {
      let t = ""; res.on("data", (d) => (t += d)); res.on("end", () => resolve(t));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test.beforeEach(async () => {
  home = tempHome();
  f = fakeBin(home);
  const sdir = appDir(home);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "settings.json"), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "terminal" }));
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
  app = await launch(home, appEnv(home, f));
  w = await app.firstWindow();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(1);
});
test.afterEach(async () => { await app.close(); await live.stop(); });

/** A write tool that turned `track`'s volume from `before` to `after` in Live: its history record, written where the
 * app told the Live tool server to keep the set's history (as undo_store.py writes it), and the call's log events. */
async function turnedDown(call: number, title: string, track: string, before: number, after: number): Promise<void> {
  const first = agentStarts(f.agentLog)[0];
  const mcp = JSON.parse(fs.readFileSync(first.args[first.args.indexOf("--mcp-config") + 1], "utf8"));
  const dir = mcp.mcpServers["audial-live"].env.AUDIAL_UNDO_DIR;
  const now = Date.now() + call; // a later call is newer, even within one millisecond
  const id = `a-${now}-${crypto.randomBytes(3).toString("hex")}`;
  const change = { unit: "track", at: { track: { index: call, name: track, kind: "midi" } }, kind: "set", path: "mixer_device.volume.value", before, after };
  const ev = { type: "tool", call, tool: "set_tracks", title, kind: "write" };
  await post("/log", { ...ev, phase: "start", args: { track }, ts: now / 1000 });
  live.values[`${track}/mixer_device.volume.value`] = after;
  const rec = { v: 1, id, at: now, status: "done", source: "audial-live", tool: "set_tracks", title, turn: null, call, files: [], live: [change],
    irreversible: [], undone: null, undoOf: null };
  fs.mkdirSync(path.join(dir, "actions"), { recursive: true });
  fs.writeFileSync(path.join(dir, "actions", `${id}.json`), JSON.stringify(rec));
  await post("/log", { ...ev, phase: "end", ok: true, ms: 5, summary: "{}", undo: { id, files: 0, live: 1 }, ts: Date.now() / 1000 });
}
const volume = (track: string) => live.values[`${track}/mixer_device.volume.value`];

test("the strip follows Live, tool calls become cards, and Undo this turn undoes each of its actions, newest first", async () => {
  live.setState({ tempo: 124, name: "Sunrise", selected_track: { index: 1, name: "Bass", kind: "midi" } });
  await expect(w.getByTestId("live-strip")).toContainText("Sunrise");
  await expect(w.getByTestId("live-strip")).toContainText("124 BPM");
  await expect(w.getByTestId("live-strip")).toContainText("Bass");

  expect(await post("/hook/claude/prompt", { prompt: "hi" })).toContain("124 BPM");
  live.setState({ turn: { open: "t1", last: null } });
  await turnedDown(1, "Turn the bass down", "Bass", 0.85, 0.5);
  await turnedDown(2, "Turn the pad down", "Pad", 0.7, 0.25);
  await expect(w.getByTestId("card").first()).toContainText("Turn the bass down");
  const undo = w.getByRole("button", { name: "Undo this turn" });
  await expect(w.getByTestId("history")).toContainText("Turn the pad down");
  await expect(undo).toHaveCount(0); // not while the turn is still going
  await post("/hook/claude/stop", {});
  await expect.poll(() => live.calls.some((c) => c.op === "mirror.turn_end")).toBe(true); // the set is kept as it ended
  await expect(undo).toBeVisible();
  await undo.click();
  await expect.poll(() => [volume("Bass"), volume("Pad")]).toEqual([0.85, 0.7]);
  await expect(w.getByText("Undone. Each action's Redo brings it back.")).toBeVisible();
  // Through the history, newest first, by the app's own connection; Live's own turn undo is never asked for.
  const applies = live.calls.filter((c) => c.op === "undo.apply");
  expect(applies.map((c) => [c.client, c.args.changes[0].at.track.name])).toEqual([["audial-app", "Pad"], ["audial-app", "Bass"]]);
  expect(live.calls.some((c) => c.op === "turn.undo")).toBe(false);
  // What the undo put back isn't reported as the producer's edits: Live is marked again after it, keeping what the
  // producer changed before it (held just before) for the next message.
  const ops = live.calls.map((c) => c.op);
  const lastApply = ops.lastIndexOf("undo.apply");
  expect(live.calls[ops.lastIndexOf("mirror.mark")]).toMatchObject({ args: { keep: true } });
  expect(ops.lastIndexOf("mirror.mark")).toBeGreaterThan(lastApply);
  expect(live.calls[ops.lastIndexOf("mirror.mark", lastApply)]).toMatchObject({ args: { hold: true } });
  await expect(undo).toHaveCount(0);
  await expect(w.locator(".turn-head")).toContainText("undone");
  // Claude hears about each with its next prompt, by its title in History, once.
  const next = await post("/hook/claude/prompt", { prompt: "now what" });
  expect(next).toContain('The user undid "Turn the pad down" from the app and it\'s back as it was.');
  expect(next).toContain('The user undid "Turn the bass down" from the app and it\'s back as it was.');
  expect(await post("/hook/claude/prompt", { prompt: "and now" })).not.toContain("The user undid");
});

test("a turn that stops at a change since is undone the rest of the way one action at a time", async () => {
  live.setState({ turn: { open: "t1", last: null } });
  await turnedDown(1, "Turn the bass down", "Bass", 0.85, 0.5);
  await turnedDown(2, "Turn the pad down", "Pad", 0.7, 0.25);
  await post("/hook/claude/stop", {});
  live.values["Bass/mixer_device.volume.value"] = 0.6; // the producer moved the bass again
  await w.getByRole("button", { name: "Undo this turn" }).click();
  // The newest is undone; the bass changed since, so Undo this turn stops there and says to go one action at a time.
  await expect(w.getByText('Undo this turn stopped at "Turn the bass down", which changed since. Undo what\'s left one action at a time: each shows what changed first.')).toBeVisible();
  await expect.poll(() => [volume("Bass"), volume("Pad")]).toEqual([0.6, 0.7]);
  await expect(w.locator(".turn-head")).toContainText("Partly undone. Undo the rest one action at a time.");
  await expect(w.getByRole("button", { name: "Undo this turn" })).toHaveCount(0);
  const bass = w.getByTestId("card").filter({ hasText: "Turn the bass down" });
  await bass.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(bass).toContainText("Bass: volume: it's 0.6 now, not 0.5 as Assist left it");
  await bass.getByRole("button", { name: "Undo anyway" }).click();
  await expect.poll(() => volume("Bass")).toBe(0.85);
  await expect(w.locator(".turn-head")).toContainText("undone");
  await expect(w.locator(".turn-head")).not.toContainText("Partly");
});

test("a reply that only changed a file in the work folder gets Undo this turn, which takes it back", async () => {
  const work = agentStarts(f.agentLog)[0].cwd; // the set's work folder, where the terminal's turn is recorded
  await post("/hook/claude/prompt", { prompt: "write the notes" }); // the turn starts: the folder as it is now
  const made = path.join(work, "notes.txt");
  fs.writeFileSync(made, "the assistant's notes"); // its own command or file edit; no Live tool runs
  await post("/hook/claude/stop", {});
  const action = w.getByTestId("turn-action");
  await expect(action).toContainText("Changes made in the terminal");
  await w.getByRole("button", { name: "Undo this turn" }).click();
  await expect.poll(() => fs.existsSync(made)).toBe(false); // kept in History, so Redo can bring it back
  await expect(w.locator(".turn-head")).toContainText("undone");
  await expect(action.getByRole("button", { name: "Redo" })).toBeVisible();
  expect(await post("/hook/claude/prompt", { prompt: "next" })).toContain('The user undid "Changes made in the terminal" from the app');
});

test("edits the producer made while the assistant worked come with the next prompt, once", async () => {
  live.setState({ turn: { open: "t1", last: null } });
  await post("/log", { type: "tool", phase: "start", call: 1, tool: "set_tracks", title: "Change tracks", kind: "write", ts: Date.now() / 1000 });
  await post("/log", { type: "tool", phase: "end", call: 1, tool: "set_tracks", title: "Change tracks", kind: "write", ok: true, ms: 5, ts: Date.now() / 1000 });
  live.duringAtTurnEnd = ['Track #9002 "Kick": soloed'];
  await post("/hook/claude/stop", {});
  await expect.poll(() => live.calls.some((c) => c.op === "mirror.turn_end")).toBe(true);
  live.mirrorLines = ["Tempo 120 → 124 BPM"];
  const ctx = await post("/hook/claude/prompt", { prompt: "next" });
  expect(ctx).toContain("While you were replying, the producer also changed this in Live:");
  expect(ctx).toContain("soloed");
  expect(ctx).toContain("Since your last reply, the producer changed this in Live:");
  expect(ctx).toContain("Tempo 120 → 124 BPM");
  expect(await post("/hook/claude/prompt", { prompt: "again" })).not.toContain("While you were replying");
});

test("what the agent printed before the window (re)loaded still shows", async () => {
  await expect(w.getByTestId("terminal")).toContainText("fake claude ready");
  await w.reload();
  await expect(w.getByTestId("terminal")).toContainText("fake claude ready");
});

test("another set in Live starts with no cards", async () => {
  await post("/log", { type: "tool", phase: "start", call: 1, tool: "create_tracks", title: "Create tracks", kind: "write", args: {}, ts: Date.now() / 1000 });
  await expect(w.getByTestId("card")).toHaveCount(1);
  live.setState({ set_id: "b2b2b2b2b2b2", name: "Other song" });
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(2);
  await expect(w.getByTestId("card")).toHaveCount(0);
  await expect(w.getByText("What the assistant changes shows up here, reply by reply.")).toBeVisible();
});

test("while an export plays, its card shows the bars, the time left and the progress", async () => {
  await post("/log", { type: "tool", phase: "start", call: 1, tool: "export_audio", title: "Export audio", kind: "write",
    args: { file: "/tmp/x.wav", start_bar: 1, end_bar: 9 }, ts: Date.now() / 1000 });
  live.setState({ playing: true, position: 16, tempo: 120, signature: [4, 4] });
  const p = w.getByTestId("playing");
  await expect(p).toContainText("Live is playing bars 1–9 (0:08 left)");
  await expect(p.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
});

test("when the assistant presses play, its card says Live is playing and can stop it", async () => {
  await post("/log", { type: "tool", phase: "start", call: 1, tool: "transport", title: "Transport", kind: "write", args: { action: "play" }, ts: Date.now() / 1000 });
  await post("/log", { type: "tool", phase: "end", call: 1, tool: "transport", title: "Transport", kind: "write", ok: true, ms: 3, summary: "", ts: Date.now() / 1000 });
  live.setState({ playing: true, position: 0 });
  const now = w.getByTestId("playing-now");
  await expect(now).toContainText("Live is playing");
  await now.getByRole("button", { name: "Stop" }).click();
  await expect.poll(() => live.calls.filter((c) => c.op === "lom.call").map((c) => c.args.method)).toContain("stop_playing");
  live.setState({ playing: false });
  await expect(now).toHaveCount(0);
  live.setState({ playing: true }); // the producer plays the song themselves: not the assistant's playback
  await new Promise((r) => setTimeout(r, 300));
  await expect(now).toHaveCount(0);
});

test("no Stop button while an export is playing", async () => {
  await post("/log", { type: "tool", phase: "start", call: 1, tool: "transport", title: "Transport", kind: "write", args: { action: "play" }, ts: Date.now() / 1000 });
  await post("/log", { type: "tool", phase: "end", call: 1, tool: "transport", title: "Transport", kind: "write", ok: true, ms: 3, summary: "", ts: Date.now() / 1000 });
  live.setState({ playing: true, position: 0 });
  await expect(w.getByTestId("playing-now")).toBeVisible();
  await post("/log", { type: "tool", phase: "start", call: 2, tool: "export_audio", title: "Export audio", kind: "write", args: { file: "/tmp/x.wav", start_bar: 1, end_bar: 9 }, ts: Date.now() / 1000 });
  await expect(w.getByTestId("playing")).toBeVisible();
  await expect(w.getByTestId("playing-now")).toHaveCount(0);
});

test("quick actions paste a prompt without pressing Enter", async () => {
  await w.getByRole("button", { name: "Export" }).click();
  await expect.poll(() => { try { return fs.readFileSync(f.agentLog + ".input", "utf8"); } catch { return ""; } })
    .toContain("Export a master and stems for the whole arrangement");
  expect(fs.readFileSync(f.agentLog + ".input", "utf8")).not.toMatch(/\r$/);
});

test("the strip turns red when Live goes away, and recovers", async () => {
  await expect(w.getByTestId("live-strip")).not.toContainText("Live isn't connected");
  await live.stop();
  await expect(w.getByTestId("live-strip")).toContainText("Live isn't connected", { timeout: 3000 });
  await live.start();
  await expect(w.getByTestId("live-strip")).not.toContainText("Live isn't connected", { timeout: 5000 });
});

test("Switch AI starts the other agent in the same workspace; Codex in the chat view though the terminal is chosen", async () => {
  await w.getByRole("button", { name: "Switch AI" }).click();
  await w.getByRole("button", { name: /^Codex/ }).click();
  await expect.poll(() => agentStarts(f.agentLog).map((s) => s.name)).toEqual(["claude", "codex"]);
  const [a, b] = agentStarts(f.agentLog);
  expect(b.cwd).toBe(a.cwd);
  // The saved choice is the terminal (beforeEach), but Codex runs only in the chat view, where every change can be undone.
  expect(b.args[0]).toBe("app-server");
  expect(b.env.CODEX_HOME).toBe(path.join(appDir(home), "codex")); // the app's own Codex home, never the user's
  await expect(w.getByTestId("composer").getByRole("textbox")).toHaveAttribute("placeholder", "Message Codex…");
  await expect(w.getByTestId("terminal")).toHaveCount(0);
  const dialog = await openDialog(w, "Settings");
  await expect(dialog).toContainText("Codex runs in the chat view so every change can be undone.");
  await expect(dialog.getByRole("radio", { name: /Terminal/ })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Restart the assistant to apply" })).toHaveCount(0);
  expect(JSON.parse(fs.readFileSync(path.join(appDir(home), "settings.json"), "utf8")).chatStyle).toBe("terminal"); // kept for the others
});

test("Settings changes the freedom mode (applied on restart) and Open with Live", async () => {
  const dialog = await openDialog(w, "Settings");
  await dialog.getByLabel("Ask before every change").check();
  await dialog.getByRole("button", { name: "Restart the assistant to apply" }).click();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(2);
  const ws = agentStarts(f.agentLog)[1].cwd;
  const cfg = path.join(appDir(home), "agents", path.basename(ws));
  const st = JSON.parse(fs.readFileSync(path.join(cfg, "claude-settings.json"), "utf8"));
  expect(st.permissions.ask).toContain("mcp__audial-live__create_tracks");
  expect(JSON.parse(fs.readFileSync(path.join(appDir(home), "settings.json"), "utf8")).freedom).toBe("ask");
  await w.getByRole("button", { name: "Settings" }).click();
  await w.getByRole("dialog", { name: "Settings" }).getByLabel("Open Audial Assist when Live starts").check();
  await expect.poll(() => fs.existsSync(path.join(home, ".audial", "live", "open-app.json"))).toBe(true);
});

async function pickFiles(files: string[]): Promise<void> {
  await app.evaluate(({ dialog }, list) => {
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: list });
  }, files);
  await w.getByRole("button", { name: "Add files…" }).click();
}
const typed = () => { try { return fs.readFileSync(f.agentLog + ".input", "utf8"); } catch { return ""; } };

test("added audio files offer the Audial tools and importing; the choice goes into the prompt", async () => {
  const dir = path.join(home, "Downloads");
  fs.mkdirSync(dir, { recursive: true });
  const files = ["kick #1.wav", "snare.wav"].map((n) => path.join(dir, n));
  for (const p of files) fs.writeFileSync(p, "RIFF");
  await pickFiles(files);
  const tray = w.getByTestId("attachments");
  await expect(tray).toContainText("kick #1.wav");
  await expect(tray).toContainText("snare.wav");
  await expect(tray.getByRole("button", { name: /Split stems/ })).toBeVisible();
  await tray.getByRole("button", { name: "Import onto new tracks" }).click();
  await expect.poll(typed).toContain(`Import each of these onto its own new audio track at bar 1: "${files[0]}", "${files[1]}".`);
  expect(typed()).not.toMatch(/\r$/);
  await expect(tray).toHaveCount(0);
});

test("an image goes into the message, for the assistant to look at", async () => {
  const img = path.join(home, "mixer.png");
  fs.writeFileSync(img, "png");
  await pickFiles([img]);
  const tray = w.getByTestId("attachments");
  await expect(tray.getByRole("button")).toHaveText(["", "Add to my message", "Cancel"]); // the first is the chip's drawn x (named "Remove ...")
  await tray.getByRole("button", { name: "Add to my message" }).click();
  await expect.poll(typed).toContain(`"${img}" `);
});

test("dragging files over the window, terminal included, shows where they'll go; dropping never navigates away", async () => {
  const dt = await w.evaluateHandle(() => { const d = new DataTransfer(); d.items.add(new File(["x"], "take.wav")); return d; });
  const term = w.getByTestId("terminal");
  await term.dispatchEvent("dragenter", { dataTransfer: dt });
  await expect(w.getByText("Drop files for the assistant")).toBeVisible();
  await term.dispatchEvent("drop", { dataTransfer: dt });
  await expect(w.getByText("Drop files for the assistant")).toHaveCount(0);
  expect(w.url()).toMatch(/renderer\/index\.html$/);
});

test("Escape closes the file strip and isn't sent to the assistant", async () => {
  const img = path.join(home, "mixer.png");
  fs.writeFileSync(img, "png");
  await pickFiles([img]);
  await expect(w.getByTestId("attachments")).toBeVisible();
  await w.getByTestId("terminal").click();
  const before = typed();
  await w.keyboard.press("Escape");
  await expect(w.getByTestId("attachments")).toHaveCount(0);
  await new Promise((r) => setTimeout(r, 300));
  expect(typed()).toBe(before);
});
