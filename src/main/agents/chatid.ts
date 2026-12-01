import type { AgentId } from "../../shared/types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPENCODE = /^ses_[A-Za-z0-9]{6,64}$/;

/** A chat id this agent could have made. Chat ids come from the set's data and from hook payloads, so anything else
 * (a flag, a path, a command) is refused before it can reach an agent's command line. */
export function validChatId(agent: AgentId, id: unknown): id is string {
  if (typeof id !== "string") return false;
  return agent === "opencode" ? OPENCODE.test(id) : UUID.test(id);
}
