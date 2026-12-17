// What each agent's chat adapter offers the chat session, whatever the CLI's structured mode looks like.
import type { ChatDecision, ChatInput, ChatModel } from "../../shared/chat";
import type { LaunchSpec, Speed } from "../../shared/types";

/** start() rejects with this when the saved chat id was refused, so the session can start fresh. */
export class ResumeFailedError extends Error {}

/** One of the CLI's tool (MCP) servers, once it has connected or failed. */
export interface ToolServer { name: string; ok: boolean; error?: string }

/**
 * Events: "event" (e: ChatEvent, never type "user"), "chat-id" (id: string), "exit" ({ code: number | null }),
 * "tools" (servers: ToolServer[]): what the CLI last said about its tool servers (a failed one leaves the assistant
 * without those tools; the CLIs don't retry by themselves). With steer: "taken" (id), the assistant read a message
 * handed over mid-reply; "steer-failed" (id), it won't (the session then sends it after the reply).
 */
export interface ChatAdapter extends NodeJS.EventEmitter {
  /** Spawn the CLI and make it ready for the first message. Resolves after emitting {type:"ready"}. Rejects with
   * ResumeFailedError when spec.chat.resumeId was refused, with Error for anything else. */
  start(spec: LaunchSpec, baseEnv: Record<string, string>): Promise<void>;
  send(input: ChatInput): void;
  /**
   * Optional: hand over a message while a reply runs, for the assistant to read after its current step, as its own
   * CLI does with a message typed mid-reply. True when handed over (then "taken" or "steer-failed" follows, once);
   * false when it can't take one now.
   */
  steer?(id: string, input: ChatInput): boolean;
  /** Optional: take back a message handed over with steer, if the assistant hasn't read it yet; true if taken back. */
  unsteer?(id: string): Promise<boolean>;
  interrupt(): void;
  /** Unknown or already-answered ids are ignored. `reason`: with "deny", what the assistant is told (where the CLI can
   * pass it on; Codex can't, so its instructions say what a refusal means). */
  answer(permissionId: string, decision: ChatDecision, reason?: string): void;
  models(): Promise<ChatModel[]>;
  setModel(id: string): Promise<void>;
  /** Fast or Thorough from the next message on: "applied", or "restart" when the CLI can only take it at launch (the
   * runner then restarts it, resuming the same chat). The speed it starts with is spec.chat.speed. */
  setSpeed(speed: Speed): Promise<"applied" | "restart">;
  /** Try these tool servers again: "done" once tried (a "tools" event says how they are now), or "restart" when the
   * CLI can only start them at launch (the runner then restarts it, resuming the same chat). */
  reconnectTools(names: string[]): Promise<"done" | "restart">;
  /** Stops the CLI (and anything it is doing); resolves once its process has exited, or after about 3 s at most. */
  kill(): Promise<void>;
}
