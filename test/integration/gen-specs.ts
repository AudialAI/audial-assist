// Write the three agents' launch specs for a temp workspace and print them as JSON (used by agent-config.test.ts).
import fs from "node:fs";
import path from "node:path";
import { buildLaunch } from "../../src/main/agents/launch";
import { gateCommand, hookCommand, loadManifest, mcpServers } from "../../src/main/mcp/servers";
import type { AgentId, LaunchSpec } from "../../src/shared/types";

export function specsFor(ws: string, agentPaths: Record<AgentId, string>): Record<AgentId, LaunchSpec> {
  const out = {} as Record<AgentId, LaunchSpec>;
  for (const agent of ["claude", "codex", "opencode"] as AgentId[]) {
    out[agent] = buildLaunch({
      agent, agentPath: agentPaths[agent], freedom: "free", resumeId: null,
      newSessionId: agent === "claude" ? "11111111-2222-4333-8444-555555555555" : null,
      workspace: { id: "it", dir: ws, exportsDir: path.join(ws, "exports"), state: { setId: "it", name: "Integration", chats: {} } },
      servers: mcpServers(path.join(ws, "hub.sock"), "0.1.0"), manifest: loadManifest(), hook: hookCommand(), gate: gateCommand(),
      appSocket: path.join(ws, "hub.sock"), presetsDir: path.join(ws, "Presets"), configDir: path.join(ws, "agent-config"),
      codexHome: path.join(ws, "codex-home"), // the app's own Codex home, never the user's (agents/codex.ts)
    });
    for (const f of out[agent].files) { fs.mkdirSync(path.dirname(f.path), { recursive: true }); fs.writeFileSync(f.path, f.content); }
  }
  return out;
}
