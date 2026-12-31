// The one place the app's shared shapes are defined (main process, preload and renderer all import these).

export type AgentId = "claude" | "codex" | "opencode";
export type Freedom = "ask" | "free" | "never";
export type ToolKind = "read" | "write" | "destructive";

export const AGENT_NAMES: Record<AgentId, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

/** unsupported: installed, but a version Assist can't run (an OpenCode 2 before 2.7, or a later major): the window offers the one it can. */
export interface AgentInfo { id: AgentId; path: string | null; version: string | null; signedIn: boolean | null; unsupported?: boolean }

export interface LaunchSpec {
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  files: { path: string; content: string; mode?: number }[];
  /** Set only for style "chat": the saved chat to resume, the title to give a new one, and the speed it starts with.
   * roots (Codex): the folders its own file changes may write to, the work folder first (absent: cwd only). sandbox
   * (Codex): each thread's sandbox, workspace-write on macOS, read-only elsewhere (absent: read-only). opencode2: an
   * OpenCode 2 launch (its chat adapter is OpenCode 2's). */
  chat?: { resumeId: string | null; title: string; speed?: Speed; roots?: string[]; sandbox?: "workspace-write" | "read-only"; opencode2?: true };
  /** The terminal view: the app stops the assistant unless its plugin says it started (the hub's plugin-ready) in
   * this many ms (OpenCode 2, whose fence is its plugin). */
  readyWithinMs?: number;
}

export interface McpServerSpec { command: string; args: string[]; env: Record<string, string> }

export interface ToolManifest { live: Record<string, ToolKind>; audial: Record<string, ToolKind> }

export interface WorkspaceState {
  setId: string;
  name: string;
  /** Where the set was saved when this workspace last saw it ("" while unsaved). */
  filePath?: string;
  chats: Partial<Record<AgentId, string>>;
  lastAgent?: AgentId;
}

export interface Workspace { id: string; dir: string; exportsDir: string; state: WorkspaceState }

export interface LaunchContext {
  agent: AgentId;
  agentPath: string;
  /** The agent CLI's version, as detect.ts read it. Absent or null: unknown. */
  agentVersion?: string | null;
  workspace: Workspace;
  freedom: Freedom;
  resumeId: string | null;
  newSessionId: string | null;
  servers: { live: McpServerSpec; audial: McpServerSpec };
  manifest: ToolManifest;
  /** The hook, as the start of a command (servers.ts hookCommand): the agent adds `<agent> <event> [json]`. */
  hook: string[];
  /** The fence's gate for Claude Code's file edits, as the start of a command (servers.ts gateCommand). */
  gate: string[];
  appSocket: string;
  presetsDir: string;
  /** The app's own folder for this set's agent config, outside the set's folder (which Codex may write to). */
  configDir: string;
  /** Codex: the app's own Codex home (CODEX_HOME), never the user's (agents/codex.ts). */
  codexHome?: string;
  /** Absent means "terminal". */
  style?: ChatStyle;
  /** Absent means "thorough" (no override). */
  speed?: Speed;
}

export type ChatStyle = "chat" | "terminal";
/** Codex has no terminal view in Assist: its terminal asks the user directly before running a command outside the set's
 * work folder, and what that changed could be neither recorded nor undone. Its chat view lets the app refuse it. */
export const hasTerminalView = (agent: AgentId | null | undefined): boolean => agent !== "codex";
/** The view an assistant runs in: the one the user chose, or the chat view for one that has no terminal view. */
export const viewFor = (agent: AgentId | null | undefined, chosen: ChatStyle): ChatStyle => (hasTerminalView(agent) ? chosen : "chat");
/** "fast": the app asks the assistant for less thinking; "thorough": the user's own CLI setting applies. */
export type Speed = "fast" | "thorough";

/** What holds the start before anything runs: the earlier app (named LEGACY.name) still running, or a carry-over of its
 * data that failed. null: nothing does. */
export type StartupGate = { kind: "legacy-running" } | { kind: "carry-failed"; error: string } | null;
export const SPEEDS: Speed[] = ["fast", "thorough"];

export type Appearance = "system" | "light" | "dark";
export const APPEARANCES: Appearance[] = ["system", "light", "dark"];

export interface Settings {
  agent: AgentId | null; freedom: Freedom; openWithLive: boolean; onboarded: boolean; chatStyle: ChatStyle; speed: Speed;
  /** The colour theme: follow the computer's light/dark setting, or always one of them. */
  appearance: Appearance;
  /** The note that Audial can do a job better, for a user without a plan: false turns it off (Settings). */
  audialTips?: boolean;
  /** When the note last named each of Audial's tools (ms since 1970): at most once a week each. */
  audialTipsShown?: Record<string, number>;
}

export interface AudialStatus { signedIn: boolean; email?: string; subscribed?: boolean; remaining?: number | null; error?: string }
/** A browser sign-in waiting for approval: the code the approval page shows (null if the API sent none). */
export interface AudialPending { code: string | null; url: string }

/** `ref`: the track's id (#ref), from control surface 0.1.2 on. */
export interface SelectedTrack { index: number | null; ref?: number | null; name: string; kind: "midi" | "audio" | "group" | "return" | "master" }

export interface DetailClip {
  track: number | null; track_ref?: number | null; track_name: string; slot: number | null; start: number | null; name: string;
  length: number | null; is_midi: boolean;
}

/** The Align MIDI to audio picker's choices: the selected arrangement MIDI clip, and the audio tracks under it.
 * clip: Live's name for it ("" when it has none); start: its start in the arrangement (beats). */
