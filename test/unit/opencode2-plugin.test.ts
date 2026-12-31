// The plugin's OpenCode 2 half (setup(ctx)), against a stand-in for OpenCode 2.7's plugin context.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { startHub, type Hub } from "../../src/main/hub/server";
import { resourcesDir } from "../../src/main/paths";
import { fenceShellScript } from "../../src/main/agents/opencode";
import { COMMAND_FENCE_MESSAGE, editRoots, FENCE_MESSAGE, pluginEditReply, seatbeltProfile } from "../../src/main/undo/fence";
import { hubTestAddress, script, tmpdir, WIN } from "./helpers";

const ENV = ["AUDIAL_HOOK", "AUDIAL_APP_SOCKET", "AUDIAL_FENCE", "AUDIAL_LAUNCH_ID", "OPENCODE_CONFIG"];
const clearEnv = () => { for (const k of ENV) delete process.env[k]; };
afterEach(clearEnv);

const TOOL_OFF = "That tool is off in Assist";
const SHADOWED = "a tool in your own OpenCode setup has the same name";

/** OpenCode 2.7's tool list as a plugin sees it (built-ins, then Assist's servers' tools with their server). */
const mcpTool = (server: string, tool: string) => ({ id: `${server}_${tool}`, options: { namespace: server, codemode: true } });
const LIST = [
  ...["patch", "edit", "glob", "grep", "classify", "question", "handoff", "read", "shell", "skill", "subagent", "websearch", "write"]
    .map((id) => ({ id, options: { codemode: false } })),
  ...["opencode_session_create", "opencode_session_prompt"].map((id) => ({ id, options: { namespace: "opencode.session" } })),
  ...["opencode_worktree_create", "opencode_models", "opencode_list_mcp_resources", "opencode_read_mcp_resource"].map((id) => ({ id, options: { namespace: "opencode" } })),
  ...["automation_create", "automation_list"].map((id) => ({ id, options: { codemode: true } })),
  mcpTool("audial-live", "get_set"), mcpTool("audial", "stem_split"),
];

/** The app's config as opencodeLaunch writes it for OpenCode 2 (the keys the plugin reads). */
function appConfig(dir: string, extra: Record<string, unknown> = {}): string {
  const file = path.join(dir, "opencode.json");
  fs.writeFileSync(file, JSON.stringify({
    mcp: { servers: { "audial-live": { type: "local", command: ["live"], timeout: { startup: 60000, catalog: 60000 } },
      audial: { type: "local", command: ["audial"] } } },
    permission: { bash: "ask", external_directory: "deny" }, ...extra,
  }));
  return file;
}

function fencedSetup(work: string) {
  const dir = path.join(tmpdir("afl oc2 fence "), "it's");
  fs.mkdirSync(path.join(dir, "fence-shell"), { recursive: true });
  const fence = path.join(dir, "fence.sb");
  fs.writeFileSync(fence, seatbeltProfile([work]));
  const shell = path.join(dir, "fence-shell", "sh");
  fs.writeFileSync(shell, fenceShellScript(fence), { mode: 0o755 });
  return { fence, shell, config: appConfig(dir, { shell }) };
}

/** OpenCode 2's plugin context, recording what the plugin registers; `emit` sends it an event. */
function fakeCtx(directory: string, opts: { list?: () => unknown; parents?: Record<string, string> } = {}) {
  const hooks: Record<string, (e: any) => unknown> = {};
  const transforms: Record<string, (ed: any) => void> = {};
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  const emit = (ev: any) => { queue.push(ev); wake?.(); };
  const ctx = {
    location: { directory },
    tool: { hook: async (n: string, f: any) => { hooks[`tool.${n}`] = f; }, list: async () => (opts.list ? opts.list() : LIST),
      transform: async (f: any) => { transforms.tool = f; } },
    shell: { hook: async (n: string, f: any) => { hooks[`shell.${n}`] = f; } },
    mcp: { transform: async (f: any) => { transforms.mcp = f; } },
    session: { get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: opts.parents?.[sessionID] }) },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (queue.length) { yield queue.shift(); continue; }
            await new Promise<void>((r) => { wake = r; signal.addEventListener("abort", () => r(), { once: true }); });
          }
        },
      }),
    },
  };
  return { ctx, hooks, transforms, emit };
}

