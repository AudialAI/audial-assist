import type { ChatStyle, Freedom, ToolKind, ToolManifest } from "../../shared/types";

/** Whether a Live or Audial tool runs without asking. Shell, file and web permissions are left to each CLI. */
export function approvalFor(kind: ToolKind, freedom: Freedom): "allow" | "ask" {
  if (freedom === "never") return "allow";
  if (freedom === "free") return kind === "destructive" ? "ask" : "allow";
  return kind === "read" ? "allow" : "ask";
}

export const SERVER_NAMES = { live: "audial-live", audial: "audial" } as const;

/** One of Audial's jobs: a tool that uploads a file or starts a run. Signing in, reading the account and the affiliate tools aren't. */
export function isAudialJob(tool: string, kind: ToolKind): boolean {
  return kind === "write" && tool !== "sign_in" && !tool.startsWith("affiliate_");
}

/**
 * Joining the affiliate program accepts terms, payout setup starts a Stripe account, and leaving turns the code off.
 * Each is the person's own decision and changes their account outside Assist, where History can't undo it, so these
 * always ask, whatever the freedom setting (even "never ask") and in both views.
 */
const ALWAYS_ASK = new Set(["affiliate_join", "affiliate_payout_link", "affiliate_leave"]);

/**
 * The rule a CLI gets for a tool. In the chat view every Audial job goes to the app, which decides each call when it
 * comes, by the user's Audial plan at that moment (main/audial/gate.ts): a subscriber's run as their choice of
 * freedom says. The terminal view has no such card, so there the user's choice stands.
 */
export function ruleFor(server: "live" | "audial", tool: string, kind: ToolKind, freedom: Freedom, style: ChatStyle | undefined): "allow" | "ask" {
  if (server === "audial" && ALWAYS_ASK.has(tool)) return "ask";
  if (server === "audial" && style === "chat" && isAudialJob(tool, kind)) return "ask";
  return approvalFor(kind, freedom);
}

/** Every tool as [server name, tool name, allow|ask]. */
export function toolRules(manifest: ToolManifest, freedom: Freedom, style?: ChatStyle): [string, string, "allow" | "ask"][] {
  const out: [string, string, "allow" | "ask"][] = [];
  for (const key of ["live", "audial"] as const) {
    for (const [tool, kind] of Object.entries(manifest[key])) out.push([SERVER_NAMES[key], tool, ruleFor(key, tool, kind, freedom, style)]);
  }
  return out;
}
