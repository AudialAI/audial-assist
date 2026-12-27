// The chat view: the app draws the assistant's structured output as a chat (fake CLIs from test/fakes/fake-chat-*.mjs).
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "../../src/shared/types";
import { FakeLive } from "../fakes/fake-live";
import { agentStarts, appEnv, fakeBin } from "./fakes";
import { appDir, launch, logsDir, tempHome, WIN, openDialog } from "./helpers";

let home: string; let f: ReturnType<typeof fakeBin>; let live: FakeLive; let app: ElectronApplication | null = null; let w: Page;
let errors: string[] = []; // the window's console errors and uncaught exceptions: there should be none

const settingsFile = () => path.join(appDir(home), "settings.json");

/** Launch the app for an onboarded user whose assistant shows as a chat, and wait for the assistant to start. */
async function start(agent: AgentId = "claude", env: Record<string, string> = {}, wait = true): Promise<void> {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify({ agent, freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
  await open(env, wait);
}

async function open(env: Record<string, string> = {}, wait = true): Promise<void> {
  const before = agentStarts(f.agentLog).length;
  app = await launch(home, appEnv(home, f, env));
  w = await app.firstWindow();
  w.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  w.on("pageerror", (e) => errors.push(e.message));
  if (wait) await expect.poll(() => agentStarts(f.agentLog).length).toBeGreaterThan(before);
}

test.beforeEach(async () => {
  errors = [];
  home = tempHome();
  f = fakeBin(home);
  live = new FakeLive(path.join(home, ".audial", "live", "session.json"));
  await live.start();
});
test.afterEach(async () => {
  await app?.close();
  app = null;
  await live.stop();
  expect(errors).toEqual([]);
});

const composer = () => w.getByTestId("composer");
const box = () => composer().getByRole("textbox");
const chips = () => composer().getByTestId("file-chip");
const reply = (text: string) => w.getByTestId("msg-assistant").filter({ hasText: text });

/** Type a message and press Enter, once the assistant is ready and not replying. */
async function say(text: string): Promise<void> {
  await expect(box()).toBeEnabled();
  await expect(composer().getByRole("button", { name: "Stop" })).toHaveCount(0);
  await box().fill(text);
  await box().press("Enter");
}

test("a message streams in as a chat reply, and the turn ends", async () => {
  await start();
  await expect(w.getByText("What are we making?")).toBeVisible();
  await expect(box()).toHaveAttribute("placeholder", "Message Claude Code…");
  await say("hello");
  await expect(w.getByTestId("msg-user")).toContainText("hello");
  await expect(w.getByTestId("msg-assistant")).toContainText("Hi from fake claude");
  await expect(w.getByTestId("msg-assistant")).not.toContainText("Claude Code"); // no name or logo above a reply
  await expect(w.getByTestId("msg-assistant").locator(".logo")).toHaveCount(0);
  await expect(composer().getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(composer().getByRole("button", { name: "Send" })).toBeVisible();
  await expect(box()).toBeEnabled();
  await expect(box()).toBeFocused();
  await expect(box()).toHaveValue("");
  await expect(w.getByText("What are we making?")).toHaveCount(0);
  expect(agentStarts(f.agentLog)[0].args).toContain("--input-format");
  // The chat replaces the terminal, and the message box's attach button replaces Add files.
  await expect(w.getByTestId("terminal")).toHaveCount(0);
  await expect(w.getByTestId("add-files")).toHaveCount(0);
});

test("while Live isn't connected, the message box waits for it (never a terminal)", async () => {
  await live.stop(); // no set open in Live: the assistant waits for one
  await start("claude", {}, false);
  await expect(box()).toHaveAttribute("placeholder", "Waiting for Ableton Live…");
  await expect(box()).toBeEnabled(); // typing can start; a message waits for the assistant
  await new Promise((r) => setTimeout(r, 500));
  await expect(w.getByTestId("terminal")).toHaveCount(0);
  await expect(composer()).toBeVisible();
  const strip = w.getByTestId("live-strip");
  await expect(strip.getByRole("button", { name: "Settings" })).toHaveCount(1);
  await expect(strip.getByRole("button", { name: "Hide side panel" })).toBeVisible(); // the panel toggle is there too
});

test("the side panel collapses to the right, and stays collapsed after a relaunch", async () => {
  await start();
  const panel = w.getByRole("complementary", { name: "Side panel" });
  await expect(panel.getByRole("heading", { name: "Quick actions" })).toBeVisible();
  const chatWidth = await w.locator(".chat").evaluate((e) => e.getBoundingClientRect().width);
  await w.getByRole("button", { name: "Hide side panel" }).click();
  await expect(panel).toBeHidden();
  await expect(panel.getByRole("button").first()).toBeHidden(); // its buttons can't be reached with Tab either
  await expect.poll(() => w.locator(".chat").evaluate((e) => e.getBoundingClientRect().width)).toBeGreaterThan(chatWidth + 250);
  const show = w.getByRole("button", { name: "Show side panel" });
  await expect(show).toBeVisible();

  await app!.close();
  await open();
  await expect(w.getByRole("complementary", { name: "Side panel" })).toBeHidden();
  await w.getByRole("button", { name: "Show side panel" }).click();
  await expect(w.getByRole("complementary", { name: "Side panel" }).getByRole("heading", { name: "Quick actions" })).toBeVisible();
  await expect(w.getByRole("button", { name: "Hide side panel" })).toBeVisible();
});

test("a collapsed side panel shows a dot when a notice is waiting in it", async () => {
  await start();
  await w.getByRole("button", { name: "Hide side panel" }).click();
  await say("crash"); // the fake assistant exits: a notice with Restart lands in the panel
  await expect(w.getByRole("button", { name: "Show side panel (1 notice)" })).toBeVisible();
  await w.getByRole("button", { name: /^Show side panel/ }).click();
  await expect(w.getByRole("complementary", { name: "Side panel" }).getByRole("button", { name: "Restart" })).toBeVisible();
});

test("what the producer changed in Live by hand goes with their next message, once", async () => {
  await start("codex");
  await expect.poll(() => live.calls.filter((c) => c.op === "mirror.mark").length).toBeGreaterThan(0); // kept at start
  live.mirrorLines = ['Track #9002 "Bass": muted', "Tempo 120 → 124 BPM"];
  await say("hello");
  await expect(reply("Hi from fake codex")).toHaveCount(1);
  await say("again");
  await expect(w.getByTestId("msg-user")).toHaveCount(2);
  const texts = () => fs.readFileSync(f.agentLog + ".stdin", "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((m) => m.method === "turn/start").map((m) => m.params.input.find((i: any) => i.type === "text").text as string);
  await expect.poll(() => texts().length).toBe(2);
  const [first, second] = texts();
  expect(first).toMatch(/^\[Live\] Set /);
  expect(first).toContain('\nSince your last reply, the producer changed this in Live:\n- Track #9002 "Bass": muted\n- Tempo 120 → 124 BPM\n\nhello');
  expect(second).not.toContain("Since your last reply"); // already said
  await expect(w.getByTestId("msg-user").first()).toHaveText("hello"); // the chat shows only what the producer typed
});

const uvLog = () => (fs.existsSync(f.uvLog) ? fs.readFileSync(f.uvLog, "utf8") : "");
const BUNDLED = fs.readdirSync(path.join(__dirname, "..", "..", "resources", "python"))
  .find((n) => n.startsWith("audial_live-"))!.match(/^audial_live-([\d.]+)-/)![1];

test("an older Audial control surface in Live is updated in place before the assistant starts", async () => {
  live.scriptVersion = "0.0.1";
  live.reloadsTo = BUNDLED;
  await start();
  await expect.poll(() => uvLog()).toContain("audial-live install");
  expect(live.scriptVersion).toBe(BUNDLED);
  const ops = live.calls.map((c) => c.op);
  expect(ops.indexOf("dev.reload")).toBeGreaterThan(-1);
  expect(ops.indexOf("dev.reload")).toBeLessThan(ops.indexOf("mirror.mark")); // done before the assistant started
  await new Promise((r) => setTimeout(r, 300));
  await expect(w.getByText(/Restart Live to finish updating/)).toHaveCount(0);
});

test("a control surface reload that doesn't take asks for a Live restart", async () => {
  live.scriptVersion = "0.0.1"; // and stays so
  await start("claude", {}, false); // the assistant starts once the app has stopped waiting for the reload (~6 s)
  await expect(w.getByText("Restart Live to finish updating Audial's control surface.")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => agentStarts(f.agentLog).length, { timeout: 10_000 }).toBe(1);
});

test("the same or a newer control surface (a developer build) isn't touched", async () => {
  for (const v of [BUNDLED, "99.0.0"]) {
    live.scriptVersion = v;
    await start();
    await expect.poll(() => live.calls.some((c) => c.op === "dev.stats")).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(uvLog()).not.toContain("audial-live install");
    expect(live.calls.some((c) => c.op === "dev.reload")).toBe(false);
    await app!.close();
    live.calls = [];
  }
  app = null;
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("New chat closes this chat and stops its assistant, then starts an empty one", async () => {
  await start();
  await say("hello");
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  const first = agentStarts(f.agentLog)[0];
  const oldId = first.args[first.args.indexOf("--session-id") + 1];
  const oldPid = Number(fs.readFileSync(f.agentLog + ".pid", "utf8"));
  await w.getByRole("button", { name: "New chat" }).click();
  const dialog = w.getByRole("dialog", { name: "New chat" });
  await expect(dialog).toContainText("The assistant stops");
  await dialog.getByRole("button", { name: "Start a new chat" }).click();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(2);
  await expect.poll(() => alive(oldPid)).toBe(false); // the old assistant's process is gone: they never pile up
  const next = agentStarts(f.agentLog)[1];
  expect(next.args).not.toContain("--resume");
  const newId = next.args[next.args.indexOf("--session-id") + 1];
  expect(newId).toMatch(/^[0-9a-f-]{36}$/);
  expect(newId).not.toBe(oldId);
  await expect(w.getByText("What are we making?")).toBeVisible();
  await expect(w.getByTestId("msg-user")).toHaveCount(0);
  await expect(w.getByRole("dialog", { name: "New chat" })).toHaveCount(0);

  await say("hello again");
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  await w.getByRole("button", { name: "New chat" }).click();
  await w.getByRole("dialog", { name: "New chat" }).getByRole("button", { name: "Cancel" }).click();
  await expect(w.getByTestId("msg-user")).toHaveCount(1); // Cancel leaves the chat as it was
  expect(agentStarts(f.agentLog)).toHaveLength(2);

  await app!.close(); // reopening continues the new chat, not the old one
  await open();
  const third = agentStarts(f.agentLog)[2];
  expect(third.args[third.args.indexOf("--resume") + 1]).toBe(newId);
  await expect(w.getByTestId("msg-user")).toHaveText("hello again");
});

test("a question becomes Allow / Deny buttons", async () => {
  await start();
  await say("ask");
  const first = w.getByTestId("permission").first();
  await expect(first).toContainText("Run a command");
  await expect(first).toContainText("ls");
  await first.getByRole("button", { name: "Allow once" }).click();
  await expect(first).toContainText("Allowed");
  await expect(box()).toBeFocused(); // back to the message box after answering
  await expect(first.getByRole("button")).toHaveCount(0);
  const tool = w.getByTestId("tool").first();
  await expect(tool.locator(".tool-glyph.done .icon-check")).toBeVisible();
  await expect(tool).toContainText("Run a command");
  await expect(reply("Ran it.")).toHaveCount(1);
  // A click on the tool line shows what it printed.
  await tool.getByRole("button").first().click();
  await expect(tool).toContainText("file.txt");

  await say("ask");
  const second = w.getByTestId("permission").nth(1);
  await second.getByRole("button", { name: "Deny" }).click();
  await expect(second).toContainText("Denied");
  await expect(reply("Skipped.")).toHaveCount(1);
});

test("commands in a row fold into one tile: See more shows them all, See less folds them again", async () => {
  await start();
  await say("steps");
  const r = reply("All done.");
  await expect(r).toHaveCount(1);
  const stack = r.getByTestId("steps");
  await expect(stack.getByTestId("tool")).toHaveCount(1); // only the newest
  await expect(stack.getByTestId("tool")).toContainText("echo three");
  await expect(r.getByText("Thought")).toHaveCount(0); // the thought between them folds in too
  await stack.getByRole("button", { name: "See more" }).click();
  await expect(stack.getByTestId("tool")).toHaveCount(3);
  await expect(stack.getByTestId("tool").first()).toContainText("echo one");
  await expect(stack.getByText("Thought")).toBeVisible();
  await stack.getByRole("button", { name: "See less" }).click();
  await expect(stack.getByTestId("tool")).toHaveCount(1);
  await expect(stack.getByTestId("tool")).toContainText("echo three");
  // A single command has nothing to fold.
  await say("ask");
  await w.getByTestId("permission").first().getByRole("button", { name: "Allow once" }).click();
  await expect(reply("Ran it.")).toHaveCount(1);
  await expect(reply("Ran it.").getByRole("button", { name: "See more" })).toHaveCount(0);
  await expect(w.getByTestId("permission").first()).toContainText("Allowed");
});

test("each new command takes the previous one's place in the folded tile", async () => {
  await start();
  await say("steps slow");
  const now = w.getByTestId("steps").getByTestId("tool").last(); // a tile on its way out comes before it
  for (const word of ["one", "two", "three"]) {
    await expect(now).toContainText(`echo ${word}`);
    await expect(now).toHaveAttribute("data-status", "running");
    await expect(w.getByTestId("steps").getByTestId("tool")).toHaveCount(1);
  }
  await expect(reply("All done.")).toHaveCount(1);
  await expect(w.getByTestId("steps").getByTestId("tool")).toHaveCount(1);
});

test("See more stays under the pointer in a long chat, and the chat stops following the reply", async () => {
  await start();
  await say("steps 40");
  await expect(reply("All done.")).toHaveCount(1);
  const stack = w.getByTestId("steps");
  const more = stack.getByRole("button", { name: "See more" });
  const before = (await more.boundingBox())!.y;
  await more.click();
  await expect(stack.getByTestId("tool")).toHaveCount(40);
  const less = stack.getByRole("button", { name: "See less" });
  expect(Math.abs((await less.boundingBox())!.y - before)).toBeLessThan(2);
  await expect(w.getByRole("button", { name: "Scroll to the latest message" })).toBeVisible();
  await less.click();
  await expect(stack.getByTestId("tool")).toHaveCount(1);
});

test("files a reply names show under it, to drag onto a plug-in or into Live, or to show in Finder", async () => {
  await start();
  const dir = path.join(home, "Audial", "sound2serum", "run 1");
  fs.mkdirSync(dir, { recursive: true });
  const preset = path.join(dir, "other (5) [take 2].SerumPreset");
  fs.writeFileSync(preset, "x");
  await app!.evaluate(({ shell, webContents }) => {
    const g = globalThis as any;
    g.dragged = []; g.revealed = [];
    Object.getPrototypeOf(webContents.getAllWebContents()[0]).startDrag = (item: { file: string }) => { g.dragged.push(item.file); };
    shell.showItemInFolder = (p: string) => { g.revealed.push(p); };
  });
  await say(`files ${preset}`);
  const r = reply("Made it.");
  const chip = r.getByTestId("reply-file");
  await expect(chip).toHaveCount(1); // the missing file isn't offered
  await expect(chip).toContainText("other (5) [take 2].SerumPreset");
  await expect(r.getByTestId("reply-files")).toContainText("Drag onto a plug-in or into Live");
  await chip.dispatchEvent("dragstart");
  await expect.poll(() => app!.evaluate(() => (globalThis as any).dragged)).toEqual([preset]);
  await chip.click();
  await expect.poll(() => app!.evaluate(() => (globalThis as any).revealed)).toEqual([preset]);
  await expect(w.getByTestId("msg-user").getByTestId("reply-files")).toHaveCount(0); // only the assistant's replies
});

test("Always allow answers later questions for the same tool", async () => {
  await start();
  await say("mcp");
  const card = w.getByTestId("permission");
  await expect(card).toContainText("Delete tracks");
  await expect(card).not.toContainText("mcp__");
  await card.getByRole("button", { name: "Always allow" }).click();
  await expect(reply("Done.")).toHaveCount(1);
  await say("mcp");
  await expect(reply("Done.")).toHaveCount(2);
  await expect(w.getByTestId("permission")).toHaveCount(1);
});

test("a tool that runs a while shows how long it has been running, until it's done", async () => {
  await start();
  await say("longjob");
  const elapsed = w.getByTestId("tool-elapsed");
  await expect(elapsed).toHaveText(/^0:0[3-4]$/, { timeout: 4400 });
  await expect(reply("Made the pack.")).toHaveCount(1);
  await expect(elapsed).toHaveCount(0);
  await expect(w.getByTestId("tool")).toHaveAttribute("data-status", "done");
});

test("Stop ends a reply and the chat carries on", async () => {
  await start();
  await say("slow");
  await expect(reply("Working")).toHaveCount(1);
  await composer().getByRole("button", { name: "Stop" }).click();
  await expect(w.getByTestId("msg-assistant").last()).toContainText("Stopped");
  await expect(w.getByTestId("tool").first().locator(".tool-glyph.stopped .icon-square")).toBeVisible();
  await say("hello");
  await expect(reply("Hi from fake claude")).toHaveCount(1);
});

test("Escape in the message box stops a reply", async () => {
  await start();
  await say("slow");
  await expect(reply("Working")).toHaveCount(1);
  await box().press("Escape");
  await expect(w.getByTestId("msg-assistant").last()).toContainText("Stopped");
});

test("⌘. stops a reply from anywhere in the window", async () => {
  await start();
  await say("slow");
  await expect(reply("Working")).toHaveCount(1);
  await w.locator(".panel").click({ position: { x: 5, y: 5 } }); // focus out of the message box
  await expect(box()).not.toBeFocused();
  await w.keyboard.press(WIN ? "Control+." : "Meta+.");
  await expect(w.getByTestId("msg-assistant").last()).toContainText("Stopped");
});

test("the assistant's name comes from the running session, not the default assistant", async () => {
  await start();
  await expect(box()).toHaveAttribute("placeholder", "Message Claude Code…");
  await w.getByRole("button", { name: "Switch AI" }).click();
  await w.getByRole("button", { name: /^Codex/ }).click();
  await expect.poll(() => agentStarts(f.agentLog).map((x) => x.name)).toEqual(["claude", "codex"]);
  await expect(box()).toHaveAttribute("placeholder", "Message Codex…");
  await app!.close();
  // The default assistant is Claude again, but this set last used Codex: Codex starts, and the chat says so.
  fs.writeFileSync(settingsFile(), JSON.stringify({ agent: "claude", freedom: "free", openWithLive: false, onboarded: true, chatStyle: "chat" }));
  await open();
  expect(agentStarts(f.agentLog).at(-1)!.name).toBe("codex");
  await expect(box()).toHaveAttribute("placeholder", "Message Codex…");
  await say("hello");
  await expect(reply("Hi from fake codex")).toHaveCount(1);
});

test("the reply survives a window reload, once", async () => {
  await start();
  await say("slow");
  await expect(reply("Working")).toHaveCount(1);
  await w.reload();
  await expect(reply("Working")).toHaveCount(1);
  const text = await w.getByTestId("transcript").innerText();
  expect(text.split("Working").length - 1).toBe(1);
  await composer().getByRole("button", { name: "Stop" }).click();
  await expect(w.getByTestId("msg-assistant").last()).toContainText("Stopped");
});

test("a set's chat comes back when the app restarts", async () => {
  await start();
  await say("hello");
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  await expect(composer().getByRole("button", { name: "Stop" })).toHaveCount(0);
  await app!.close();
  await open();
  await expect(w.getByTestId("msg-user")).toContainText("hello");
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  expect(agentStarts(f.agentLog).at(-1)!.args).toContain("--resume");
});

test("quick actions go into the message box", async () => {
  await start();
  await expect(box()).toBeEnabled();
  // An empty chat's suggestion fills the box; a quick action adds a line.
  await w.getByRole("button", { name: /Make a 4-bar drum loop at 124 BPM/ }).click();
  await expect(box()).toHaveValue("Make a 4-bar drum loop at 124 BPM");
  await w.locator(".panel").getByRole("button", { name: "Mix check" }).click();
  await expect(box()).toHaveValue(/^Make a 4-bar drum loop at 124 BPM\nRun a mix check on bars 1–9/);
  await expect(box()).toBeFocused();
});

/** A set of tracks for the Align picker: 0 Drums, 1 Bass Stem (audio), 2 Bass MIDI with the selected clip, 3 Vox Stem (audio). */
function alignSet(select = true): void {
  live.tracks = [
    { ref: 36391, name: "Drums Stem", kind: "audio", clips: [[0, 64]] },
    { ref: 36393, name: "Bass Stem", kind: "audio", clips: [[0, 64]] },
    { ref: 36394, name: "Bass MIDI", kind: "midi", clips: [[8, 24]] },
    { ref: 36395, name: "Vox Stem", kind: "audio", clips: [[0, 64]] },
    { ref: 36396, name: "Late Stem", kind: "audio", clips: [[100, 120]] },
  ];
  live.setState({
    selected_track: { index: 2, ref: 36394, name: "Bass MIDI", kind: "midi" },
    detail_clip: select ? { track: 2, track_ref: 36394, track_name: "Bass MIDI", slot: null, start: 8, name: "Bass Manual", length: 16, is_midi: true } : null,
  });
}
const panel = () => w.locator(".panel");
const picker = () => w.getByTestId("align-picker");

test("Align MIDI to audio is free, and its picker puts the request in the message box", async () => {
  alignSet();
  await start();
  await expect(box()).toBeEnabled();
  const btn = panel().getByRole("button", { name: "Align MIDI to audio" });
  await expect(btn).toBeVisible();
  await expect(btn.locator(".icon-lock")).toHaveCount(0); // signed out, and still free
  await btn.click();
  await expect(picker()).toContainText("“Bass Manual”");
  const audio = picker().getByRole("combobox", { name: "Audio track" });
  await expect(audio).toHaveValue("#36393"); // the track above is chosen
  await expect(audio.locator("option")).toHaveText(["Bass Stem (above)", "Drums Stem (above)", "Vox Stem (below)"]);
  await picker().getByRole("button", { name: "Align" }).click();
  await expect(picker()).toHaveCount(0);
  await expect(box()).toHaveValue('Align the MIDI clip "Bass Manual" at beat 8 on track #36394 "Bass MIDI" to the audio on track #36393 "Bass Stem".');
  await expect(box()).toBeFocused();
});

test("an unnamed MIDI clip is named by where it starts, in the picker and the request", async () => {
  alignSet();
  live.tracks[2] = { ...live.tracks[2], clips: [[8.5, 24]], clipNames: [""] };
  live.setState({ detail_clip: { track: 2, track_ref: 36394, track_name: "Bass MIDI", slot: null, start: 8.5, name: "", length: 15.5, is_midi: true } });
  await start();
  await panel().getByRole("button", { name: "Align MIDI to audio" }).click();
  await expect(picker()).toContainText("at beat 8.5");
  await expect(picker()).not.toContainText("Untitled");
  await picker().getByRole("button", { name: "Align" }).click();
  await expect(box()).toHaveValue('Align the MIDI clip at beat 8.5 on track #36394 "Bass MIDI" to the audio on track #36393 "Bass Stem".');
});

test("the Align picker follows Live's selection, and Cancel and Escape close it", async () => {
  alignSet(false);
  await start();
  await panel().getByRole("button", { name: "Align MIDI to audio" }).click();
  await expect(picker()).toContainText("Select the MIDI clip in Live's arrangement first");
  await expect(picker().getByRole("button", { name: "Align", exact: true })).toBeDisabled();
  alignSet(true);
  await expect(picker()).toContainText("“Bass Manual”");
  // Pick the other audio track.
  await picker().getByRole("combobox", { name: "Audio track" }).selectOption("#36391");
  await picker().getByRole("button", { name: "Cancel" }).click();
  await expect(picker()).toHaveCount(0);
  await expect(box()).toHaveValue("");
  await panel().getByRole("button", { name: "Align MIDI to audio" }).click();
  await expect(picker()).toBeVisible();
  await w.keyboard.press("Escape");
  await expect(picker()).toHaveCount(0);
});

test("arrowing through clips asks Live about where the selection stops, not about every clip", async () => {
  alignSet();
  await start();
  await panel().getByRole("button", { name: "Align MIDI to audio" }).click();
  await expect(picker()).toContainText("“Bass Manual”");
  const batches = () => live.calls.filter((c) => c.op === "batch" && c.args.steps?.[0]?.op === "track.info").length;
  const before = batches();
  for (const n of ["A", "B", "C", "D", "E"]) {
    live.setState({ detail_clip: { track: 2, track_ref: 36394, track_name: "Bass MIDI", slot: null, start: 8, name: `Bass ${n}`, length: 16, is_midi: true } });
  }
  await expect(picker()).toContainText("“Bass E”");
  expect(batches() - before).toBeLessThanOrEqual(2);
});

test("added files become chips in the message box, and go with the message", async () => {
  await start();
  const dir = path.join(home, "Downloads");
  fs.mkdirSync(dir, { recursive: true });
  const files = ["kick #1.wav", "snare.wav"].map((n) => path.join(dir, n));
  for (const p of files) fs.writeFileSync(p, "RIFF");
  await app!.evaluate(({ dialog }, list) => {
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: list });
  }, files);
  await composer().getByRole("button", { name: "Add files" }).click();
  await expect(chips()).toHaveText([/kick #1\.wav/, /snare\.wav/]);
  await expect(w.getByTestId("attachments")).toHaveCount(0);
  await expect(composer().getByRole("button", { name: /Split stems/ })).toBeVisible();
  await expect(composer().getByRole("button", { name: "Add to my message" })).toHaveCount(0);
  // An action writes its request into the box and clears the chips.
  await composer().getByRole("button", { name: "Import onto new tracks" }).click();
  await expect(box()).toHaveValue(`Import each of these onto its own new audio track at bar 1: "${files[0]}", "${files[1]}".`);
  await expect(chips()).toHaveCount(0);
  // Chips sent with a message show in its bubble.
  await box().fill("");
  await composer().getByRole("button", { name: "Add files" }).click();
  await composer().getByRole("button", { name: "Remove kick #1.wav" }).click();
  await say("put this on Drums");
  await expect(w.getByTestId("msg-user")).toContainText("snare.wav");
  await expect(w.getByTestId("msg-user")).not.toContainText("kick #1.wav");
  await expect(chips()).toHaveCount(0);
  await expect(reply("Hi from fake claude")).toHaveCount(1);
});

test("a reply's markdown is formatted, raw HTML stays text, and links open in the browser", async () => {
  await start();
  await say("md");
  const r = reply("Tempo");
  await expect(r.locator("strong")).toHaveText("Tempo");
  await expect(r.locator("li")).toHaveText(["one", "two"]);
  await expect(r).toContainText("Raw <b>html</b> stays text.");
  await r.getByRole("link", { name: "the docs" }).click();
  await expect.poll(() => { try { return fs.readFileSync(path.join(home, "opened-urls.txt"), "utf8"); } catch { return ""; } })
    .toContain("https://audialmusic.ai/docs");
  expect(w.url()).toMatch(/renderer\/index\.html$/);
});

test("Settings can switch to the terminal", async () => {
  await start();
  await expect(box()).toBeEnabled();
  const dialog = await openDialog(w, "Settings");
  await expect(dialog.getByLabel("Chat (recommended)")).toBeChecked();
  await dialog.getByLabel("Terminal", { exact: true }).check();
  await dialog.getByRole("button", { name: "Restart the assistant to apply" }).click();
  await expect(w.getByTestId("terminal")).toContainText("fake claude ready");
  await expect(w.getByTestId("composer")).toHaveCount(0);
  await expect(w.getByTestId("add-files")).toBeVisible();
  expect(JSON.parse(fs.readFileSync(settingsFile(), "utf8")).chatStyle).toBe("terminal");
  expect(agentStarts(f.agentLog).at(-1)!.args).not.toContain("--input-format");
});

test("when the chat view can't start, the terminal shows with a notice", async () => {
  await start("claude", { FAKE_CHAT_FAIL: "1" });
  await expect(w.getByText(/Couldn't open the chat view for Claude Code/)).toBeVisible();
  await expect(w.getByTestId("terminal")).toBeVisible();
  await expect(w.getByTestId("terminal")).toContainText("fake claude ready");
  await expect(w.getByTestId("composer")).toHaveCount(0);
});

// Codex's commands never ask in Assist (the fence refuses any that would): its question here is a file change in the
// set's work folder.
for (const [agent, name, ask, title, allowed] of [["codex", "Codex", "patch-in", "Change files", "Changed it."],
  ["opencode", "OpenCode", "ask", "Run a command", "Done"]] as const) {
  test(`Codex and OpenCode chat the same way: ${name}`, async () => {
    await start(agent);
    await expect(box()).toHaveAttribute("placeholder", `Message ${name}…`);
    await say("hello");
    await expect(reply(`Hi from fake ${agent}`)).toHaveCount(1);
    await say(ask);
    const card = w.getByTestId("permission");
    await expect(card).toContainText(title);
    await card.getByRole("button", { name: "Allow once" }).click();
    await expect(card).toContainText("Allowed");
    await expect(reply(allowed)).toHaveCount(1);
  });
}

test("Codex: a command that asks to run outside the work folder is refused, with a notice instead of a card", async () => {
  await start("codex");
  await say("download");
  await expect(reply("Not downloaded.")).toHaveCount(1);
  await expect(w.getByText("The assistant asked to run a command outside this set's work folder. Assist said no, so every change can be undone.")).toBeVisible();
  await expect(w.getByTestId("permission")).toHaveCount(0);
  const stdin = () => fs.readFileSync(f.agentLog + ".stdin", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(stdin().find((l) => l.result)?.result).toEqual({ decision: "decline" });
  // Codex is told why, in the brief's words, as a message it reads at its next step.
  expect(stdin().filter((l) => l.method === "turn/steer").map((l) => l.params.input[0].text)).toEqual([
    "Assist runs commands only inside this set's work folder, so every change can be undone. Do the work there, then use the files tool to put results anywhere else."]);
  await expect(w.getByTestId("msg-user")).toHaveCount(1); // the app's words aren't shown as the user's
});

test("the model menu changes the model", async () => {
  await start();
  const pill = composer().getByRole("button", { name: /Model:/ });
  await expect(pill).toContainText("opus");
  await expect(pill).toHaveAttribute("aria-haspopup", "listbox");
  await pill.click();
  await expect(pill).toHaveAttribute("aria-expanded", "true");
  const options = composer().getByRole("listbox", { name: "Models" }).getByRole("option");
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toHaveText("Default (recommended)");
  await expect(options.nth(1)).toHaveText("Sonnet");
  // Esc closes it; so does a click elsewhere.
  await w.keyboard.press("Escape");
  await expect(options).toHaveCount(0);
  await pill.click();
  await expect(options).toHaveCount(2);
  await w.getByTestId("composer").getByText("Enter to send").click();
  await expect(options).toHaveCount(0);
  // Choosing one changes the model: the footer shows its label, and the assistant was told.
  await pill.click();
  await options.nth(1).click();
  await expect(options).toHaveCount(0);
  await expect(pill).toContainText("Sonnet");
  await expect.poll(() => fs.readFileSync(f.agentLog + ".stdin", "utf8")).toContain('"subtype":"set_model"');
  expect(fs.readFileSync(f.agentLog + ".stdin", "utf8")).toContain('"model":"sonnet"');
  // The model is locked while a reply runs.
  await say("slow");
  await expect(composer().getByRole("button", { name: "Stop" })).toBeVisible();
  await expect(pill).toBeDisabled();
  await composer().getByRole("button", { name: "Stop" }).click();
  await expect(pill).toBeEnabled();
});

test("the speed menu switches between Fast and Thorough", async () => {
  await start();
  const pill = composer().getByRole("button", { name: /Model:/ });
  const stdin = () => { try { return fs.readFileSync(f.agentLog + ".stdin", "utf8"); } catch { return ""; } };
  const effortArgs = (args: string[]) => { const i = args.indexOf("--effort"); return i < 0 ? null : args.slice(i, i + 2); };
  // Fast is the default: the footer says so, and Claude Code started with less thinking.
  await expect(pill).toContainText("· Fast");
  expect(effortArgs(agentStarts(f.agentLog)[0].args)).toEqual(["--effort", "low"]);
  await say("hello");
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  await expect(composer().getByRole("button", { name: "Stop" })).toHaveCount(0);
  await pill.click();
  const speed = composer().getByRole("listbox", { name: "Speed" });
  await expect(speed.getByRole("option")).toHaveCount(2);
  const fast = speed.getByRole("option", { name: /^Fast/ });
  const thorough = speed.getByRole("option", { name: /^Thorough/ });
  await expect(fast).toContainText("Quicker replies, less thinking");
  await expect(fast).toHaveAttribute("aria-selected", "true");
  await expect(thorough).toContainText("Uses your Claude Code setting");
  await expect(thorough).toHaveAttribute("aria-selected", "false");
  await expect(composer().getByRole("listbox", { name: "Models" }).getByRole("option")).toHaveCount(2);
  // Esc closes it; so does a click elsewhere (as the model menu).
  await w.keyboard.press("Escape");
  await expect(speed).toHaveCount(0);
  await expect(pill).toBeFocused();
  await pill.click();
  await w.getByTestId("composer").getByText("Enter to send").click();
  await expect(speed).toHaveCount(0);
  // Thorough: saved, shown, and Claude Code (which takes it only at launch) restarts on the same chat without --effort.
  await pill.click();
  await thorough.click();
  await expect(speed).toHaveCount(0);
  await expect(pill).toContainText("· Thorough");
  await expect.poll(() => JSON.parse(fs.readFileSync(settingsFile(), "utf8")).speed).toBe("thorough");
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(2);
  const restarted = agentStarts(f.agentLog)[1].args;
  expect(effortArgs(restarted)).toBeNull();
  const id = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
  expect(id(restarted, "--resume")).toBe(id(agentStarts(f.agentLog)[0].args, "--session-id"));
  await expect(box()).toBeEnabled();
  await expect(w.getByTestId("msg-user")).toContainText("hello"); // the chat is still there
  await expect(pill).toContainText("· Thorough");
  // Back to Fast: a control request, no restart and no message.
  await pill.click();
  await speed.getByRole("option", { name: /^Fast/ }).click();
  await expect(pill).toContainText("· Fast");
  await expect.poll(() => stdin()).toMatch(/"subtype":"apply_flag_settings","settings":\{"effortLevel":"low"\}/);
  await expect.poll(() => JSON.parse(fs.readFileSync(settingsFile(), "utf8")).speed).toBe("fast");
  expect(agentStarts(f.agentLog)).toHaveLength(2);
  // Locked while a reply runs.
  await say("slow");
  await expect(composer().getByRole("button", { name: "Stop" })).toBeVisible();
  await expect(pill).toBeDisabled();
  await composer().getByRole("button", { name: "Stop" }).click();
  await expect(pill).toBeEnabled();
});

test("Codex's speed goes with its next message", async () => {
  await start("codex");
  const pill = composer().getByRole("button", { name: /Model:/ });
  await expect(pill).toContainText("· Fast");
  await pill.click();
  await composer().getByRole("listbox", { name: "Speed" }).getByRole("option", { name: /^Thorough/ }).click();
  await expect(pill).toContainText("· Thorough");
  await say("hello");
  await expect(reply("Hi from fake codex")).toHaveCount(1);
  const turns = fs.readFileSync(f.agentLog + ".stdin", "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((l) => l.method === "turn/start");
  expect(turns).toHaveLength(1);
  expect("effort" in turns[0].params).toBe(false);
  expect(turns[0].params.input[0].text).toMatch(/^\[Live\] .*\n\nhello$/s); // the Live line goes first
  await expect(w.getByTestId("msg-user")).toHaveText(/^hello/);
  expect(agentStarts(f.agentLog)).toHaveLength(1); // no restart
});

test("a model picked for one assistant isn't shown for the next one", async () => {
  await start();
  const pill = composer().getByRole("button", { name: /Model:/ });
  await pill.click();
  await composer().getByRole("option", { name: "Sonnet" }).click();
  await expect(pill).toContainText("Sonnet");
  await w.getByRole("button", { name: "Switch AI" }).click();
  await w.getByRole("button", { name: /^Codex/ }).click();
  await expect(box()).toHaveAttribute("placeholder", "Message Codex…");
  await expect(pill).toContainText("fake-model");
  await expect(pill).not.toContainText("Sonnet");
});

test("when the assistant exits by itself, the message box says so", async () => {
  await start();
  await say("crash");
  await expect(box()).toHaveAttribute("placeholder", "The assistant stopped. Use Restart in the panel.");
  await expect(box()).toBeDisabled();
  await expect(composer().getByRole("button", { name: "Stop" })).toHaveCount(0);
  // The panel's Restart brings it back, with the chat.
  await w.locator(".notice").getByRole("button", { name: "Restart" }).click();
  await expect(box()).toHaveAttribute("placeholder", "Message Claude Code…");
  await expect(box()).toBeEnabled();
  await expect(w.getByTestId("msg-user")).toContainText("crash");
});

/** The messages the fake Claude Code was sent (its stdin), as text. */
const sentToClaude = () => {
  try {
    return fs.readFileSync(f.agentLog + ".stdin", "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .filter((m) => m.type === "user").map((m) => (typeof m.message.content === "string" ? m.message.content : JSON.stringify(m.message.content)));
  } catch { return []; }
};

test("the message box takes typing while the assistant starts, and the message goes once it's ready", async () => {
  await start("claude", { FAKE_INIT_DELAY_MS: "2500" }, false);
  await expect(box()).toHaveAttribute("placeholder", /^Starting /);
  await expect(box()).toBeEnabled();
  await box().click();
  await expect(box()).toBeFocused();
  await box().pressSequentially("hello early");
  await expect(box()).toHaveValue("hello early");
  await box().press("Enter");
  const queued = w.getByTestId("queued");
  await expect(queued).toContainText("hello early");
  await expect(queued).toContainText(/Sends when .+ is ready/);
  await expect(box()).toHaveValue("");
  await expect(w.getByTestId("msg-user")).toContainText("hello early", { timeout: 15_000 });
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  await expect(queued).toHaveCount(0);
  expect(sentToClaude().filter((t) => t.includes("hello early"))).toHaveLength(1);
});

/** Type a message and press Enter while a reply runs: it waits for the assistant (Queued). */
async function queue(text: string): Promise<void> {
  await expect(composer().getByRole("button", { name: "Stop" })).toBeVisible();
  await box().fill(text);
  await box().press("Enter");
  await expect(box()).toHaveValue("");
}

test("a message sent while the assistant works waits as Queued, then joins the reply once it reads it", async () => {
  await start();
  await say("steps slow");
  await expect(w.getByTestId("tool").first()).toBeVisible();
  await expect(composer().getByText("Enter to queue · Esc to stop")).toBeVisible();
  await box().fill("use the 808");
  await expect(composer().getByRole("button", { name: "Stop" })).toBeVisible(); // both, while there's something to send
  await expect(composer().getByRole("button", { name: "Send" })).toBeEnabled();
  await box().press("Enter");
  const queued = w.getByTestId("queued");
  await expect(queued).toContainText("use the 808");
  await expect(queued).toContainText("Queued · Claude Code reads it after its current step");
  await expect(queued).toHaveCount(0); // read after the step in progress
  await expect(w.getByTestId("msg-user")).toHaveCount(2);
  await expect(w.getByTestId("msg-user").last()).toHaveText("use the 808");
  await expect(reply("Noted: use the 808.")).toHaveCount(1);
  await expect(composer().getByRole("button", { name: "Stop" })).toHaveCount(0);
  expect(sentToClaude().filter((t) => t.includes("use the 808"))).toHaveLength(1);
});

test("Cancel, ↑ and Stop bring queued messages back to the box, and Claude Code reads none of them", async () => {
  await start();
  await say("slow");
  await expect(reply("Working")).toHaveCount(1);
  await queue("first");
  await queue("second");
  await expect(w.getByTestId("queued")).toHaveCount(2);
  await w.getByTestId("queued").first().getByRole("button", { name: "Cancel" }).click();
  await expect(w.getByTestId("queued")).toHaveCount(1);
  await expect(box()).toHaveValue("first");
  await box().fill("");
  await queue("third");
  await box().press("ArrowUp"); // as in the CLI: what waits comes back to edit, in order
  await expect(w.getByTestId("queued")).toHaveCount(0);
  await expect(box()).toHaveValue("second\n\nthird");
  await box().fill("");
  await queue("fourth");
  await composer().getByRole("button", { name: "Stop" }).click();
  await expect(w.getByTestId("msg-assistant").last()).toContainText("Stopped");
  await expect(w.getByTestId("queued")).toHaveCount(0);
  await expect(box()).toHaveValue("fourth");
  await new Promise((r) => setTimeout(r, 300));
  // Each went to Claude Code at once (to be read after its current step) and was taken back with cancel_async_message.
  const lines = fs.readFileSync(f.agentLog + ".stdin", "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const handed = lines.filter((m) => m.type === "user" && m.uuid).map((m) => m.uuid);
  const cancelled = lines.filter((m) => m.request?.subtype === "cancel_async_message").map((m) => m.request.message_uuid);
  expect(handed).toHaveLength(4);
  expect(cancelled).toEqual(handed);
  await expect(w.getByTestId("msg-user")).toHaveCount(1); // nothing ran after the stop
});

test("↑ keeps the order sent when Claude Code is slow to give one of them back", async () => {
  await start("claude", { FAKE_SLOW_CANCEL: "second" });
  await say("slow");
  await expect(reply("Working")).toHaveCount(1);
  await queue("first");
  await queue("second");
  await queue("third");
  await box().press("ArrowUp");
  await expect(w.getByTestId("queued")).toHaveCount(0);
  await expect(box()).toHaveValue("first\n\nsecond\n\nthird"); // "second" came back last, after Stop's 1 s wait
  await composer().getByRole("button", { name: "Stop" }).click();
});

test("Codex: a message sent while it works joins the turn in progress", async () => {
  await start("codex");
  await say("slow");
  await expect(w.getByTestId("tool").first()).toBeVisible();
  await queue("also the hats");
  await expect(w.getByTestId("msg-user").last()).toHaveText("also the hats");
  await expect(w.getByTestId("queued")).toHaveCount(0);
  const steer = fs.readFileSync(f.agentLog + ".stdin", "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .find((m) => m.method === "turn/steer");
  expect(steer.params.input[0].text).toMatch(/^\[Live\] .*\n\nalso the hats$/s); // only the [Live] line goes with it
  await composer().getByRole("button", { name: "Stop" }).click();
  await expect(composer().getByRole("button", { name: "Stop" })).toHaveCount(0);
});

test("a waiting message goes back to the box with Cancel, and nothing is sent", async () => {
  await start("claude", { FAKE_INIT_DELAY_MS: "2500" }, false);
  await box().fill("not yet");
  await box().press("Enter");
  await w.getByTestId("queued").getByRole("button", { name: "Cancel" }).click();
  await expect(w.getByTestId("queued")).toHaveCount(0);
  await expect(box()).toHaveValue("not yet");
  await expect(box()).toHaveAttribute("placeholder", "Message Claude Code…", { timeout: 15_000 });
  await new Promise((r) => setTimeout(r, 300));
  await expect(w.getByTestId("msg-user")).toHaveCount(0);
  expect(sentToClaude()).toEqual([]);
});

test("tool servers that didn't start get a notice, and Reconnect brings them back", async () => {
  // Like real Claude Code: ready at once, the server "pending" until its connection times out; no message is needed.
  await start("claude", { FAKE_MCP_FAILED: "audial-live", FAKE_MCP_PENDING_MS: "1500" });
  const panel = w.getByRole("complementary", { name: "Side panel" });
  await expect(panel.getByText("The assistant's Live tools didn't start, so it can't use them right now. They timed out: check your internet, then press Reconnect.")).toBeVisible();
  await panel.getByRole("button", { name: "Reconnect" }).click();
  await expect(panel.getByText(/Live tools didn't start/)).toHaveCount(0);
  const stdin = fs.readFileSync(f.agentLog + ".stdin", "utf8");
  expect(stdin).toContain('"subtype":"mcp_reconnect","serverName":"audial-live"');
  expect(agentStarts(f.agentLog)).toHaveLength(1); // reconnected in place, no restart
});

test("a reconnect that doesn't take keeps the notice, ready to try again", async () => {
  await start("claude", { FAKE_MCP_FAILED: "audial", FAKE_MCP_RECONNECT: "fail" });
  const panel = w.getByRole("complementary", { name: "Side panel" });
  await expect(panel.getByText(/The assistant's Audial tools didn't start/)).toBeVisible();
  await panel.getByRole("button", { name: "Reconnect" }).click();
  await expect.poll(() => fs.readFileSync(f.agentLog + ".stdin", "utf8")).toContain('"serverName":"audial"');
  await expect(panel.getByText(/The assistant's Audial tools didn't start/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Reconnect" })).toBeEnabled();
});

/** The tool servers' commands in the MCP config the app gave Claude Code. */
const mcpArgs = () => {
  const args = agentStarts(f.agentLog)[0].args;
  const cfg = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8"));
  return { live: cfg.mcpServers["audial-live"].args as string[], audial: cfg.mcpServers.audial.args as string[] };
};

test("tool servers whose packages uv has cached start offline, so no internet check can stall them", async () => {
  await start();
  expect(mcpArgs().live).toContain("--offline");
  expect(mcpArgs().audial).toContain("--offline");
  expect(fs.readFileSync(path.join(home, "uv.log"), "utf8")).toMatch(/tool run --offline .*python -c import audial_live/);
});

test("tool servers that aren't cached yet start online, as before", async () => {
  await start("claude", { FAKE_UV_OFFLINE: "fail" });
  expect(mcpArgs().live).not.toContain("--offline");
  expect(mcpArgs().audial).not.toContain("--offline");
});

test("each step of the start goes in the app's log with its time, and nothing the producer types", async () => {
  await start();
  await expect(box()).toHaveAttribute("placeholder", "Message Claude Code…");
  const file = path.join(logsDir(home), "main.log");
  const read = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  await expect.poll(read).toMatch(/\+\d+\.\ds assistant ready: \d+\.\ds after launch/);
  for (const step of ["app start: version", "shell environment: read", "tool packages: Live tools cached, Audial tools cached",
    "assistant launch: claude, chat, new chat", "tools: audial-live connected, audial connected"]) {
    expect(read()).toContain(step);
  }
  expect(read()).toMatch(/control surface: (current|unknown|updated) \(\d+\.\ds\)/);
  expect(read().match(/tool packages:/g)).toHaveLength(1); // asked once; a known answer isn't logged again
  await say("my secret lyric");
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  expect(read()).not.toContain("my secret lyric");
});

/** True when `inner`'s box lies within `outer`'s (to the pixel). */
async function inside(inner: import("@playwright/test").Locator, outer: import("@playwright/test").Locator): Promise<boolean> {
  const a = await inner.boundingBox(), b = await outer.boundingBox();
  return !!a && !!b && a.x >= b.x - 1 && a.x + a.width <= b.x + b.width + 1;
}
const cutShort = (el: import("@playwright/test").Locator) => el.evaluate((e) => e.scrollWidth > e.clientWidth);

test("a long file name stays inside its pill, in the message box and in the sent message", async () => {
  await start();
  const dir = path.join(home, "Downloads");
  fs.mkdirSync(dir, { recursive: true });
  const long = path.join(dir, `15832067_Premier_Gaou_(Nitefreak_Extended_Remix)_G_Minor - other [2026-11-26 141314]${"_take".repeat(30)}.wav`);
  fs.writeFileSync(long, "RIFF");
  await app!.evaluate(({ dialog }, list) => { (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: list }); }, [long]);
  await composer().getByRole("button", { name: "Add files" }).click();
  const chip = chips().first();
  expect(await inside(chip, composer().locator(".composer-box"))).toBe(true);
  expect(await cutShort(chip.locator(".file-name"))).toBe(true);
  await expect(chip.getByRole("button", { name: /^Remove / })).toBeInViewport(); // its × isn't pushed off the edge
  await say("make a serum preset for this one please");
  const bubble = w.getByTestId("msg-user").locator(".bubble");
  const sent = bubble.locator(".file-chip");
  await expect(sent).toHaveAttribute("title", long);
  expect(await inside(sent, bubble)).toBe(true);
  expect(await cutShort(sent.locator(".file-name"))).toBe(true);
});

test("a pill in the message box can be clicked to highlight it, and Backspace or Delete removes it", async () => {
  await start();
  const dir = path.join(home, "Downloads");
  fs.mkdirSync(dir, { recursive: true });
  const files = ["kick.wav", "snare.wav", "hat.wav"].map((n) => path.join(dir, n));
  for (const p of files) fs.writeFileSync(p, "RIFF");
  await app!.evaluate(({ dialog }, list) => { (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: list }); }, files);
  await composer().getByRole("button", { name: "Add files" }).click();
  await expect(chips()).toHaveCount(3);
  await chips().nth(1).click();
  await expect(chips().nth(1)).toBeFocused();
  await expect(chips().nth(1)).toHaveClass(/selected/);
  await expect(chips().nth(0)).not.toHaveClass(/selected/);
  await w.keyboard.press("Backspace");
  await expect(chips()).toHaveText([/kick\.wav/, /hat\.wav/]);
  await expect(chips().nth(1)).toBeFocused(); // the next one is highlighted, ready for another Backspace
  await expect(chips().nth(1)).toHaveClass(/selected/);
  await w.keyboard.press("Delete");
  await expect(chips()).toHaveText([/kick\.wav/]);
  await expect(chips().nth(0)).toBeFocused(); // none after it: the one before
  await w.keyboard.press("Backspace");
  await expect(chips()).toHaveCount(0);
  await expect(box()).toBeFocused(); // none left: back to typing
  // A click elsewhere un-highlights a pill; Backspace in the box then edits text, not pills.
  await composer().getByRole("button", { name: "Add files" }).click();
  await chips().first().click();
  await box().click();
  await expect(chips().first()).not.toHaveClass(/selected/);
  await box().fill("ab");
  await box().press("Backspace");
  await expect(box()).toHaveValue("a");
  await expect(chips()).toHaveCount(3);
});

test("a waiting message isn't lost when the chat can't start: it goes to the terminal's prompt, files back as attachments", async () => {
  await start("claude", { FAKE_CHAT_FAIL_AFTER_MS: "2500" }, false);
  const dir = path.join(home, "Downloads");
  fs.mkdirSync(dir, { recursive: true });
  const kick = path.join(dir, "kick.wav");
  fs.writeFileSync(kick, "RIFF");
  await app!.evaluate(({ dialog }, list) => { (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: list }); }, [kick]);
  await composer().getByRole("button", { name: "Add files" }).click();
  await box().fill("hello early");
  await box().press("Enter");
  await expect(w.getByTestId("queued")).toBeVisible();
  await expect(w.getByTestId("terminal")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => (fs.existsSync(f.agentLog + ".input") ? fs.readFileSync(f.agentLog + ".input", "utf8") : "")).toContain("hello early");
  expect(fs.readFileSync(f.agentLog + ".input", "utf8")).not.toMatch(/hello early\r/); // typed in, not sent
  await expect(w.getByTestId("attachments")).toContainText("kick.wav");
});

test("a dismissed tools notice stays dismissed while the same servers are down", async () => {
  await start("claude", { FAKE_MCP_FAILED: "audial" });
  const panel = w.getByRole("complementary", { name: "Side panel" });
  const card = panel.getByText(/The assistant's Audial tools didn't start/);
  await expect(card).toBeVisible();
  await panel.locator(".notice.tools-failed").getByRole("button", { name: "Dismiss" }).click();
  await expect(card).toHaveCount(0);
  await say("hello"); // each turn's start line says the server is still down
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  await new Promise((r) => setTimeout(r, 300));
  await expect(card).toHaveCount(0);
});

test("a server that fails after an offline start comes back online on Reconnect (a restart, same chat)", async () => {
  await start("claude", { FAKE_MCP_FAILED: "audial-live", FAKE_MCP_RECONNECT: "fail" });
  expect(mcpArgs().live).toContain("--offline");
  await say("hello"); // something in the chat, so the restart keeps it
  await expect(reply("Hi from fake claude")).toHaveCount(1);
  const panel = w.getByRole("complementary", { name: "Side panel" });
  await panel.getByRole("button", { name: "Reconnect" }).click();
  await expect.poll(() => agentStarts(f.agentLog).length).toBe(2);
  const args = agentStarts(f.agentLog)[1].args;
  const cfg = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8"));
  expect(cfg.mcpServers["audial-live"].args).not.toContain("--offline");
  expect(cfg.mcpServers.audial.args).toContain("--offline");
  expect(args).toContain("--resume");
});

test("a pill's × goes back to typing, and a held Backspace removes one pill, not all", async () => {
  await start();
  const dir = path.join(home, "Downloads");
  fs.mkdirSync(dir, { recursive: true });
  const files = ["kick.wav", "snare.wav", "hat.wav"].map((n) => path.join(dir, n));
  for (const p of files) fs.writeFileSync(p, "RIFF");
  await app!.evaluate(({ dialog }, list) => { (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: list }); }, files);
  await composer().getByRole("button", { name: "Add files" }).click();
  await composer().getByRole("button", { name: "Remove kick.wav" }).click();
  await expect(chips()).toHaveText([/snare\.wav/, /hat\.wav/]);
  await expect(box()).toBeFocused();
  await chips().first().click();
  await chips().first().dispatchEvent("keydown", { key: "Backspace", repeat: true }); // auto-repeat of a held key
  await expect(chips()).toHaveCount(2);
});

test("a waiting message goes back to the box when Live opens another set before the assistant is ready", async () => {
  await start("claude", { FAKE_INIT_DELAY_MS: "5000" }, false);
  await expect.poll(() => live.state.set_id).not.toBeNull();
  await box().fill("for the first set");
  await box().press("Enter");
  await expect(w.getByTestId("queued")).toBeVisible();
  live.setState({ set_id: "0123456789ab", name: "Other" });
  await expect(w.getByTestId("queued")).toHaveCount(0);
  await expect(box()).toHaveValue("for the first set");
});