export interface AlignMidi { clip: string; track: string; trackName: string; ref: number; start: number }
export interface AlignAudio { ref: string; name: string; above: boolean }
export interface AlignCandidates { midi: AlignMidi | null; reason?: string; audio: AlignAudio[] }

export interface TurnInfo { open: string | null; last: { id: string; changed: boolean; undone: boolean } | null }

/** Live as the app sees it: the control surface's state event plus whether we're connected. */
export interface LiveState {
  connected: boolean;
  liveVersion?: string;
  tempo?: number;
  playing?: boolean;
  position?: number | null;
  signature?: [number, number];
  file_path?: string;
  name?: string;
  set_id?: string | null;
  selected_track?: SelectedTrack | null;
  detail_clip?: DetailClip | null;
  turn?: TurnInfo;
}

/** One line of audial-live's action log. */
export interface ToolEvent {
  type: "tool";
  phase: "start" | "end";
  call: number;
  tool: string;
  title: string;
  kind: ToolKind;
  args?: Record<string, unknown>;
  ok?: boolean;
  error?: string;
  ms?: number;
  summary?: string;
  ts: number;
  /** The history record this call made (it changed something), whether it succeeded or not. */
  undo?: { id: string; files: number; live: number };
  /** The call's history record couldn't be closed (it stays on disk, pending, and can still be undone). */
  undo_error?: string;
}

/** The span a playing tool records, in the units its arguments used (bars start at 1). */
export interface PlayRange { start: number; end: number; unit: "bar" | "beat" }

export interface CardTarget { track?: number | string; clip?: { track: number | string; slot?: number; start?: number } }

export interface Card {
  id: string;
  turnId: string;
  tool: string;
  title: string;
  kind: ToolKind;
  status: "running" | "ok" | "error";
  summary: string;
  startedAt: number;
  ms?: number;
  target?: CardTarget;
  /** The tool plays the song in real time (export, analysis): the user mustn't touch the transport meanwhile. */
  plays?: boolean;
  playRange?: PlayRange | null;
  /** The call pressed play or fired clips. */
  startsPlayback?: boolean;
  /** This call's playback is still going (cleared when Live next stops). */
  playingNow?: boolean;
  /** The history record of what this call changed: it can be undone on its own. */
  undoId?: string;
}

export interface Turn {
  id: string;
  agent: AgentId;
  cards: Card[];
  startedAt: number;
  endedAt?: number;
  /** Live says the turn changed the set. */
  changed?: boolean;
  /** The id the reply's own records carry in History (`turn`: its chat turn, or the terminal's): the assistant's
   * commands and file edits, and what Audial's runs downloaded. Undo this turn takes those back with its cards'. */
  history?: string | null;
}

/** Who made a history record: a tool server, an agent's own tools, or the app (an undo). */
export type UndoSource = "audial-live" | "claude" | "codex" | "opencode" | "assist";
/** Something that changed after the action, so undoing it would overwrite it: `what` (a path, or a thing in Live) and `why`.
 * `forceable` false: Undo anyway can't go ahead regardless (Assist can't put that back), so the window doesn't offer it. */
export interface Conflict { kind: "file" | "live"; what: string; why: string; forceable?: boolean }

/** One action in the set's history, as History lists it. `undoOf`: this is the undo of that action (undoing it is redo).
 * `pending`: the action never finished (Assist or its tools stopped partway); its Undo puts back what it changed.
 * `call`: the tool call's number in its server's log (null for the app's own records). `purged`: the user removed what
 * it kept in the set for good, so it can't be undone any more. */
export interface UndoEntry {
  id: string; at: number; title: string; tool: string; source: UndoSource;
  turn?: string | null; files: number; live: number; undone: boolean; undoOf?: string | null;
  irreversible?: string[]; pending: boolean; problem?: string | null; call?: number | null; purged?: boolean;
}
/** `record`: the undo's own history record. `conflicts`: nothing was changed; Undo anyway (force) would. `stoppedAt`:
 * the History title of the action Undo this turn stopped at (the newer ones are undone). */
export type UndoResult = { ok: true; record: string } | { ok: false; conflicts: Conflict[]; stoppedAt?: string } | { ok: false; message: string };
/** One thing Assist keeps in the set instead of having deleted it, so that delete can be undone: a muted track, or a
 * switched-off device (`device`, its path, and `names`). Where it is now, and `kept`: the action that kept it. */
export interface KeptItem {
  track: { index: number; name: string; kind: string }; device?: number[]; names?: string[];
  kept: { action: string; at: unknown };
}
export interface KeptItems { tracks: KeptItem[]; devices: KeptItem[] }
/** `removed`: how many went; `failed`: why each that couldn't go stayed. */
export type PurgeResult = { ok: true; removed: number; failed: string[] } | { ok: false; message: string };

export interface ExportFile { name: string; path: string; kind: "audio" | "midi"; size: number; mtime: number }

/** What Help → Report a problem did: the report's file name and where it was saved (null: no folder could take it). */
export type ProblemReport = { name: string; where: "downloads" | "desktop" | "temp" } | null;

/** Notices shown as cards outside any turn (Audial plan, sign-in, the assistant stopping). */
export interface Notice { id: string; kind: "audial-plan" | "audial-tip" | "audial-signed-out" | "agent-exited" | "surface-update" | "tools-failed" | "opencode-v2" | "starting" | "info"; text: string }
