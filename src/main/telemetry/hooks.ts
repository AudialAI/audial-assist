// Where usage data comes from: the app's own emitters (Live, the runner), plus a few direct calls from app.ts.
// Each fact is sent where the funnel needs it (Live's version once per run, say), and only through the sink, which
// sends nothing unless the user chose Share.
import type { EventEmitter } from "node:events";
import type { ChatEvent } from "../../shared/chat";
import { ERROR_CATEGORIES } from "../../shared/telemetry";
import type { AgentId, LiveState, ToolManifest, Turn } from "../../shared/types";
import { UsageTurns } from "./turns";

/** The part of Telemetry the hooks use. */
export interface UsageSink {
  track(event: string, props?: Record<string, unknown>): boolean;
  error(category: string, err?: unknown): void;
  identify(uid: string | null | undefined): void;
  on(event: "sharing", fn: (on: boolean) => void): unknown;
}

export interface UsageHooks {
  /** The app found the assistant's CLI and starts it. */
  aiDetected(cli: AgentId, version: string | null): void;
  /** The terminal: Claude Code's prompt hook, with the turn it closed if the last one was interrupted. */
  terminalPrompt(interrupted: Turn | null): void;
  /** The terminal: an agent's turn-end hook, with the turn it closed. */
  terminalTurnEnd(t: Turn | null): void;
  undo(): void;
  /** A sign-in to Audial from the app (then the install is tied to the Audial uid). */
  signedIn(): void;
  /** The app's own tool servers didn't start. */
  toolsFailed(): void;
}

export interface UsageDeps {
  live: EventEmitter & { state: LiveState };
  /** Events used: "started" ({resumed}), "chat" (seq, ChatEvent), "exited", "failed" (category, error). */
  runner: EventEmitter;
  turns: { turns: Turn[]; settled(): Promise<void> };
  manifest: ToolManifest;
  /** The Audial uid this computer is signed in with (~/.audial/credentials.json), or null. */
  uid: () => string | null;
}

export function watchUsage(sink: UsageSink, deps: UsageDeps): UsageHooks {
  const counter = new UsageTurns((e, p) => { sink.track(e, p); }, {
    liveTools: new Set(Object.keys(deps.manifest.live ?? {})),
    audialTools: new Set(Object.keys(deps.manifest.audial ?? {})),
    latestTurn: async () => { await deps.turns.settled(); return deps.turns.turns.at(-1) ?? null; },
  });

  // Live: its version once per run (a reconnect to the same Live says nothing new).
  const liveSeen = new Set<string>();
  const liveNow = (s: LiveState) => {
    if (!s.connected) return;
    const v = typeof s.liveVersion === "string" ? s.liveVersion : "";
    if (liveSeen.has(v)) return;
    if (sink.track("live_connected", v ? { live_version: v } : {})) liveSeen.add(v);
  };
  deps.live.on("state", liveNow);

  deps.runner.on("started", (s: { resumed?: boolean }) => { sink.track("chat_started", { resumed: !!s?.resumed }); });
  deps.runner.on("chat", (_seq: number, e: ChatEvent) => counter.chatEvent(e));
  deps.runner.on("exited", () => sink.error("assistant_exited"));
  deps.runner.on("failed", (category: string, err: unknown) => {
    if ((ERROR_CATEGORIES as readonly string[]).includes(category)) sink.error(category, err);
  });

  // Share chosen while the app runs: what is true now (Live connected, the Audial sign-in) is reported then.
  sink.on("sharing", (on) => {
    if (!on) return;
    liveNow(deps.live.state);
    sink.identify(deps.uid());
  });
  sink.identify(deps.uid());

  const aiSeen = new Set<string>();
  return {
    aiDetected: (cli, version) => {
      const key = `${cli} ${version ?? ""}`;
      if (aiSeen.has(key)) return;
      if (sink.track("ai_detected", version ? { cli, cli_version: version } : { cli })) aiSeen.add(key);
    },
    terminalPrompt: (t) => counter.terminalPrompt(t),
    terminalTurnEnd: (t) => counter.terminalTurnEnd(t),
    undo: () => { sink.track("undo"); },
    signedIn: () => { sink.track("audial_signed_in"); sink.identify(deps.uid()); },
    toolsFailed: () => sink.error("tools_failed"),
  };
}
