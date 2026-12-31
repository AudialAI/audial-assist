// IPC channel names and the renderer's API (exposed as window.audial by the preload script).
import type { Attached } from "./attach";
import type { ChatDecision, ChatEvent, ChatModel, ChatState } from "./chat";
import type { ReplyFile } from "./files";
import type { QuickActionId, SentEvent, TelemetryView, UsageChoice } from "./telemetry";
import type {
  AgentId, AgentInfo, AlignCandidates, AudialPending, AudialStatus, ChatStyle, ExportFile, Freedom, KeptItem, KeptItems, LiveState, Notice,
  ProblemReport, PurgeResult, Settings, Speed, StartupGate, Turn, UndoEntry, UndoResult,
} from "./types";

export const CH = {
  getSettings: "settings:get",
  saveSettings: "settings:save",
  detectAgents: "agents:detect",
  installAgent: "agents:install",
  signInAgent: "agents:signin",
  stopTerminal: "terminal:stop",
  terminalData: "terminal:data",
  terminalInput: "terminal:input",
  terminalResize: "terminal:resize",
  terminalPaste: "terminal:paste",
  terminalExit: "terminal:exit",
  liveState: "live:state",
  liveFind: "live:find",
  alignCandidates: "align:candidates",
  liveInstallSurface: "live:install-surface",
  liveReveal: "live:reveal",
  setOpenWithLive: "live:open-with-live",
  audialStatus: "audial:status",
  audialSignIn: "audial:sign-in",
  audialSignOut: "audial:sign-out",
  audialWarmUp: "audial:warm-up",
  audialPending: "audial:pending",
  audialChanged: "audial:changed",
  getAudialPending: "audial:pending-get",
  turns: "turns:changed",
  undoTurn: "turns:undo",
  undoList: "undo:list",
  undoAction: "undo:action",
  undoChanged: "undo:changed",
  undoKept: "undo:kept",
  undoPurgeKept: "undo:purgeKept",
  notices: "notices:changed",
  getNotices: "notices:get",
  getTurns: "turns:get",
  dismissNotice: "notices:dismiss",
  startSession: "session:start",
  switchAgent: "session:switch",
  restartAgent: "session:restart",
  reconnectTools: "session:reconnect-tools",
  newChat: "session:new-chat",
  exportsList: "exports:list",
  revealFile: "exports:reveal",
  openExternal: "app:open-external",
  reportProblem: "app:report-problem",
  pathForFile: "app:path-for-file",
  terminalReplay: "terminal:replay",
  liveStop: "live:stop",
  startupError: "app:startup-error",
  startupGate: "app:startup-gate",
  retryStart: "app:retry-start",
  continueStart: "app:continue-start",
  relaunch: "app:relaunch",
  quit: "app:quit",
  fileKinds: "files:kinds",
  replyFiles: "files:in-reply",
  dragFile: "files:drag",
  pickFiles: "files:pick",
  chatEvent: "chat:event",
  chatReset: "chat:reset",
  chatSnapshot: "chat:snapshot",
  chatSend: "chat:send",
  chatInterrupt: "chat:interrupt",
  chatUnqueue: "chat:unqueue",
  chatUnqueueAll: "chat:unqueue-all",
  chatAnswer: "chat:answer",
  chatModels: "chat:models",
  chatSetModel: "chat:set-model",
  chatSetSpeed: "chat:set-speed",
  chatStyle: "chat:style",
  getChatStyle: "chat:style-get",
  usageView: "usage:view",
  usageChoose: "usage:choose",
  usageSent: "usage:sent",
  usageQuickAction: "usage:quick-action",
  usageWindowError: "usage:window-error",
} as const;

