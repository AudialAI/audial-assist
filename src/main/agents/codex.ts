// Codex: everything through -c overrides at launch (TOML values), so ~/.codex/config.toml is never touched.
// The turn-end signal is `notify` (project hooks would need the user to trust them first).
import type { LaunchContext, LaunchSpec } from "../../shared/types";
import { SERVER_NAMES, ruleFor } from "./permissions";
import { toml, tomlKey } from "./quote";

export function codexLaunch(c: LaunchContext): LaunchSpec {
  const over: string[] = [];
  const set = (key: string, value: unknown) => over.push("-c", `${key}=${toml(value)}`);
  for (const key of ["live", "audial"] as const) {
    const srv = c.servers[key];
    const base = `mcp_servers.${tomlKey(SERVER_NAMES[key])}`;
    const dflt = c.freedom === "ask" ? "ask" : "allow";
    set(`${base}.command`, srv.command);
    set(`${base}.args`, srv.args);
    set(`${base}.env`, srv.env);
    set(`${base}.startup_timeout_sec`, 60);
    set(`${base}.default_tools_approval_mode`, dflt === "allow" ? "approve" : "prompt");
    for (const [tool, kind] of Object.entries(c.manifest[key])) {
      const a = ruleFor(key, tool, kind, c.freedom, c.style);
      if (a !== dflt) set(`${base}.tools.${tomlKey(tool)}.approval_mode`, a === "allow" ? "approve" : "prompt");
    }
  }
  const chat = c.style === "chat";
  if (!chat) set("notify", [...c.hook, "codex", "turn-end"]);
  set("sandbox_workspace_write.writable_roots", [c.presetsDir]);
  const resume = c.resumeId ? ["resume", c.resumeId] : [];
  // The chat view talks to `app-server`, which takes its folder and approvals per thread, not as flags.
  return {
    file: c.agentPath,
    args: chat ? ["app-server", ...over]
      : [...resume, "-C", c.workspace.dir, "-a", "on-request", "-s", "workspace-write", ...over],
    env: { AUDIAL_APP_SOCKET: c.appSocket },
    cwd: c.workspace.dir,
    ...(chat ? { chat: { resumeId: c.resumeId, title: c.workspace.state.name || "Untitled set", speed: c.speed ?? "thorough" } } : {}),
    files: [],
  };
}