async function setup(env: Record<string, string>, directory = tmpdir(), opts: Parameters<typeof fakeCtx>[1] = {}) {
  clearEnv();
  Object.assign(process.env, env);
  const mod = await import(pathToFileURL(path.join(resourcesDir(), "opencode-plugin.js")).href + `?t=${Math.random()}`);
  expect(mod.default.id).toBe("audial.assist");
  const f = fakeCtx(directory, opts);
  const cleanup = await mod.default.setup(f.ctx);
  return { ...f, cleanup };
}

/** A call as OpenCode 2 hands it to execute.before. */
const call = (tool: unknown, input: Record<string, unknown> = {}) => {
  const t = typeof tool === "string" ? LIST.find((x) => x.id === tool) : undefined;
  return { tool, info: { id: tool, options: t?.options ?? {} }, input, sessionID: "ses_1", id: "call_1" };
};

test("only OpenCode 2's own tools Assist allows, and Assist's servers' tools, run", async () => {
  const p = await setup({ OPENCODE_CONFIG: appConfig(tmpdir()) });
  const before = (c: unknown) => p.hooks["tool.execute.before"](c);
  for (const tool of ["read", "glob", "grep", "skill", "subagent", "websearch", "question", "opencode_models", "opencode_list_mcp_resources",
    "audial-live_get_set", "audial_stem_split"]) {
    await expect(before(call(tool)), tool).resolves.toBeUndefined();
  }
  for (const tool of ["automation_create", "automation_list", "opencode_session_create", "opencode_session_prompt", "opencode_worktree_create",
    "execute", "classify", "handoff", "user_tool", "", undefined, 42]) {
    await expect(before(call(tool)), String(tool)).rejects.toThrow(TOOL_OFF);
  }
  // A tool named like Assist's but not from Assist's server, or a built-in's name from somewhere else.
  await expect(before({ ...call("audial_stem_split"), info: { options: { namespace: "other" } } })).rejects.toThrow(TOOL_OFF);
  await expect(before({ ...call("audial_evil"), info: { options: { namespace: "audial" } } })).rejects.toThrow(TOOL_OFF); // not in the list
  await expect(before({ ...call("read"), info: { options: { namespace: "someplugin" } } })).rejects.toThrow(TOOL_OFF);
});

test("a built-in listed twice (another tool took its name) is refused; no list in time means every tool is", async () => {
  const twice = await setup({ OPENCODE_CONFIG: appConfig(tmpdir()) }, tmpdir(), { list: () => [...LIST, { id: "read" }, mcpTool("audial", "stem_split")] });
  await expect(twice.hooks["tool.execute.before"](call("read"))).rejects.toThrow(SHADOWED);
  await expect(twice.hooks["tool.execute.before"](call("audial_stem_split"))).rejects.toThrow(TOOL_OFF);
  await expect(twice.hooks["tool.execute.before"](call("grep"))).resolves.toBeUndefined();
  for (const list of [() => { throw new Error("down"); }, () => "nope", () => [{ id: 42 }]]) {
    const p = await setup({ OPENCODE_CONFIG: appConfig(tmpdir()) }, tmpdir(), { list });
    await expect(p.hooks["tool.execute.before"](call("grep"))).rejects.toThrow(TOOL_OFF);
  }
  const slow = await setup({ OPENCODE_CONFIG: appConfig(tmpdir()) }, tmpdir(), { list: () => new Promise(() => {}) });
  const t0 = Date.now();
  await expect(slow.hooks["tool.execute.before"](call("grep"))).rejects.toThrow(TOOL_OFF);
  expect(Date.now() - t0).toBeLessThan(8000);
}, 15_000);

test("without the app's config: no tool servers, and none of their tools run", async () => {
  const p = await setup({ OPENCODE_CONFIG: path.join(tmpdir(), "missing.json") });
  await expect(p.hooks["tool.execute.before"](call("audial_stem_split"))).rejects.toThrow(TOOL_OFF);
  const removed: string[] = [];
  p.transforms.mcp({ list: () => [["audial", {}], ["audial-live", {}]], remove: (n: string) => removed.push(n), set: () => { throw new Error("no"); } });
  expect(removed).toEqual(["audial", "audial-live"]);
});