export interface AudialApi {
  getSettings(): Promise<Settings>;
  saveSettings(s: Partial<Settings>): Promise<Settings>;
  detectAgents(): Promise<AgentInfo[]>;
  /** movedTo: OpenCode 2's data folder, moved aside so OpenCode 1.19 can start (its chats and sign-ins are kept there). */
  installAgent(agent: AgentId): Promise<{ started: boolean; command: string | null; link?: string; movedTo?: string }>;
  signInAgent(agent: AgentId): Promise<void>;
  stopTerminal(): Promise<void>;
  /** The agent's output; `seq` numbers it (setup terminals send none). */
  onTerminalData(fn: (data: string, seq?: number) => void): () => void;
  /** What the agent printed before this window attached. */
  terminalReplay(): Promise<{ text: string; seq: number }>;
  onTerminalExit(fn: (info: { code: number | null }) => void): () => void;
  onPaste(fn: (text: string) => void): () => void;
  terminalInput(data: string): void;
  terminalResize(cols: number, rows: number): void;
  onLiveState(fn: (s: LiveState) => void): () => void;
  liveState(): Promise<LiveState>;
  /** The MIDI clip selected in Live and the audio tracks under it, for the Align MIDI to audio picker. */
  alignCandidates(): Promise<AlignCandidates>;
  findLive(): Promise<{ app: string; name: string; version: string }[]>;
  installSurface(): Promise<{ ok: boolean; output: string }>;
  reveal(cardId: string): Promise<void>;
  /** Stop Live's transport (after the assistant pressed play). */
  liveStop(): Promise<void>;
  setOpenWithLive(on: boolean): Promise<void>;
  audialStatus(): Promise<AudialStatus>;
  audialSignIn(): Promise<AudialStatus>;
  audialSignOut(): Promise<AudialStatus>;
  audialWarmUp(): Promise<{ ok: boolean; error?: string }>;
  /** A sign-in waiting in the browser (its code), or null. */
  audialPending(): Promise<AudialPending | null>;
  onAudialPending(fn: (p: AudialPending | null) => void): () => void;
  /** The account, each time the app asks Audial again (after a reply that used one of its tools, for one). */
  onAudialStatus(fn: (s: AudialStatus) => void): () => void;
  onTurns(fn: (turns: Turn[]) => void): () => void;
  /** Undo this turn: each of its actions, newest first, through the history; it stops at the first that changed since. */
  undoTurn(turnId: string): Promise<UndoResult>;
  /** The open set's history: every action the assistant took in it (kept 30 days), newest first. */
  listUndo(): Promise<UndoEntry[]>;
  /** Undo one action; undoing an undo is Redo. Without `force`, something changed since comes back as conflicts and
   * nothing is changed. */
  undoAction(id: string, force?: boolean): Promise<UndoResult>;
  /** What Assist keeps in the set instead of having deleted it (muted tracks, switched-off devices); null without Live. */
  undoKept(): Promise<KeptItems | null>;
  /** Remove those from the set for good: the actions that kept them can't be undone after. */
  undoPurgeKept(items: KeptItem[]): Promise<PurgeResult>;
  /** The history changed (an action was recorded or undone, or another set opened). */
  onUndoChanged(fn: (entries: UndoEntry[]) => void): () => void;
  onNotices(fn: (n: Notice[]) => void): () => void;
  notices(): Promise<Notice[]>;
  turns(): Promise<{ turns: Turn[] }>;
  dismissNotice(id: string): Promise<void>;
  startSession(): Promise<void>;
  switchAgent(agent: AgentId): Promise<void>;
  restartAgent(): Promise<void>;
  /** Try the assistant's tool servers that didn't start again (in place, or by restarting it on the same chat). */
  reconnectTools(): Promise<void>;
  /** Close this chat (its assistant stops) and start an empty one with the same assistant. */
  newChat(): Promise<void>;
  exports(): Promise<ExportFile[]>;
  revealFile(p: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  /** Help → Report a problem: saves the report, shows it in Finder or File Explorer and opens an email draft to Audial.
   * The app sends nothing itself. */
  reportProblem(): Promise<ProblemReport>;
  pathForFile(f: File): string;
  /** Why the app couldn't start, or null when it did. */
  startupError(): Promise<{ message: string; log: string } | null>;
  /** What holds the start, if anything (main.ts); the window shows it until it's cleared. */
  startupGate(): Promise<StartupGate>;
  /** Checks again (and carries over again); null once the app has started. */
  retryStart(): Promise<StartupGate>;
  /** After a failed carry-over: start without it for now (the next start tries again). */
  continueStart(): Promise<StartupGate>;
  relaunch(): Promise<void>;
  quit(): Promise<void>;
  /** What each dropped path is (files that no longer exist are left out). */
  fileKinds(paths: string[]): Promise<Attached[]>;
  /** Which of the files a reply names exist (a preset, a render, an export), to offer them for dragging. */
  replyFiles(paths: string[]): Promise<ReplyFile[]>;
  /** Start dragging a file out of the window (onto a plug-in, into Live, to Finder); call it from dragstart. */
  dragFile(path: string): void;
  /** The system file picker; [] when cancelled. */
  pickFiles(): Promise<Attached[]>;
  /**
   * The chat as it is now, with the number of the last event in it (later events carry larger numbers), and the
   * assistant it is with (null while no chat is running).
   */
  chatSnapshot(): Promise<{ state: ChatState; seq: number; agent: AgentId | null }>;
  onChatEvent(fn: (seq: number, e: ChatEvent) => void): () => void;
  /** A new chat session started: fetch the snapshot again. */
  onChatReset(fn: () => void): () => void;
  /** False when the assistant isn't ready, is replying, or there is no chat. */
  chatSend(text: string, files: Attached[]): Promise<boolean>;
  /** Stop: messages still waiting come back to the message box first. */
  chatInterrupt(): Promise<void>;
  /** Cancel a waiting message (it leaves the chat's queue; the window puts it back in the box); false once read. */
  chatUnqueue(id: string): Promise<boolean>;
  /** ↑ in an empty message box: every waiting message comes back to it, in order. */
  chatUnqueueAll(): Promise<void>;
  chatAnswer(id: string, decision: ChatDecision): Promise<void>;
  chatModels(): Promise<ChatModel[]>;
  chatSetModel(id: string): Promise<void>;
  /** Saves Fast or Thorough (for every chat) and tells the running assistant; resolves with the saved settings. */
  chatSetSpeed(speed: Speed): Promise<Settings>;
  /** The running session's style (after any fallback to the terminal). */
  chatStyle(): Promise<ChatStyle>;
  onChatStyle(fn: (s: ChatStyle) => void): () => void;
  freedomLabels: Record<Freedom, string>;
  /** Usage data (TELEMETRY.md): whether it can be on here, and what the user chose. */
  usage(): Promise<TelemetryView>;
  usageChoose(choice: UsageChoice): Promise<TelemetryView>;
  /** Every event PostHog accepted from this install (the last 200), oldest first: "Show what's shared". */
  usageSent(): Promise<SentEvent[]>;
  /** A quick action was used (sent only with sharing on). */
  usageQuickAction(id: QuickActionId): void;
  /** An error in the window: the main process scrubs it, and sends it only with sharing on. */
  usageWindowError(e: { name?: string; stack?: string }): void;
}

declare global {
  interface Window { audial: AudialApi }
}
