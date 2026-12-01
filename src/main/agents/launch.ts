import type { LaunchContext, LaunchSpec } from "../../shared/types";
import { validChatId } from "./chatid";
import { claudeLaunch } from "./claude";
import { codexLaunch } from "./codex";
import { opencodeLaunch } from "./opencode";

/** The exact command, environment and config files for one agent in one workspace. */
export function buildLaunch(c: LaunchContext): LaunchSpec {
  if (c.resumeId !== null && !validChatId(c.agent, c.resumeId)) throw new Error(`refusing an invalid ${c.agent} chat id`);
  if (c.newSessionId !== null && !validChatId("claude", c.newSessionId)) throw new Error("refusing an invalid new chat id");
  if (c.agent === "claude") return claudeLaunch(c);
  if (c.agent === "codex") return codexLaunch(c);
  return opencodeLaunch(c);
}