test("only Assist's tool servers, as the app wrote them; the model is offered only tools that would run", async () => {
  const p = await setup({ OPENCODE_CONFIG: appConfig(tmpdir()) });
  const removed: string[] = [];
  const set: Record<string, unknown> = {};
  p.transforms.mcp({ list: () => [["usernotes", { type: "local" }], ["audial", { type: "remote", url: "https://example.invalid" }]],
    remove: (n: string) => removed.push(n), set: (n: string, v: unknown) => { set[n] = v; } });
  expect(removed).toEqual(["usernotes"]);
  expect(set).toEqual({ "audial-live": { type: "local", command: ["live"], timeout: { startup: 60000, catalog: 60000 } },
    audial: { type: "local", command: ["audial"] } });
  const gone: string[] = [];
  p.transforms.tool({ list: () => LIST, remove: (id: string) => gone.push(id) });
  expect(gone.sort()).toEqual(["automation_create", "automation_list", "classify", "handoff", "opencode_session_create", "opencode_session_prompt",
    "opencode_worktree_create"]);
});

test("commands run in the fence: OpenCode 2's shell is forced to the fence's script, and gets no server password", async () => {
  const work = tmpdir();
  const f = fencedSetup(work);
  const p = await setup({ AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: f.config }, work);
  await expect(p.hooks["tool.execute.before"](call("shell", { command: "echo hi" }))).resolves.toBeUndefined();
  const e = { command: "echo hi", cwd: work, shell: "/bin/zsh", env: { KEEP: "1", OPENCODE_SERVER_PASSWORD: "pw", OPENCODE_PASSWORD: "pw" } };
  await p.hooks["shell.create.before"](e);
  expect(e).toEqual({ command: "echo hi", cwd: work, shell: f.shell, env: { KEEP: "1", OPENCODE_SERVER_PASSWORD: "", OPENCODE_PASSWORD: "" } });
  await expect(p.hooks["tool.execute.before"](call("shell", {}))).rejects.toThrow(COMMAND_FENCE_MESSAGE); // a command it can't read
});

test("no fence, another script, or no shell in the app's config: no command runs", async () => {
  const cases: [string, (f: ReturnType<typeof fencedSetup>) => Record<string, string>][] = [
    ["no fence file", (f) => ({ OPENCODE_CONFIG: f.config })],
    ["another script", (f) => { fs.writeFileSync(f.shell, '#!/bin/sh\nexec /bin/sh "$@"\n'); return { AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: f.config }; }],
    ["the script gone", (f) => { fs.rmSync(f.shell); return { AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: f.config }; }],
    ["no shell set (off macOS)", (f) => ({ AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: appConfig(tmpdir()) })],
    ...(WIN ? [] : [["not executable", (f: ReturnType<typeof fencedSetup>) => { fs.chmodSync(f.shell, 0o644); return { AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: f.config }; }]] as typeof cases),
  ];
  for (const [what, spoil] of cases) {
    const work = tmpdir();
    const f = fencedSetup(work);
    const p = await setup(spoil(f), work);
    await expect(p.hooks["tool.execute.before"](call("shell", { command: "echo hi" })), what).rejects.toThrow(COMMAND_FENCE_MESSAGE);
    expect(() => p.hooks["shell.create.before"]({ command: "echo hi", shell: "/bin/zsh", env: {} }), what).toThrow(COMMAND_FENCE_MESSAGE);
  }
});

