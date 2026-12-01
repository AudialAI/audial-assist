// The allowlist: the only events and fields usage data can have (the plan's table; TELEMETRY.md lists them).
// An event that isn't here is dropped; a field that isn't listed for its event is dropped; a value that doesn't have
// the listed shape is dropped. Free text never fits a field: names come from fixed lists or the bundled tool lists,
// versions must look like versions, and a stack is scrubbed again here (scrub.ts).
import os from "node:os";
import { ERROR_CATEGORIES, QUICK_ACTIONS } from "../../shared/telemetry";
import { scrubStack, type ScrubContext } from "./scrub";

export type Props = Record<string, unknown>;

/** What a field may hold. */
type Check = (v: unknown, ctx: AllowContext) => unknown | undefined;

export interface AllowContext {
  /** The bundled Live tools' names (resources/tools.json). */
  liveTools: Set<string>;
  /** The bundled Audial tools' names. */
  audialTools: Set<string>;
  /** For the second scrub of a stack (default: this computer's home and user, no app folders). */
  scrub?: ScrubContext;
}

const oneOf = (values: readonly string[]): Check => (v) => (typeof v === "string" && values.includes(v) ? v : undefined);
const matching = (re: RegExp): Check => (v) => (typeof v === "string" && re.test(v) ? v : undefined);
const bool: Check = (v) => (typeof v === "boolean" ? v : undefined);
const count = (max: number): Check => (v) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? v : undefined);

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,24})?$/;
/** Live's version as its control surface reports it: "12.4.16", "12.3b5". */
const LIVE_VERSION = /^\d{1,3}(?:\.\d{1,4}){0,3}(?:[ab]\d{1,3})?$/;
const CLI_VERSION = /^\d{1,4}\.\d{1,4}(?:\.\d{1,6})?(?:[-.+][0-9A-Za-z.]{1,24})?$/;
const OS_VERSION = /^\d{1,3}(?:\.\d{1,4}){0,2}$/;

/** Tool name -> times it ran, for bundled Live tools only (any other name is left out). */
const liveToolCounts: Check = (v, ctx) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v)) if (ctx.liveTools.has(k) && Number.isInteger(n) && n >= 1 && n <= 10_000) out[k] = n;
  return out;
};

function thisComputer(): ScrubContext {
  let user = "";
  try { user = os.userInfo().username; } catch { /* no name to scrub */ }
  return { appRoots: [], home: os.homedir(), user };
}

const stack: Check = (v, ctx) => {
  if (typeof v !== "string") return undefined;
  const s = scrubStack(v, ctx.scrub ?? thisComputer());
  return s.length <= 6000 ? s : s.slice(0, 6000);
};

const SCHEMA: Record<string, Record<string, Check>> = {
  app_first_open: { app_version: matching(VERSION), os: oneOf(["macos", "windows", "linux"]), os_version: matching(OS_VERSION),
    cpu: oneOf(["arm64", "x64", "ia32", "arm"]) },
  app_open: {},
  live_connected: { live_version: matching(LIVE_VERSION) },
  ai_detected: { cli: oneOf(["claude", "codex", "opencode"]), cli_version: matching(CLI_VERSION) },
  chat_started: { resumed: bool },
  turn_done: { duration_ms: count(86_400_000), live_tool_calls: count(10_000), live_tools: liveToolCounts, error: bool, changed: bool },
  undo: {},
  quick_action: { action: oneOf(QUICK_ACTIONS) },
  audial_signed_in: {},
  audial_tool: { tool: (v, ctx) => (typeof v === "string" && ctx.audialTools.has(v) ? v : undefined),
    result: oneOf(["ok", "error", "denied", "stopped"]) },
  align_result: { method: oneOf(["onset", "uniform", "original"]), basis: oneOf(["map", "identity", "far", "unsure", "none"]) },
  update_installed: { version: matching(VERSION) },
  error: { category: oneOf(ERROR_CATEGORIES), stack },
};

/** Each event's fields, by name (for the documentation test and TELEMETRY.md). */
export const EVENT_FIELDS: Record<string, readonly string[]> = Object.fromEntries(Object.entries(SCHEMA).map(([e, f]) => [e, Object.keys(f)]));

/** The event's fields that may go, or null when the event itself may not. */
export function allowed(event: string, props: Props, ctx: AllowContext): Props | null {
  if (!Object.hasOwn(SCHEMA, event)) return null;
  const fields = SCHEMA[event];
  const out: Props = {};
  for (const [name, check] of Object.entries(fields)) {
    if (!props || !Object.hasOwn(props, name)) continue;
    const v = check(props[name], ctx);
    if (v !== undefined) out[name] = v;
  }
  return out;
}
