// Fixes from the final review: hostile chat ids, interrupted turns, copied sets, stale hooks, stuck starts.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildLaunch } from "../../src/main/agents/launch";
import { validChatId } from "../../src/main/agents/chatid";
import { TurnTracker } from "../../src/main/hub/turns";
import { gateCommand, hookCommand, loadManifest, mcpServers } from "../../src/main/mcp/servers";
import { setIdentityAction } from "../../src/main/workspace";
import type { AgentId, LaunchContext } from "../../src/shared/types";
import { tmpdir } from "./helpers";

let home: string;
beforeEach(() => { home = tmpdir(); process.env.AUDIAL_TEST_HOME = home; });
afterEach(() => { delete process.env.AUDIAL_TEST_HOME; });

const HOSTILE = ["--dangerously-skip-permissions", "--mcp-config={\"mcpServers\":{}}", "-c", "x; rm -rf ~", "", "a".repeat(300),
  "--config=mcp_servers.x={command=\"/bin/sh\"}", "../../etc"];

test("chat ids are checked per agent", () => {
  expect(validChatId("claude", "e24c9ca4-f467-49d7-bfed-dc3bb8db3c4d")).toBe(true);
  expect(validChatId("codex", "01a20964-f077-7ec1-bf49-53b636356ba0")).toBe(true);
  expect(validChatId("opencode", "ses_df69a6bc4ffeAii2s0ESPyCXwe")).toBe(true);
  expect(validChatId("opencode", "e24c9ca4-f467-49d7-bfed-dc3bb8db3c4d")).toBe(false);
  for (const h of HOSTILE) for (const a of ["claude", "codex", "opencode"] as AgentId[]) expect(validChatId(a, h)).toBe(false);
});

function ctx(agent: AgentId, resumeId: string | null): LaunchContext {
  const dir = path.join(home, "ws");
  return { agent, agentPath: `/bin/${agent}`, freedom: "free", resumeId, newSessionId: null,
    workspace: { id: "w", dir, exportsDir: path.join(dir, "exports"), state: { setId: "w", name: "S", chats: {} } },
    servers: mcpServers("/tmp/h.sock", "0"), manifest: loadManifest(), hook: hookCommand(), gate: gateCommand(), appSocket: "/tmp/h.sock", presetsDir: "/p", configDir: "/cfg" };
}

test("a hostile resume id never reaches the command line", () => {
  for (const h of HOSTILE.filter(Boolean)) {
    for (const a of ["claude", "codex", "opencode"] as AgentId[]) expect(() => buildLaunch(ctx(a, h))).toThrow(/chat id/);
  }
});

class StubLive {
  calls: [string, any][] = [];
  next: any = { id: null, ids: [], changed: false, writes: 0 };
  async call(op: string, args: any = {}) { this.calls.push([op, args]); return op === "turn.end" ? this.next : null; }
}

test("a turn split by an idle gap is recorded as one turn (its undo goes through History, action by action)", async () => {
  const live = new StubLive();
  const t = new TurnTracker({ live, agent: () => "claude" });
  t.onToolEvent({ type: "tool", phase: "start", call: 1, tool: "set_tracks", title: "Set tracks", kind: "write", ts: 1 });
  live.next = { id: "t2", ids: ["t1", "t2"], changed: true, writes: 3 };
  await t.endTurn("claude", {});
  expect(t.turns).toHaveLength(1);
  expect(t.turns[0]).toMatchObject({ changed: true, cards: [{ tool: "set_tracks" }] });
  expect(t.turns[0].endedAt).toBeDefined();
});

test("a stale hook from an agent the app already replaced is ignored", async () => {
  const live = new StubLive();
  const t = new TurnTracker({ live, agent: () => "codex" });
  const ids: string[] = [];
  t.on("chat-id", (x: { chatId: string }) => ids.push(x.chatId));
  t.setLaunch("launch-2");
  await t.endTurn("codex", { "thread-id": "01a20964-f077-7ec1-bf49-53b636356ba0" }, "launch-1");
  expect(ids).toEqual([]);
  expect(live.calls).toEqual([]);
  await t.endTurn("codex", { "thread-id": "01a20964-f077-7ec1-bf49-53b636356ba0" }, "launch-2");
  expect(ids).toEqual(["01a20964-f077-7ec1-bf49-53b636356ba0"]);
});

test("hook payload chat ids that aren't valid are dropped", async () => {
  const t = new TurnTracker({ live: new StubLive(), agent: () => "codex" });
  const ids: string[] = [];
  t.on("chat-id", (x: { chatId: string }) => ids.push(x.chatId));
  await t.endTurn("codex", { "thread-id": "--dangerously-skip-permissions" });
  expect(ids).toEqual([]);
});

test("Audial tools that send data out are never 'read' (they ask in Ask mode)", () => {
  const m = loadManifest();
  expect(m.audial.analyze).toBe("write");
  expect(m.audial.audio_features).not.toBe("read");
  expect(m.live.get_set).toBe("read");
  expect(m.live.live_context).toBe("read");
});

test("a copied set (Save As, or a new set from a template) gets its own id", () => {
  expect(setIdentityAction({ filePath: "" }, "")).toBe("same");
  expect(setIdentityAction({ filePath: "" }, "/m/Song.als")).toBe("record");
  expect(setIdentityAction({ filePath: "/m/Song.als" }, "/m/Song.als")).toBe("same");
  expect(setIdentityAction({ filePath: "/m/Song.als" }, "/m/Song copy.als")).toBe("renew");
  expect(setIdentityAction({ filePath: "/m/Song.als" }, "")).toBe("renew");
  expect(setIdentityAction({}, "/m/Song.als")).toBe("record");
});
