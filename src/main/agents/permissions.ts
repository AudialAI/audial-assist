import type { Freedom, ToolKind, ToolManifest } from "../../shared/types";

/** Whether a Live or Audial tool runs without asking. Shell, file and web permissions are left to each CLI. */
export function approvalFor(kind: ToolKind, freedom: Freedom): "allow" | "ask" {
  if (freedom === "never") return "allow";
  if (freedom === "free") return kind === "destructive" ? "ask" : "allow";
  return kind === "read" ? "allow" : "ask";
}

export const SERVER_NAMES = { live: "audial-live", audial: "audial" } as const;

/** Every tool as [server name, tool name, allow|ask]. */
export function toolRules(manifest: ToolManifest, freedom: Freedom): [string, string, "allow" | "ask"][] {
  const out: [string, string, "allow" | "ask"][] = [];
  for (const key of ["live", "audial"] as const) {
    for (const [tool, kind] of Object.entries(manifest[key])) out.push([SERVER_NAMES[key], tool, approvalFor(kind, freedom)]);
  }
  return out;
}
