// The composition root: Live connection, hub, turns, the agent runner, Audial sign-in, and the IPC the window uses.
import { app, BrowserWindow, dialog, ipcMain, nativeImage, Notification, shell, type NativeImage, type WebContents } from "electron";
import fs from "node:fs";
import path from "node:path";
import { kindOf, type Attached } from "../shared/attach";
import { emptyChat, isChatDecision } from "../shared/chat";
import { fileKind } from "../shared/files";
import { CH } from "../shared/ipc";
import { SPEEDS, viewFor, type AgentId, type AudialPending, type AudialStatus, type ChatStyle, type Settings, type Speed, type Workspace } from "../shared/types";
import { codexRoots, prepareCodexHome, userCodexHome } from "./agents/codex";
import { detectAgent, detectAgents, signInArgs } from "./agents/detect";
import { opencodeSupport, OPENCODE_UPDATE_TEXT } from "../shared/opencode";
import { installCommand, INSTALL_LINKS, setupShell } from "./agents/install";
import { buildLaunch } from "./agents/launch";
import { ClaudeChat } from "./chat/claude";
import { CodexChat } from "./chat/codex";
import { OpenCodeChat, sweepStaleServers } from "./chat/opencode";
import { OpenCode2Chat } from "./chat/opencode2";
import { ChatSession } from "./chat/session";
import { notifyNeedsYou } from "./notify";
import { signIn, signOut, status as audialStatus } from "./audial/auth";
import { readCredentials } from "./audial/credentials";
import { listExports } from "./exports";
import { existingFiles, resolveFile } from "./files";
import { chatContextFor, liveContextText, promptContext, PromptIds } from "./hub/context";
import { startHub } from "./hub/server";
import { TurnTracker } from "./hub/turns";
import { LiveConnection } from "./live/client";
import { LiveMirror } from "./live/mirror";
import { findLive, installSurface } from "./live/surface";
import { bundledVersion, updateSurface } from "./live/update";
import { gateCommand, hookCommand, loadManifest, mcpServers, OfflineTools, uvSettings, warmUp, wheelPath, type OfflineFlags } from "./mcp/servers";
import { AppLog } from "./applog";
import type { ToolServer } from "./chat/adapter";
import { APP_TOOLS, Notices, toolsFailedText } from "./notices";
import type { CarryResult } from "./migrate";
import { refreshOpenAppFlag, writeOpenAppFlag } from "./openapp";
import { paths, resourcesDir, undoDir } from "./paths";
import { reportProblem } from "./report";
import { AgentRunner } from "./runner";
import { peekWorkspace, recordFilePath, setIdentityAction } from "./workspace";
import { alignCandidates, coalesced } from "./live/align";
import { loadSettings, mergeSettings, saveSettings } from "./settings";
import { audialGate, audialJobOf, DECLINED, stopGate, tipDue } from "./audial/gate";
import { audialBetter } from "../shared/audialTools";
import { applyAppearance } from "./appearance";
import { loginShellEnv, resetShellEnvCache } from "./shellenv";
import { nodePtyFactory } from "./terminal/nodepty";
import { Scrollback } from "./terminal/scrollback";
import { TerminalSession } from "./terminal/session";
import { logUsageTo, telemetry } from "./telemetry";
import { watchUsage, type UsageHooks } from "./telemetry/hooks";
import { editRoots, pluginEditReply, preEditReply } from "./undo/fence";
import { FolderSteps } from "./undo/steps";
import { AudialRuns, resultsRoot, withResults } from "./undo/results";
import { UndoStore } from "./undo/store";
import { agentNotes, Undoer } from "./undo/undoer";

export const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
const FREEDOM_LABELS = { ask: "Ask before every change", free: "Change freely, ask before deleting", never: "Never ask" };

export interface Services {
  live: LiveConnection;
  runner: AgentRunner;
  turns: TurnTracker;
  /** A reply is running in the chat, or the assistant has a turn open in Live: an update's restart waits. */
  busy(): boolean;
  shutdown(): Promise<void>;
}

/** `carried`: what main.ts carried over from an install from before the rename. `openAppFlag`: whether this run may
 * write Live's open-app flag (not a development run, unless AUDIAL_MIGRATE=1). `notes`: what held the start. */
export interface StartOptions { carried?: CarryResult | null; openAppFlag?: boolean; notes?: string[] }

