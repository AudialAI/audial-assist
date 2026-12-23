// Usage data, as the window shows it: the choice, the plain-words list of what is sent, and the local log of what
// was. The main process holds the allowlist itself (src/main/telemetry/events.ts); a unit test keeps the two, and
// TELEMETRY.md, naming the same events and fields.

export type UsageChoice = "share" | "none";

export interface TelemetryView {
  /** False when this copy of the app never sends anything (AUDIAL_TELEMETRY=0, DO_NOT_TRACK=1, a development run). */
  available: boolean;
  /** Why it's off, in plain words (only when not available). */
  off?: string;
  /** null: not chosen yet, so the first-run choice shows. */
  choice: UsageChoice | null;
  /** The random id events are sent from (made at the first "Share"), for a deletion request. */
  installId: string | null;
}

/** One event as it was sent and accepted, for "Show what's shared". */
export interface SentEvent { at: string; event: string; distinct_id: string; properties: Record<string, unknown> }

/** The quick actions, by fixed id. */
export const QUICK_ACTIONS = ["split_stems", "synth_preset", "add_vocals", "align", "mix_check", "export"] as const;
export type QuickActionId = (typeof QUICK_ACTIONS)[number];

/** What an error report can be about. */
export const ERROR_CATEGORIES = [
  "main_crash", "main_rejection", "renderer_crash", "renderer_error", "start_failed", "assistant_start_failed",
  "assistant_exited", "chat_view_failed", "tools_failed",
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

/** Every event, when it is sent and what each field holds, in the words the first-run choice and Settings use. */
export const USAGE_EVENTS: { event: string; when: string; fields: Record<string, string> }[] = [
  { event: "app_first_open", when: "The first time the app opens with sharing on",
    fields: { app_version: "the app's version", os: "macOS or Windows", os_version: "its version number", cpu: "Apple silicon or Intel (arm64 or x64)" } },
  { event: "app_open", when: "Each time the app opens", fields: {} },
  { event: "live_connected", when: "Live connects", fields: { live_version: "Live's version number" } },
  { event: "ai_detected", when: "The app starts your AI", fields: { cli: "Claude Code, Codex or OpenCode", cli_version: "its version number" } },
  { event: "chat_started", when: "A chat starts", fields: { resumed: "whether it carries on an earlier chat" } },
  { event: "turn_done", when: "The assistant finishes a reply",
    fields: { duration_ms: "how long it took", live_tool_calls: "how many Live tools ran", live_tools: "how many times each Live tool ran, by its name in the app",
      error: "whether anything went wrong", changed: "whether it changed the set" } },
  { event: "undo", when: "You press Undo this turn", fields: {} },
  { event: "quick_action", when: "You use a quick action", fields: { action: "which one" } },
  { event: "audial_signed_in", when: "You sign in to Audial", fields: {} },
  { event: "audial_tool", when: "One of Audial's tools runs", fields: { tool: "which tool", result: "whether it worked, failed, was declined or stopped" } },
  { event: "align_result", when: "Align MIDI to audio finishes", fields: { method: "how the notes were moved", basis: "where the alignment started from" } },
  { event: "update_installed", when: "The app opens after an update", fields: { version: "the new version" } },
  { event: "error", when: "Something breaks", fields: { category: "what kind of problem", stack: "where in the app's code, with every message, path and name removed" } },
];

/** The one plain line under the choice, the same on the first run and in Settings. */
export const USAGE_LINE = "Which features you use and the errors the app runs into. Never what you type, file or set names, " +
  "or audio. If you sign in to Audial, it's linked to your Audial account.";

/** Never sent, whatever you choose. */
export const NEVER_COLLECTED = [
  "what you type, and the assistant's replies",
  "file paths",
  "set, track and clip names",
  "audio",
  "plug-in settings",
  "your Audial key or email",
];