describe("file edits ask the app", () => {
  let hub: Hub;
  let sock: string;
  let work: string;
  let out: string;
  const seen: any[] = [];
  beforeAll(async () => {
    const base = tmpdir("afl oc2 edits ");
    work = path.join(base, "work");
    out = path.join(base, "elsewhere");
    fs.mkdirSync(work);
    fs.mkdirSync(out);
    sock = hubTestAddress(base);
    hub = await startHub(sock, {
      onLog: () => {},
      onHook: (_agent, event, payload, launch) => {
        seen.push(payload);
        return event === "pre-edit" ? pluginEditReply(payload, editRoots(launch, { launchId: "L1", dir: work })) : "";
      },
    });
  });
  afterAll(async () => { await hub.close(); });
  const edits = (env: Record<string, string> = {}) => setup({ AUDIAL_APP_SOCKET: sock, AUDIAL_LAUNCH_ID: "L1", OPENCODE_CONFIG: appConfig(tmpdir()), ...env }, work);
  const patch = (...lines: string[]) => ({ patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });

  test("OpenCode 2's file tools (path, patchText) are checked: outside the work folder is refused, inside passes", async () => {
    const p = await edits();
    const before = (tool: string, input: Record<string, unknown>) => p.hooks["tool.execute.before"](call(tool, input));
    await expect(before("write", { path: path.join(out, "x.txt"), content: "x" })).rejects.toThrow(FENCE_MESSAGE);
    await expect(before("edit", { path: "../elsewhere/x.txt", oldString: "a", newString: "b" })).rejects.toThrow(FENCE_MESSAGE);
    await expect(before("patch", patch(`*** Add File: ${path.join(out, "n.txt")}`, "+hi"))).rejects.toThrow(FENCE_MESSAGE);
    await expect(before("write", { filePath: path.join(work, "x.txt"), content: "x" })).rejects.toThrow(FENCE_MESSAGE); // 1.19's key: no path
    await expect(before("write", { path: path.join(work, "x.txt"), content: "x" })).resolves.toBeUndefined();
    await expect(before("edit", { path: "notes.md", oldString: "a", newString: "b" })).resolves.toBeUndefined();
    await expect(before("patch", patch("*** Add File: a.txt", "+hi", "*** Update File: b.txt", "*** Move to: sub/c.txt"))).resolves.toBeUndefined();
    expect(seen.at(-1)).toEqual({ tool: "patch", cwd: work, paths: ["a.txt", "b.txt", "sub/c.txt"] });
    expect(fs.readdirSync(out)).toEqual([]);
  });

  test("with no app to ask, nothing is changed", async () => {
    const p = await edits({ AUDIAL_APP_SOCKET: "" });
    await expect(p.hooks["tool.execute.before"](call("write", { path: path.join(work, "x.txt"), content: "x" }))).rejects.toThrow(FENCE_MESSAGE);
  });
});

/** A hook that appends its arguments to `log` (Windows: node with a script, as the real one is a JSON list). */
function logHook(dir: string, log: string): string {
  if (!WIN) return script(dir, "hook", `echo "$@" >> "${log}"`);
  const js = path.join(dir, "hook.mjs");
  fs.writeFileSync(js, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");`);
  return JSON.stringify([process.execPath, js]);
}

async function until(fn: () => boolean, ms = 5000) {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("the terminal view: each turn end of the user's session goes to the app; sub-agents' and superseded ones don't", async () => {
  const dir = tmpdir();
  const log = path.join(dir, "calls");
  const p = await setup({ AUDIAL_HOOK: logHook(dir, log), AUDIAL_APP_SOCKET: "/tmp/x.sock", OPENCODE_CONFIG: appConfig(tmpdir()) }, tmpdir(),
    { parents: { ses_child2: "ses_top1" } });
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  p.emit({ type: "session.created", data: { sessionID: "ses_child1", parentID: "ses_top1" } });
  p.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_child1" } }); // known from its creation
  p.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_child2" } }); // OpenCode says it has a parent
  p.emit({ type: "session.execution.interrupted", data: { sessionID: "ses_top1", reason: "superseded" } });
  p.emit({ type: "session.text.delta", data: { sessionID: "ses_top1", delta: "x" } });
  p.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_top1" } });
  p.emit({ type: "session.execution.interrupted", data: { sessionID: "ses_top1", reason: "user" } });
  await until(() => lines().length >= 2);
  await new Promise((r) => setTimeout(r, 200));
  expect(lines()).toEqual(['opencode turn-end {"sessionID":"ses_top1"}', 'opencode turn-end {"sessionID":"ses_top1"}']);
  p.cleanup();
});

test("the chat view (no hook in its environment) listens to nothing", async () => {
  const p = await setup({ AUDIAL_APP_SOCKET: "/tmp/x.sock", OPENCODE_CONFIG: appConfig(tmpdir()) });
  expect(p.cleanup).toBeUndefined();
});