export async function startServices(getWindow: () => BrowserWindow | null, opts: StartOptions = {}): Promise<Services> {
  const p = paths();
  const { carried = null, openAppFlag = true, notes = [] } = opts;
  // Each step of the start, timed, so a slow or failed start can be explained afterwards.
  const log = new AppLog(path.join(p.logs, "main.log"));
  log.step("app start", `version ${APP_VERSION}, Live tools ${bundledVersion(wheelPath()) ?? "?"}`);
  logUsageTo((d) => log.step("usage", d));
  for (const n of notes) log.step("before the start", n);
  // An install from before the rename: what came across from its folders (main.ts did it before anything read them).
  if (carried) {
    log.step("carried over from the earlier install", carried.error ? `failed: ${carried.error}` : carried.copied.join(", ") || "nothing new");
    if (!carried.error && !carried.recorded) log.step("carried over from the earlier install", "couldn't record that it's done; the next start checks again");
  }
  // OpenCode servers an earlier run left (a crash, a forced quit): stopped before any assistant starts.
  const swept = sweepStaleServers(p.agentConfig);
  const send = (ch: string, ...args: unknown[]) => {
    const w: WebContents | undefined = getWindow()?.webContents;
    if (w && !w.isDestroyed()) w.send(ch, ...args);
  };
  // The login shell's environment (PATH for agents installed by Homebrew, npm or the vendors' installers). Asked
  // once in the background, again only after an install, so a slow shell never holds up the window.
  let envP = loginShellEnv();
  void log.timed("shell environment", () => envP, () => "read");
  let installedSinceDetect = false;
  // Each AI's CLI version, as the app last asked it (to start it, or to list the AIs): Report a problem names it without
  // asking again.
  const cliVersions = new Map<AgentId, string | null>();
  let settings: Settings = loadSettings();
  // Live opens the app by its id: a flag the earlier install wrote names the old one. A development run leaves it alone
  // (the id it would write isn't installed).
  if (!openAppFlag) log.step("open with Live", "a development run leaves Live's open-app flag alone (AUDIAL_MIGRATE=1 to allow)");
  else if (refreshOpenAppFlag(p.openAppFlag, settings)) log.step("open with Live", "now opens this app");
  const live = new LiveConnection({ sessionFile: p.liveSession, tokenFile: path.join(p.appData, "live-session") });
  // The set mirror: Live keeps a read of the set at each turn's end; each message says what the producer changed since.
  const mirror = new LiveMirror(live);
  const notices = new Notices();
  let audial: AudialStatus = { signedIn: false };
  let planNoticeShown = false;
  let audialKnown = false; // until Audial first answers about the account, its jobs aren't held back
  // The quieter note that Audial can do a job better. pending: the job the assistant was turned away from in this reply,
  // named when the reply ends (audial/gate.ts says how often). jobThisTurn: an Audial job came up in this reply, so the
  // runs left may have changed: ask Audial again when it ends.
  const tip = { pending: null as string | null, shownThisRun: false, jobThisTurn: false };
  let runner: AgentRunner;
  let usage: UsageHooks | undefined; // set once the runner exists (a hook can't arrive before an assistant starts)
  let launchedAt = Date.now();

  const audialCheck = async () => {
    const was = audial.signedIn;
    audial = await audialStatus(APP_VERSION);
    audialKnown = true;
    send(CH.audialChanged, audial);
    if (audial.signedIn && audial.subscribed === false && audial.remaining === 0 && !planNoticeShown) {
      planNoticeShown = true;
      notices.add("audial-plan", "No Audial plan and no free runs left.");
    }
    if (was && !audial.signedIn && audial.error === "signed-out") notices.add("audial-signed-out", "You're signed out of Audial.");
  };

  // At a chat reply's end, from the chat itself: the turn tracker's end comes only for a reply that ran a Live tool or
  // recorded something in History (an Audial job that downloaded nothing makes no turn).
  const showTip = () => {
    const tool = tip.pending;
    tip.pending = null;
    // One note about Audial at a time: the tip takes the place of the plan note if that's still up; once the user
    // has closed a note about Audial, none comes back this run.
    const planUp = notices.list.some((n) => n.kind === "audial-plan");
    const hadOne = tip.shownThisRun || (planNoticeShown && !planUp);
    if (!tool || !tipDue(tool, { shownThisRun: hadOne, off: settings.audialTips === false, last: settings.audialTipsShown ?? {} }, Date.now())) return;
    tip.shownThisRun = true;
    planNoticeShown = true;
    notices.dismiss("audial-plan");
    settings = mergeSettings(settings, { audialTipsShown: { ...settings.audialTipsShown, [tool]: Date.now() } });
    saveSettings(settings);
    notices.add("audial-tip", audialBetter(tool));
  };

  const withTip = (s: ChatSession) => {
    s.on("turn-end", () => {
      showTip();
      if (tip.jobThisTurn) { tip.jobThisTurn = false; void audialCheck(); }
    });
    return s;
  };

  const turns = new TurnTracker({ live, agent: () => runner?.agent ?? settings.agent ?? "claude",
    // A turn closed late by the next prompt (Esc) isn't marked: the producer may have edited since, and the list
    // then says it includes that reply's own changes.
    onTurnEnded: (_t, o) => { void audialCheck(); if (!o.late) return mirror.turnEnd(); },
    // A reply that ran no Live tool is a turn only when History has a record of its own (not an undo's).
    recorded: (h) => undoEntries().some((e) => e.turn === h && !e.undoOf) });
  const promptIds = new PromptIds();

  // Each set's undo history, in the app's folder for the set (its Live tool server writes there: AUDIAL_UNDO_DIR).
  // History lists the open set's and undoes any one action in it; actions over 30 days old go at the start.
  const undoStores = new Map<string, UndoStore>();
  const undoStore = (setId: string) => {
    let s = undoStores.get(setId);
    if (!s) undoStores.set(setId, (s = new UndoStore(undoDir(setId))));
    return s;
  };
  let sets: string[] = [];
  try { sets = fs.readdirSync(p.agentConfig); } catch { /* no set has a folder yet */ }
  let pruned = 0;
  for (const id of sets) {
    try { pruned += undoStore(id).prune(Date.now()); } catch (e) { log.step("undo history", `couldn't prune ${id}: ${(e as Error)?.message ?? e}`); }
  }
  if (pruned) log.step("undo history", `${pruned} actions over 30 days old removed`);
  const undoer = (): Undoer | null => {
    const ws = runner?.workspace;
    if (!ws) return null;
    const store = undoStore(ws.id);
    // Each undo (from History or Undo this turn): the agent hears of it with its next message, and what it changed in
    // the work folder is taken into the baseline. What it puts back in Live isn't the producer's edit, and what the
    // producer changed before it still comes with the next message.
    const tell = agentNotes(store, turns);
    return new Undoer(store, live.state.connected ? live : null, (rec, undoRec) => { tell(rec); absorbRecord(undoRec.id); },
      { running: (tool, call) => turns.callRunning(tool, call), log: (line) => log.step("undo", line),
        liveChanging: () => mirror.hold(), liveChanged: () => mirror.keep() });
  };
  const undoEntries = () => undoer()?.entries() ?? [];
  const undoChanged = () => send(CH.undoChanged, undoEntries());
  // What the assistant's own commands and file edits change in each set's work folder (undo/steps.ts), one per set.
  const folders = new Map<string, FolderSteps>();
  const folderSteps = (ws: Workspace) => {
    let f = folders.get(ws.id);
    if (!f) {
      f = new FolderSteps({ dir: ws.dir, store: undoStore(ws.id), baseDir: path.join(undoDir(ws.id), "baseline"),
        log: (line) => log.step("undo", line), changed: undoChanged });
      folders.set(ws.id, f);
    }
    return f;
  };
  // The set's recorder for this assistant's launch: Codex's commands may also write where Assist stages presets, so what
  // they change there is recorded too (agents/codex.ts).
  const stepsFor = (ws: Workspace, agent: AgentId) => folderSteps(ws).recordIn(agent === "codex" ? codexRoots(ws.dir, p.presetsDir) : [ws.dir]);
  // What Audial's runs download (undo/results.ts), one recorder per set, in the folder each launch tells the Audial
  // server to download into.
  let resultsDir = resultsRoot(process.env, p.home);
  const runs = new Map<string, AudialRuns>();
  const audialRuns = (ws: Workspace) => {
    let r = runs.get(ws.id);
    if (!r) runs.set(ws.id, (r = new AudialRuns({ root: () => resultsDir, store: undoStore(ws.id), log: (line) => log.step("undo", line), changed: undoChanged })));
    return r;
  };
  // Codex is checked, signed in and run in the app's own Codex home, never the user's (agents/codex.ts). One that
  // can't be made up still names it: Codex then asks to sign in rather than reading the user's own setup.
  const envFor = (agent: AgentId, env: Record<string, string>): Record<string, string> => {
    if (agent !== "codex") return env;
    try { prepareCodexHome(p.codexHome, userCodexHome(env, p.home)); } catch (e) { log.step("codex home", `not ready: ${(e as Error).message}`); }
    return { ...env, CODEX_HOME: p.codexHome };
  };
  // A record already holds what changed at these files (Assist's own tool's, or an undo's): taken into the baseline now,
  // so the assistant's steps record only what they change there after it.
  const absorbRecord = (id: string) => { if (runner?.workspace) folderSteps(runner.workspace).absorbRecord(id); };

  const hub = await startHub(p.hubSocket, {
    onLog: (e) => {
      turns.onToolEvent(e);
      if (e.phase === "end" && typeof e.undo?.id === "string") absorbRecord(e.undo.id);
      if (e.phase === "end" && (e.undo || e.undo_error)) undoChanged(); // a new record in the history
    },
    onHook: async (agent, event, payload, launch) => {
      if (event === "pre-edit") {
        // The fence's gate (Claude Code's hook, OpenCode's plugin): a file edit only in the work folder of the set the
        // running assistant was started in (an assistant the app has already replaced gets no folder, so every edit is
        // refused).
        const ws = runner?.workspace;
        const roots = editRoots(launch, ws && runner ? { launchId: runner.launchId, dir: ws.dir } : null);
        return agent === "opencode" ? pluginEditReply(payload, roots) : preEditReply(payload, roots);
      }
      // OpenCode 2's plugin (the fence) has started: the terminal view runs on.
      if (agent === "opencode" && event === "plugin-ready") {
        runner?.pluginReady(launch);
        return "";
      }
      if (agent === "claude" && event === "prompt") {
        // A late hook from an agent the app already replaced takes nothing meant for the current one.
        if (!turns.isCurrentLaunch(launch)) return promptContext(live.state, null);
        // A message Claude Code read mid-reply (sent while it worked) joins the turn in progress.
        if (promptIds.midReply(payload)) return liveContextText(live.state);
        // The terminal view's turn starts (the chat view's starts with its message); `left`: the one Esc left open.
        const left = runner?.terminalPrompt(launch) ?? null;
        // A new prompt: if the last turn was interrupted (Esc never sends Stop), close it now, before this one starts.
        const interrupted = await turns.endTurn(agent, {}, launch, { late: true, history: left });
        if (runner?.style === "terminal") usage?.terminalPrompt(interrupted);
        const note = turns.takeUndoNote(agent);
        return promptContext(live.state, note, await mirror.changes({ interrupted: !!interrupted }));
      }
      const recorded = runner?.terminalTurnEnd(launch) ?? null; // the id the turn's records carry in History
      const ended = await turns.endTurn(agent, payload, launch, { history: recorded });
      if (runner?.style === "terminal") usage?.terminalTurnEnd(ended);
      return "";
    },
  });
  const manifest = loadManifest();
  // The tool servers start offline once uv has everything they need, so a start never waits on PyPI (or hangs on it
  // without internet). Asked once at the start, again for a server that wasn't cached yet.
  const offlineTools = new OfflineTools();
  const offline = (env: Record<string, string>): Promise<OfflineFlags> => offlineTools.settled ? offlineTools.check(env)
    : log.timed("tool packages", () => offlineTools.check(env),
      (f) => `Live tools ${f.live ? "cached" : "not cached"}, Audial tools ${f.audial ? "cached" : "not cached"}`);
  // What the running assistant's CLI last said about the app's own tool servers, and which ones its launch started
  // offline (a new launch starts over). The card changes only when the set of failed servers does, and a Dismiss holds
  // until it does.
  const toolState = new Map<string, ToolServer>();
  let launchedOffline: OfflineFlags = { live: false, audial: false };
  let failedKey = "";
  let dismissedKey = "";
  let toolsLogged = "";
  const forgetTools = () => {
    toolState.clear();
    failedKey = dismissedKey = toolsLogged = "";
    notices.dismiss("tools-failed");
  };
  const failedTools = () => [...toolState.values()].filter((s) => !s.ok).map((s) => s.name);

  runner = new AgentRunner({
    terminal: () => new TerminalSession(nodePtyFactory),
    makeLaunch: async (agent, ws, resumeId, newSessionId, style) => {
      const env = await envP;
      const info = await detectAgent(agent, envFor(agent, env));
      if (!info.path) throw new Error(`${agent} isn't installed`);
      if (info.unsupported) { // an OpenCode 2 Assist can't run: say why, with the button that installs the one it runs
        notices.add("opencode-v2", OPENCODE_UPDATE_TEXT);
        throw Object.assign(new Error(`OpenCode ${info.version} isn't supported`), { shown: true });
      }
      cliVersions.set(agent, info.version);
      usage?.aiDetected(agent, info.version);
      const off = await offline(env);
      forgetTools();
      launchedOffline = off;
      launchedAt = Date.now();
      log.step("assistant launch", `${agent}, ${style}, ${resumeId ? "resuming its chat" : "new chat"}`);
      resultsDir = resultsRoot(env, p.home);
      return buildLaunch({ agent, agentPath: info.path, agentVersion: info.version, workspace: ws, freedom: settings.freedom, resumeId, newSessionId, style, speed: settings.speed,
        servers: mcpServers(hub.path, APP_VERSION, off, uvSettings(env), undoDir(ws.id), resultsDir, ws.dir), manifest, hook: hookCommand(), gate: gateCommand(), appSocket: hub.path, presetsDir: p.presetsDir,
        configDir: path.join(p.agentConfig, ws.id), codexHome: p.codexHome });
    },
    env: () => envP,
    live,
    turns,
    agent: () => settings.agent,
    style: (agent) => viewFor(agent, settings.chatStyle),
    chat: (agent, logFile, ws, spec) => withTip(new ChatSession({
      agent, logFile, context: chatContextFor(agent, live, turns, mirror), steps: stepsFor(ws, agent), results: audialRuns(ws),
      // A message read mid-reply gets only the [Live] line (Claude Code's from its prompt hook).
      steerContext: agent === "claude" ? undefined : () => liveContextText(live.state),
      // OpenCode by the version its launch was made for.
      adapter: agent === "claude" ? new ClaudeChat() : agent === "codex" ? new CodexChat(APP_VERSION)
        : spec.chat?.opencode2 ? new OpenCode2Chat() : new OpenCodeChat(),
      // Audial's jobs, for a user without a plan (audial/gate.ts).
      gate: (raw, turn) => {
        const tool = audialJobOf(raw, manifest);
        if (!tool) return { do: "pass" };
        const stop = stopGate(turn);
        if (stop) {
          log.step("audial", `${tool}: not run (a step failed and the user asked to stop on errors)`);
          return { do: "deny", message: stop };
        }
        tip.jobThisTurn = true;
        const g = audialGate(tool, manifest.audial[tool], audial, settings.freedom, { known: audialKnown });
        if (g.do !== "pass" && g.do !== "allow") log.step("audial", `${tool}: ${g.do === "offer" ? "offered a free run" : "done without Audial"}`);
        if (g.do === "deny") { if (g.tip) tip.pending = tool; return { do: "deny", message: g.message }; }
        if (g.do === "offer") return { ...g, declined: DECLINED };
        return g.do === "pass" ? { do: "pass", credits: true } : g; // the usual card, saying the credits can't come back
      },
    })),
    configDir: (ws) => path.join(p.agentConfig, ws.id),
    // The terminal view: the work folder's changes and Audial's results, one action each per turn.
    steps: (ws, agent) => withResults(stepsFor(ws, agent), audialRuns(ws), (t) => { log.step("notice", t); notices.add("info", t); }),
  });
  // Usage data (TELEMETRY.md): nothing is sent unless the user chose to share.
  usage = watchUsage(telemetry(), { live, runner, turns, manifest, uid: () => readCredentials()?.user_id ?? null });

  // A terminal for setup steps (installing and signing in to an agent); the session's agent uses the runner's.
  let setupTerm: TerminalSession | null = null;
  const killSetup = () => { setupTerm?.removeAllListeners(); setupTerm?.kill(); setupTerm = null; };
  const runSetup = (file: string, args: string[], cwd: string, env: Record<string, string>) => {
    killSetup();
    const t = new TerminalSession(nodePtyFactory);
    t.on("data", (d: string) => send(CH.terminalData, d));
    t.on("exit", (e: { code: number | null }) => { if (setupTerm === t) setupTerm = null; send(CH.terminalExit, e); });
    fs.mkdirSync(cwd, { recursive: true });
    t.start({ file, args, env: {}, cwd, files: [] }, env);
    setupTerm = t;
  };

  turns.on("chat-id", ({ agent, chatId }: { agent: AgentId; chatId: string }) => { void runner.onChatId(agent, chatId); });
  turns.on("changed", () => send(CH.turns, turns.turns));
  notices.on("changed", (list) => send(CH.notices, list));
  live.on("state", (s) => send(CH.liveState, s));
  // Once per launch, before the first assistant starts (so a reload never lands mid-reply): bring an older Audial
  // control surface in Live up to this app's version.
  let surfaceOnce: Promise<void> | null = null;
  const ensureSurface = (): Promise<void> => (surfaceOnce ??= envP
    .then((env) => log.timed("control surface", async () => {
      const off = await offline(env);
      return updateSurface({ bundled: bundledVersion(wheelPath()), install: () => installSurface(env, off.live), call: (op, a, t) => live.call(op, a, t) });
    }, (r) => r))
    .then((r) => {
      if (r === "restart-live") notices.add("surface-update", "Restart Live to finish updating Audial's control surface.");
      else if (r === "install-failed") notices.add("surface-update", "Couldn't update Audial's control surface in Live. Quit the app and Live, then open them again.");
    }, () => {}));
  live.on("set-changed", async ({ setId, name, filePath }: { setId: string; name: string; filePath: string }) => {
    if (!settings.onboarded) return;
    await ensureSurface();
    const known = peekWorkspace(setId);
    if (known && runner.workspace?.id !== setId && setIdentityAction(known, filePath) === "renew") {
      // A copy of another set (Save As, or a template): give it its own id; Live then announces it again.
      await live.call("set.ident", { renew: true }).catch(() => {});
      return;
    }
    await runner.onSetChanged(setId, name).catch((e) => notices.add("info", String(e?.message ?? e)));
    if (runner.workspace?.id === setId) recordFilePath(runner.workspace, filePath);
  });
  live.on("state", (s: { set_id?: string | null; file_path?: string }) => {
    // Saved (or Saved As) while working: the chat stays with this set under its new file.
    const ws = runner.workspace;
    if (ws && s.set_id === ws.id && s.file_path && s.file_path !== ws.state.filePath) recordFilePath(ws, s.file_path);
  });
  // The agent's output, kept for a window that attaches late (loading, or reloaded).
  const scrollback = new Scrollback();
  runner.on("data", (d: string) => send(CH.terminalData, d, scrollback.push(d)));
  runner.on("paste", (t: string) => send(CH.terminalPaste, t));
  // The terminal view holds the user's input until OpenCode 2's plugin (the fence) has started: a line says so.
  runner.on("holding", (t: string | null) => (t ? notices.add("starting", t) : notices.dismiss("starting")));
  let shownSet: string | null = null;
  runner.on("started", ({ workspace, resumed }: { workspace: { id: string }; resumed?: boolean }) => {
    log.step("assistant ready", `${((Date.now() - launchedAt) / 1000).toFixed(1)}s after launch`);
    // A new chat starts from the set as it is now; a resumed one keeps the baseline (the producer's edits since its
    // last reply still come with the next message).
    if (!resumed) void mirror.mark();
    notices.dismiss("agent-exited");
    scrollback.clear();
    // Another set: the cards (and their undo) belong to the set they were made in.
    if (shownSet !== null && shownSet !== workspace.id) turns.reset();
    shownSet = workspace.id;
    undoChanged(); // this set's history
  });
  // Once per launch, when Live is first there: bring an older Audial control surface up to this app's (in place).

  let wasPlaying = false;
  live.on("state", (s: { playing?: boolean }) => {
    if (wasPlaying && !s.playing) turns.playbackStopped(); // what the assistant started is over
    wasPlaying = !!s.playing;
  });
  runner.on("exited", (e: { code: number | null }) => {
    log.step("assistant exited", `code ${e.code}`);
    forgetTools(); // its Restart card covers it
    send(CH.terminalExit, e);
    notices.add("agent-exited", "The assistant stopped.");
  });
  runner.on("chat", (seq: number, e: unknown) => send(CH.chatEvent, seq, e));
  runner.on("chat-reset", () => send(CH.chatReset));
  runner.on("style", (s: ChatStyle) => send(CH.chatStyle, s));
  runner.on("permission", ({ title }: { title: string }) => {
    const win = getWindow();
    notifyNeedsYou(win, title, {
      notify: (t, body, onClick) => { const n = new Notification({ title: t, body }); n.on("click", onClick); n.show(); },
      bounce: () => { if (app.dock) app.dock.bounce("informational"); else win?.flashFrame(true); }, // Windows: the taskbar button flashes
    });
  });
  runner.on("notice", (t: string) => { log.step("notice", t); notices.add("info", t); });
  // The app's tool servers that didn't start (no internet, say): a card with Reconnect, gone once they all run.
  runner.on("tools", (servers: ToolServer[]) => {
    const ours = servers.filter((s) => Object.hasOwn(APP_TOOLS, s.name));
    if (!ours.length) return;
    for (const s of ours) toolState.set(s.name, s);
    const summary = [...toolState.values()].map((s) => `${s.name} ${s.ok ? "connected" : `failed${s.error ? ` (${s.error})` : ""}`}`).join(", ");
    if (summary !== toolsLogged) { toolsLogged = summary; log.step("tools", summary); }
    const key = failedTools().sort().join(",");
    if (key === failedKey) return;
    failedKey = key;
    if (key && key !== dismissedKey) notices.add("tools-failed", toolsFailedText([...toolState.values()].filter((s) => !s.ok)));
    if (key) usage?.toolsFailed();
    else if (!key) notices.dismiss("tools-failed");
  });
  runner.on("launch", (id: string) => turns.setLaunch(id));

  const handle = (ch: string, fn: (...a: any[]) => unknown) => ipcMain.handle(ch, (_e, ...a) => fn(...a));
  handle(CH.getSettings, () => settings);
  handle(CH.saveSettings, (patch: Partial<Settings>) => { settings = mergeSettings(settings, patch); saveSettings(settings); if (patch?.appearance) applyAppearance(settings.appearance); return settings; });
  handle(CH.detectAgents, async () => {
    if (installedSinceDetect) { installedSinceDetect = false; resetShellEnvCache(); envP = loginShellEnv(); }
    const found = await detectAgents(await envP, envFor);
    for (const a of found) if (a.path) cliVersions.set(a.id, a.version);
    return found;
  });
  handle(CH.installAgent, async (agent: AgentId) => {
    const env = await envP;
    const cmd = installCommand(agent, env, process.platform);
    if (!cmd) return { started: false, command: null, link: INSTALL_LINKS[agent] };
    installedSinceDetect = true;
    const sh = setupShell(cmd, env);
    runSetup(sh.file, sh.args, p.root, env);
    return { started: true, command: cmd };
  });
  handle(CH.signInAgent, async (agent: AgentId) => {
    const env = envFor(agent, await envP);
    const info = await detectAgent(agent, env);
    if (!info.path) throw new Error(`${agent} isn't installed`);
    // Claude Code: signing in here, in the parent of every set's workspace, also answers its one-time folder trust.
    runSetup(info.path, signInArgs(agent, info.version), p.root, env);
  });
  handle(CH.stopTerminal, () => killSetup());
  ipcMain.on(CH.terminalInput, (_e, d: string) => (setupTerm ? setupTerm.write(d) : runner.write(d)));
  ipcMain.on(CH.terminalResize, (_e, c: number, r: number) => { setupTerm?.resize(c, r); runner.resize(c, r); });
  handle(CH.liveState, () => live.state);
  handle(CH.terminalReplay, () => scrollback.snapshot());
  handle(CH.liveStop, async () => { await live.call("lom.call", { target: "song", method: "stop_playing" }).catch(() => {}); });
  const readAlign = coalesced(() => alignCandidates((op, args) => live.call(op, args)));
  handle(CH.alignCandidates, async () => {
    if (!live.state.connected) return { midi: null, reason: "Live isn't connected", audio: [] };
    try { return await readAlign(); }
    catch { return { midi: null, reason: "Couldn't read Live just now. Try again in a moment.", audio: [] }; }
  });
  handle(CH.liveFind, () => findLive());
  handle(CH.liveInstallSurface, async () => { const env = await envP; return installSurface(env, (await offline(env)).live); });
  handle(CH.setOpenWithLive, (on: boolean) => {
    settings = { ...settings, openWithLive: on };
    saveSettings(settings);
    if (openAppFlag) writeOpenAppFlag(p.openAppFlag, on);
  });
  handle(CH.liveReveal, async (cardId: string) => {
    const card = turns.turns.flatMap((t) => t.cards).find((c) => c.id === cardId);
    if (card?.target) await live.revealInLive(card.target);
  });
  // The window may open web pages only; the main process also opens Report a problem's email draft. A test logs them.
  const openUrl = async (url: string) => {
    if (process.env.AUDIAL_TEST_OPEN_EXTERNAL === "log") fs.appendFileSync(path.join(p.home, "opened-urls.txt"), url + "\n");
    else await shell.openExternal(url);
  };
  const openExternal = async (url: string) => { if (/^https?:\/\//.test(url)) await openUrl(url); };
  handle(CH.audialStatus, async () => (audial = await audialStatus(APP_VERSION)));
  let audialPending: AudialPending | null = null; // a browser sign-in waiting: its code, shown in the window
  const onCode = (pending: AudialPending | null) => { audialPending = pending; send(CH.audialPending, pending); };
  handle(CH.getAudialPending, () => audialPending);
  handle(CH.audialSignIn, async () => {
    const was = audial.signedIn;
    audial = await signIn({ open: openExternal, appVersion: APP_VERSION, onCode });
    if (audial.signedIn && !was) usage?.signedIn();
    return audial;
  });
  handle(CH.audialSignOut, async () => (audial = await signOut(APP_VERSION)));
  handle(CH.audialWarmUp, async () => warmUp(await envP));
  // Undo this turn: each of the turn's actions, newest first, through the same history as History.
  handle(CH.undoTurn, async (id: unknown) => {
    const r = typeof id === "string" ? await turns.undoTurn(id, undoer()) : { ok: false as const, message: "That turn isn't listed any more." };
    if (r.ok) usage?.undo();
    log.step("undo", `turn ${String(id)}: ${r.ok ? "undone" : "conflicts" in r ? `${r.conflicts.length} changed since` : r.message}`);
    undoChanged();
    return r;
  });
  handle(CH.undoList, () => undoEntries());
  handle(CH.undoAction, async (id: unknown, force: unknown) => {
    const u = undoer();
    if (!u || typeof id !== "string") return { ok: false, message: "That action isn't in the history any more." };
    const r = await u.undo(id, force === true);
    log.step("undo", `${id}${force === true ? " (anyway)" : ""}: ${r.ok ? "undone" : "conflicts" in r ? `${r.conflicts.length} changed since` : r.message}`);
    undoChanged();
    return r;
  });
  // What Assist keeps in the set instead of deleting it, so its deletes can be undone, and removing that for good.
  handle(CH.undoKept, async () => (await undoer()?.kept()) ?? null);
  handle(CH.undoPurgeKept, async (items: unknown) => {
    const u = undoer();
    if (!u || !Array.isArray(items) || !items.every((x) => !!x && typeof x === "object")) return { ok: false, message: "Nothing was removed." };
    const r = await u.purgeKept(items);
    log.step("undo", `remove kept for good: ${r.ok ? `${r.removed} removed${r.failed.length ? `, ${r.failed.length} stayed` : ""}` : r.message}`);
    undoChanged();
    return r;
  });
  handle(CH.dismissNotice, (id: string) => {
    if (id.startsWith("tools-failed")) dismissedKey = failedKey;
    notices.dismiss(id);
  });
  handle(CH.getNotices, () => notices.list);
  handle(CH.getTurns, () => ({ turns: turns.turns }));
  handle(CH.startSession, async () => {
    killSetup();
    settings = { ...settings, onboarded: true };
    saveSettings(settings);
    if (live.state.connected && live.state.set_id) await runner.onSetChanged(live.state.set_id, live.state.name ?? "");
  });
  handle(CH.switchAgent, async (agent: AgentId) => {
    settings = { ...settings, agent };
    saveSettings(settings);
    await runner.switchAgent(agent);
  });
  handle(CH.chatSnapshot, () => {
    const chat = runner.chat ?? runner.exitedChat; // an exited chat still shows, saying the assistant stopped
    return chat ? { ...chat.snapshot(), agent: chat.agent } : { state: emptyChat(), seq: 0, agent: null };
  });
  handle(CH.chatSend, (text: string, files: unknown) => runner.chat?.send(String(text ?? ""), kinds((Array.isArray(files) ? files : []).map((f: any) => f?.path))) ?? false);
  handle(CH.chatInterrupt, () => runner.chat?.interrupt());
  handle(CH.chatUnqueue, (id: unknown) => (typeof id === "string" && runner.chat ? runner.chat.unqueue(id) : false));
  handle(CH.chatUnqueueAll, () => runner.chat?.unqueueAll());
  handle(CH.chatAnswer, (id: unknown, d: unknown) => { if (typeof id === "string" && isChatDecision(d)) runner.chat?.answer(id, d); });
  handle(CH.chatModels, async () => (await runner.chat?.models()) ?? []);
  handle(CH.chatSetModel, (id: string) => runner.chat?.setModel(id));
  handle(CH.chatSetSpeed, async (speed: unknown) => {
    if (!SPEEDS.includes(speed as Speed) || speed === settings.speed) return settings;
    settings = { ...settings, speed: speed as Speed };
    saveSettings(settings);
    await runner.setSpeed(settings.speed);
    return settings;
  });
  // Before the first start the window would otherwise show a terminal for a moment: show what the user chose.
  handle(CH.getChatStyle, () => (runner.launchId ? runner.style : viewFor(runner.agent ?? settings.agent, settings.chatStyle)));
  handle(CH.restartAgent, () => runner.restart());
  handle(CH.reconnectTools, async () => {
    const names = failedTools();
    log.step("reconnect tools", names.join(", ") || "none failed");
    if (!names.length) return;
    // A server that failed after an offline start may need the network (or another uv cache): its next start is online.
    const startedOffline = (n: string) => (n === "audial-live" ? launchedOffline.live : launchedOffline.audial);
    offlineTools.distrust(names.filter(startedOffline));
    await runner.reconnectTools(names); // in place where the CLI can: the same command
    const still = failedTools().filter(startedOffline);
    if (still.length) await runner.reconnectTools(still, { restart: true }); // a new launch, online
  });
  handle(CH.newChat, () => runner.newChat());
  handle(CH.exportsList, () => listExports(runner.workspace?.exportsDir ?? null));
  handle(CH.revealFile, (f: string) => shell.showItemInFolder(f));
  const kinds = (list: unknown): Attached[] => (Array.isArray(list) ? list : []).flatMap((x) => {
    if (typeof x !== "string" || !path.isAbsolute(x)) return [];
    try { return [{ path: x, kind: kindOf(x, fs.statSync(x).isDirectory()) }]; } catch { return []; }
  });
  handle(CH.fileKinds, kinds);
  // Files a reply names, to drag out of the chat (a Resynth preset onto the plug-in's window, a render into Live).
  // A drag needs its icon at once, so each file's is fetched when the chat asks which files exist.
  const dragIcons = new Map<string, NativeImage>();
  handle(CH.replyFiles, async (list: unknown) => {
    const files = existingFiles(list, runner.workspace?.dir ?? null);
    if (dragIcons.size > 200) dragIcons.clear();
    await Promise.all(files.filter((f) => !dragIcons.has(f)).map(async (f) => {
      const icon = await app.getFileIcon(f, { size: "normal" }).catch(() => null);
      if (icon && !icon.isEmpty()) dragIcons.set(f, icon);
    }));
    return files.map((f) => ({ path: f, kind: fileKind(f) }));
  });
  ipcMain.on(CH.dragFile, (e, p: unknown) => {
    const f = resolveFile(p, runner.workspace?.dir ?? null);
    if (!f) return;
    const icon = dragIcons.get(f) ?? nativeImage.createFromPath(path.join(resourcesDir(), "trayTemplate@2x.png"));
    if (!icon.isEmpty()) e.sender.startDrag({ file: f, icon });
  });
  handle(CH.pickFiles, async () => {
    const w = getWindow();
    // Files and folders in one picker is macOS only (elsewhere asking for both shows a folder picker).
    const opts: Electron.OpenDialogOptions = { title: "Add files for the assistant",
      properties: process.platform === "darwin" ? ["openFile", "openDirectory", "multiSelections"] : ["openFile", "multiSelections"] };
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? [] : kinds(r.filePaths);
  });
  handle(CH.openExternal, openExternal);
  // Help → Report a problem: a file the producer sends themselves, and an email draft; the app sends nothing.
  handle(CH.reportProblem, async () => {
    const r = await reportProblem({ appVersion: APP_VERSION, agent: settings.agent, cliVersion: settings.agent ? cliVersions.get(settings.agent) ?? null : null,
      live, bundled: bundledVersion(wheelPath()), open: openUrl });
    log.step("problem report", r ? `saved (${r.where})` : "no folder could take it");
    return r;
  });

  await swept;
  live.start();
  void audialCheck();

  return {
    live, runner, turns,
    busy: () => !!runner.chat?.state.working || turns.inTurn,
    shutdown: async () => {
      killSetup();
      await runner.stop();
      live.stop();
      await hub.close();
    },
  };
}

export { FREEDOM_LABELS };
