import { EventEmitter } from "node:events";
import type { Notice } from "../shared/types";
import { SERVER_NAMES } from "./agents/permissions";
import type { ToolServer } from "./chat/adapter";

/** Cards that aren't about a tool call: Audial's plan or sign-in, the assistant stopping. One per kind. */
export class Notices extends EventEmitter {
  list: Notice[] = [];
  add(kind: Notice["kind"], text: string): void {
    this.list = [...this.list.filter((n) => n.kind !== kind), { id: `${kind}-${Date.now()}`, kind, text }];
    this.emit("changed", this.list);
  }
  dismiss(idOrKind: string): void {
    const before = this.list.length;
    this.list = this.list.filter((n) => n.id !== idOrKind && n.kind !== idOrKind);
    if (this.list.length !== before) this.emit("changed", this.list);
  }
}

/** The app's own tool servers, by the names it gives them in the assistant's config (servers.ts). */
export const APP_TOOLS: Record<string, string> = { [SERVER_NAMES.live]: "Live tools", [SERVER_NAMES.audial]: "Audial tools" };

/** The card for tool servers that didn't start: which ones, and a hint when they timed out (no internet). */
export function toolsFailedText(failed: ToolServer[]): string {
  const names = failed.map((s) => APP_TOOLS[s.name] ?? s.name);
  const what = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  const timedOut = failed.some((s) => /timed? ?out/i.test(s.error ?? ""));
  return `The assistant's ${what} didn't start, so it can't use them right now. `
    + (timedOut ? "They timed out: check your internet, then press Reconnect." : "Press Reconnect to try again.");
}
