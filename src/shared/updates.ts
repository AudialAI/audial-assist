// Updates: the status the window shows, its IPC channels and its API (window.audialUpdates, from the preload script).
// Kept apart from window.audial so the update code stays in one place.

export type UpdateStatus =
  /** No update feed: a development run (or a test without one). */
  | { state: "off"; reason: string }
  /** Nothing to do. `upToDate`: the last check found nothing newer (false: never checked, or it couldn't). */
  | { state: "idle"; upToDate: boolean; checkedAt: number | null }
  | { state: "checking" }
  | { state: "downloading"; version: string; percent: number | null }
  /** Downloaded. `waiting`: the user said restart, held until the reply (or the turn in Live) ends. */
  | { state: "ready"; version: string; waiting: boolean }
  | { state: "restarting"; version: string }
  /** A check the user asked for, or a download, failed. */
  | { state: "error"; message: string; checkedAt: number | null };

export type RestartAnswer = "restarting" | "waiting" | "nothing" | "failed";

export const UPDATE_CH = {
  status: "update:status",
  changed: "update:changed",
  check: "update:check",
  restart: "update:restart",
  later: "update:later",
} as const;

export interface UpdatesApi {
  status(): Promise<UpdateStatus>;
  /** Settings' "Check for updates". */
  check(): Promise<UpdateStatus>;
  /** Restart into the downloaded update now, or as soon as the reply (or the turn in Live) ends. */
  restart(): Promise<RestartAnswer>;
  /** Not now: it installs when the app quits. */
  later(): Promise<void>;
  onStatus(fn: (s: UpdateStatus) => void): () => void;
}

declare global {
  interface Window { audialUpdates: UpdatesApi }
}
