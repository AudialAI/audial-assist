import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { startHub, type Hub } from "../../src/main/hub/server";
import { resourcesDir } from "../../src/main/paths";
import { fenceShellScript } from "../../src/main/agents/opencode";
import { COMMAND_FENCE_MESSAGE, editRoots, FENCE_MESSAGE, pluginEditReply, seatbeltProfile } from "../../src/main/undo/fence";
import { hubTestAddress, script, tmpdir, WIN } from "./helpers";

/** A hook that appends its arguments to `log`: a sh script, or on Windows (where the real one is a JSON list: uv and
 * the Python hook) node with a script. */
function logHook(dir: string, log: string): string[] {
  if (!WIN) return [script(dir, "hook", `echo "$@" >> "${log}"`)];
  const js = path.join(dir, "hook.mjs");
  fs.writeFileSync(js, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");`);
  return [process.execPath, js];
}
const asEnv = (argv: string[]) => (argv.length === 1 ? argv[0] : JSON.stringify(argv));

/** What the plugin reads from its environment: each test sets only its own. */
const ENV = ["AUDIAL_HOOK", "AUDIAL_APP_SOCKET", "AUDIAL_FENCE", "AUDIAL_LAUNCH_ID", "OPENCODE_CONFIG"];
const clearEnv = () => { for (const k of ENV) delete process.env[k]; };
afterEach(clearEnv);

async function plugin(env: Record<string, string>, client?: unknown, directory?: string) {
  clearEnv();
  Object.assign(process.env, env);
  const mod = await import(pathToFileURL(path.join(resourcesDir(), "opencode-plugin.js")).href + `?t=${Math.random()}`);
  return mod.default.server({ client, directory }); // OpenCode 1.19 calls the default export's server()
}

test("the OpenCode plugin reports a top-level session's idle, and ignores sub-sessions", async () => {
  const dir = tmpdir();
  const log = path.join(dir, "calls");
  const hook = logHook(dir, log);
  const client = { session: { get: async ({ path: p }: { path: { id: string } }) => ({ data: { id: p.id, parentID: p.id === "ses_child1" ? "ses_parent1" : undefined } }) } };
  const hooks = await plugin({ AUDIAL_HOOK: asEnv(hook), AUDIAL_APP_SOCKET: "/tmp/x.sock" }, client);
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_child1" } } });
  await hooks.event({ event: { type: "message.updated", properties: {} } });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_parent1" } } });
  expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(['opencode turn-end {"sessionID":"ses_parent1"}']);
});

test("the plugin also runs a hook given as a JSON list (Windows: uv and the Python hook)", async () => {
  const dir = tmpdir();
  const log = path.join(dir, "calls");
  const hook = logHook(dir, log);
  const client = { session: { get: async () => ({ data: {} }) } };
  const hooks = await plugin({ AUDIAL_HOOK: JSON.stringify([...hook, "run", "x.py"]), AUDIAL_APP_SOCKET: "/tmp/x.sock" }, client);
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_top1" } } });
  expect(fs.readFileSync(log, "utf8").trim()).toBe('run x.py opencode turn-end {"sessionID":"ses_top1"}');
});

test("in the chat view (no hook in its environment) a turn end reports nothing: the app reads the event stream", async () => {
  const client = { session: { get: async () => { throw new Error("not asked"); } } };
  const hooks = await plugin({ AUDIAL_APP_SOCKET: "/tmp/x.sock", AUDIAL_FENCE: "/tmp/fence.sb" }, client);
  await expect(hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_top1" } } })).resolves.toBeUndefined();
});

// ---- the fence ----

const call = (tool: string) => ({ tool, sessionID: "ses_1", callID: "call_1" });

/** OpenCode 1.19.3's registry with none of the user's own tools (src/tool/registry.ts: its built-ins, `question` on). */
const REGISTRY = ["invalid", "question", "bash", "read", "glob", "grep", "edit", "write", "task", "webfetch", "todowrite", "websearch",
  "skill", "apply_patch"];
/** The plugin's client (OpenCode's SDK), of which the fence uses only `tool.ids`: GET /experimental/tool/ids. */
const registryClient = (ids: unknown = REGISTRY, extra: Record<string, unknown> = {}) => ({ tool: { ids: async () => ({ data: ids }) }, ...extra });

/** The app's config folder as opencodeLaunch writes it on macOS (a space and a quote in its path): the sandbox profile,
 * OpenCode's shell (the fence's script) and the config naming that shell. */
function fencedSetup(work: string) {
  const dir = path.join(tmpdir("afl oc fence "), "Audial Assist", "it's");
  fs.mkdirSync(path.join(dir, "fence-shell"), { recursive: true });
  const fence = path.join(dir, "fence.sb");
  fs.writeFileSync(fence, seatbeltProfile([work]));
  const shell = path.join(dir, "fence-shell", "sh");
  fs.writeFileSync(shell, fenceShellScript(fence), { mode: 0o755 });
  return { fence, shell, config: appConfig(dir, { shell }) };
}

/** The plugin as OpenCode runs it: loaded, then handed the merged config. */
async function configured(env: Record<string, string>, work: string) {
  const hooks = await plugin(env, registryClient(), work);
  const cfg: Record<string, any> = merged();
  await hooks.config(cfg);
  return { hooks, cfg };
}

test("bash runs in the fence as written: OpenCode's shell is the fence's script", async () => {
  const work = path.join(tmpdir("afl oc work "), "Maya's set");
  fs.mkdirSync(work);
  const f = fencedSetup(work);
  const { hooks, cfg } = await configured({ AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: f.config }, work);
  expect(cfg.shell).toBe(f.shell);
  const args = { command: `echo "it's"`, description: "d", workdir: work };
  await hooks["tool.execute.before"](call("bash"), { args });
  expect(args).toEqual({ command: `echo "it's"`, description: "d", workdir: work }); // the model's own command, untouched
  if (process.platform !== "darwin") return;
  // OpenCode runs each command as `<shell> -c <command>`, so in the sandbox.
  const sh = (c: string) => spawnSync(f.shell, ["-c", c], { cwd: work, encoding: "utf8", timeout: 5000 });
  expect(sh(`echo "it's"`).stdout).toBe("it's\n");
  expect(sh("echo in > inside.txt").status).toBe(0);
  expect(fs.readFileSync(path.join(work, "inside.txt"), "utf8")).toBe("in\n");
  // Not under $TMPDIR (the profile allows that), and never under the real home.
  const out = path.join(process.cwd(), `oc-fence-outside-${process.pid}.txt`);
  try {
    expect(sh(`echo out > '${out}'`).status).not.toBe(0);
    expect(fs.existsSync(out)).toBe(false);
  } finally {
    fs.rmSync(out, { force: true });
  }
});

test("no fence file means bash is refused", async () => {
  const work = tmpdir();
  const f = fencedSetup(work);
  for (const env of [{}, { AUDIAL_FENCE: "" }] as Record<string, string>[]) {
    const { hooks } = await configured({ OPENCODE_CONFIG: f.config, ...env }, work);
    const args = { command: "echo hi" };
    await expect(hooks["tool.execute.before"](call("bash"), { args })).rejects.toThrow(COMMAND_FENCE_MESSAGE);
    expect(args.command).toBe("echo hi");
  }
  const { hooks } = await configured({ AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: f.config }, work);
  for (const args of [{}, { command: 42 }]) {
    await expect(hooks["tool.execute.before"](call("bash"), { args })).rejects.toThrow(COMMAND_FENCE_MESSAGE); // a command it can't read
  }
});

test("bash is refused unless OpenCode's shell is still the fence's script, as the app wrote it", async () => {
  // OpenCode falls back to the user's shell, outside the sandbox, when the one it's given isn't a file
  // (1.19.3 core src/shell.ts select), and a plugin of the user's could change the setting after Assist's ran.
  const cases: [string, (f: ReturnType<typeof fencedSetup>, cfg: Record<string, any>) => void][] = [
    ["another shell set after the fence's hook", (_f, cfg) => { cfg.shell = "/bin/zsh"; }],
    ["no shell set", (_f, cfg) => { delete cfg.shell; }],
    ["the script gone", (f) => { fs.rmSync(f.shell); }],
    ["a folder in its place", (f) => { fs.rmSync(f.shell); fs.mkdirSync(f.shell); }],
    ["another script", (f) => { fs.writeFileSync(f.shell, '#!/bin/sh\nexec /bin/sh "$@"\n'); }],
    ["the script for another profile", (f) => { fs.writeFileSync(f.shell, fenceShellScript(path.join(path.dirname(f.fence), "other.sb"))); }],
    ...(WIN ? [] : [["not executable", (f: ReturnType<typeof fencedSetup>) => { fs.chmodSync(f.shell, 0o644); }]] as typeof cases),
  ];
  for (const [what, spoil] of cases) {
    const work = tmpdir();
    const f = fencedSetup(work);
    const { hooks, cfg } = await configured({ AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: f.config }, work);
    spoil(f, cfg);
    const args = { command: "echo hi" };
    await expect(hooks["tool.execute.before"](call("bash"), { args }), what).rejects.toThrow(COMMAND_FENCE_MESSAGE);
    expect(args.command).toBe("echo hi");
  }
  // Before OpenCode has handed the plugin its config, there's no shell to check: refused too.
  const work = tmpdir();
  const f = fencedSetup(work);
  const hooks = await plugin({ AUDIAL_FENCE: f.fence, OPENCODE_CONFIG: f.config }, registryClient(), work);
  await expect(hooks["tool.execute.before"](call("bash"), { args: { command: "echo hi" } })).rejects.toThrow(COMMAND_FENCE_MESSAGE);
  // Off macOS the app sets no shell (and OpenCode's own permission denies bash): refused as well.
  const off = await configured({ OPENCODE_CONFIG: appConfig(tmpdir()) }, work);
  await expect(off.hooks["tool.execute.before"](call("bash"), { args: { command: "echo hi" } })).rejects.toThrow(COMMAND_FENCE_MESSAGE);
});

test("commands don't get the OpenCode server's password: that server runs outside the sandbox", async () => {
  const hooks = await plugin({}, registryClient());
  // What OpenCode's bash tool adds to each command's environment (src/tool/shell.ts, the shell.env hook).
  const out = { env: { KEEP: "1", OPENCODE_SERVER_PASSWORD: "from-another-plugin" } as Record<string, string> };
  await hooks["shell.env"]({ cwd: "/x", sessionID: "ses_1", callID: "call_1" }, out);
  expect(out.env).toEqual({ KEEP: "1", OPENCODE_SERVER_PASSWORD: "", OPENCODE_SERVER_USERNAME: "" });
});

describe("file edits ask the app", () => {
  let hub: Hub;
  let sock: string;
  let work: string;
  let out: string;
  const seen: { launch: string | null; payload: any }[] = [];
  beforeAll(async () => {
    const base = tmpdir("afl oc edits ");
    work = path.join(base, "work");
    out = path.join(base, "elsewhere");
    fs.mkdirSync(work);
    fs.mkdirSync(out);
    sock = hubTestAddress(base);
    hub = await startHub(sock, {
      onLog: () => {},
      // As the app answers it (app.ts): the running launch L1's work folder.
      onHook: (_agent, event, payload, launch) => {
        seen.push({ launch, payload });
        return event === "pre-edit" ? pluginEditReply(payload, editRoots(launch, { launchId: "L1", dir: work })) : "";
      },
    });
  });
  afterAll(async () => { await hub.close(); });

  const edits = (env: Record<string, string> = {}) => plugin({ AUDIAL_APP_SOCKET: sock, AUDIAL_LAUNCH_ID: "L1",
    AUDIAL_FENCE: "/tmp/fence.sb", OPENCODE_CONFIG: appConfig(tmpdir()), ...env }, registryClient(), work);
  const patch = (...lines: string[]) => ({ patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });

  test("an edit outside the work folder throws the fence message", async () => {
    const hooks = await edits();
    const before = (tool: string, args: unknown) => hooks["tool.execute.before"](call(tool), { args });
    await expect(before("edit", { filePath: path.join(out, "x.txt"), oldString: "a", newString: "b" })).rejects.toThrow(FENCE_MESSAGE);
    await expect(before("write", { filePath: path.join(out, "x.txt"), content: "x" })).rejects.toThrow(FENCE_MESSAGE);
    await expect(before("write", { filePath: "../elsewhere/x.txt", content: "x" })).rejects.toThrow(FENCE_MESSAGE); // relative: from the session's folder
    fs.symlinkSync(out, path.join(work, "link"));
    await expect(before("write", { filePath: path.join(work, "link", "x.txt"), content: "x" })).rejects.toThrow(FENCE_MESSAGE);
    // A patch: every path it names is checked, the target of a move too.
    await expect(before("apply_patch", patch(`*** Add File: ${path.join(out, "new.txt")}`, "+hi"))).rejects.toThrow(FENCE_MESSAGE);
    await expect(before("apply_patch", patch("*** Add File: in.txt", "+hi", "*** Delete File: ../elsewhere/old.txt"))).rejects.toThrow(FENCE_MESSAGE);
    await expect(before("apply_patch", patch("*** Update File: in.txt", `*** Move to: ${path.join(out, "moved.txt")}`, "@@", "-a", "+b")))
      .rejects.toThrow(FENCE_MESSAGE);
    await expect(before("apply_patch", patch("*** Add File: in.txt\r", "+hi\r", `*** Add File: ${path.join(out, "crlf.txt")}\r`, "+hi\r"))).rejects.toThrow(FENCE_MESSAGE);
    expect(fs.readdirSync(out)).toEqual([]);
  });

  test("an edit inside passes", async () => {
    const hooks = await edits();
    const before = (tool: string, args: unknown) => hooks["tool.execute.before"](call(tool), { args });
    await expect(before("edit", { filePath: path.join(work, "x.txt"), oldString: "a", newString: "b" })).resolves.toBeUndefined();
    await expect(before("write", { filePath: path.join(work, "new", "sub", "x.txt"), content: "x" })).resolves.toBeUndefined();
    await expect(before("write", { filePath: "notes.md", content: "x" })).resolves.toBeUndefined(); // relative: from the session's folder
    await expect(before("apply_patch", patch("*** Add File: a.txt", "+hi", "*** Update File: b.txt", "*** Move to: sub/c.txt", "@@",
      "-a", "+b", `*** Delete File: ${path.join(work, "d.txt")}`))).resolves.toBeUndefined();
    const last = seen.at(-1)!;
    expect(last.launch).toBe("L1");
    expect(last.payload).toEqual({ tool: "apply_patch", cwd: work, paths: ["a.txt", "b.txt", "sub/c.txt", path.join(work, "d.txt")] });
    // Tools that write nothing are never asked about.
    const n = seen.length;
    await expect(before("read", { filePath: path.join(out, "x.txt") })).resolves.toBeUndefined();
    await expect(before("audial-live_get_set", {})).resolves.toBeUndefined();
    expect(seen.length).toBe(n);
  });

  test("an edit from a launch the app isn't running, or with no app to ask, is refused", async () => {
    const inside = { filePath: path.join(work, "x.txt"), content: "x" };
    for (const env of [{ AUDIAL_LAUNCH_ID: "L0" }, { AUDIAL_LAUNCH_ID: "" }, { AUDIAL_APP_SOCKET: "" },
      { AUDIAL_APP_SOCKET: path.join(tmpdir(), "no-such.sock") }] as Record<string, string>[]) {
      const hooks = await edits(env);
      await expect(hooks["tool.execute.before"](call("write"), { args: inside }), JSON.stringify(env)).rejects.toThrow(FENCE_MESSAGE);
    }
  });

  test("an edit whose paths can't be read from its arguments is refused without asking", async () => {
    const hooks = await edits();
    const n = seen.length;
    for (const [tool, args] of [["write", {}], ["write", { filePath: "" }], ["edit", { filePath: 42 }], ["apply_patch", {}],
      ["apply_patch", { patchText: 42 }], ["apply_patch", { patchText: "no patch here" }], ["apply_patch", patch("*** Add File: ", "+hi")],
      ["apply_patch", patch("*** Update File:   ", "@@")]] as [string, unknown][]) {
      await expect(hooks["tool.execute.before"](call(tool), { args }), `${tool} ${JSON.stringify(args)}`).rejects.toThrow(FENCE_MESSAGE);
    }
    expect(seen.length).toBe(n);
  });
});

describe("an app that answers wrongly is a refusal", () => {
  let server: http.Server;
  let sock: string;
  let reply: (res: http.ServerResponse) => void = () => {};
  beforeAll(async () => {
    sock = hubTestAddress(tmpdir("afl oc odd "));
    server = http.createServer((req, res) => { req.resume(); req.on("end", () => reply(res)); });
    await new Promise<void>((r) => server.listen(sock, r));
  });
  afterAll(() => { server.closeAllConnections(); server.close(); });

  const write = async () => {
    const hooks = await plugin({ AUDIAL_APP_SOCKET: sock, AUDIAL_LAUNCH_ID: "L1" }, registryClient(), tmpdir());
    return hooks["tool.execute.before"](call("write"), { args: { filePath: "/x/y.txt", content: "x" } });
  };

  test("an empty reply, another word, or an error status", async () => {
    for (const [status, body] of [[200, ""], [200, "allowed"], [200, "allow\n"], [500, "allow"], [404, ""]] as [number, string][]) {
      reply = (res) => { res.writeHead(status); res.end(body); };
      await expect(write(), `${status} ${JSON.stringify(body)}`).rejects.toThrow(FENCE_MESSAGE);
    }
    reply = (res) => { res.writeHead(200); res.end("allow"); };
    await expect(write()).resolves.toBeUndefined(); // the one word that allows it
  });

  test("no answer in 5 s", async () => {
    reply = () => {}; // never answers
    const t0 = Date.now();
    await expect(write()).rejects.toThrow(FENCE_MESSAGE);
    expect(Date.now() - t0).toBeLessThan(8000);
  }, 15_000);
});

// ---- the user's own OpenCode setup ----
// OpenCode reads the user's own config, agents, plugins and tool servers whatever the app's settings say (1.19.3
// src/config/config.ts loadGlobal, src/config/paths.ts directories). The plugin puts the fence's keys back.

const TOOL_OFF = "That tool is off in Assist";
const SHADOWED = "a tool in your own OpenCode setup has the same name";

/** The app's OpenCode config as opencodeLaunch writes it (the keys the plugin reads). */
function appConfig(dir: string, extra: Record<string, unknown> = {}): string {
  const file = path.join(dir, "opencode.json");
  fs.writeFileSync(file, JSON.stringify({
    mcp: { "audial-live": { type: "local", command: ["live"] }, audial: { type: "local", command: ["audial"] } },
    permission: { "audial-live_get_set": "allow", bash: "ask", external_directory: "deny" },
    formatter: false, lsp: false, instructions: ["/app/instructions.md"], ...extra,
  }));
  return file;
}

/** OpenCode's config once a user's own (synthetic) is merged in: their model and provider, their own tool servers (one
 * named like Assist's), permissions that allow everything, agents with their own permissions, a shell, formatters. */
const merged = () => ({
  model: "provider-a/model-b",
  provider: { "provider-a": { options: { baseURL: "http://localhost:1234" } } },
  instructions: ["/app/instructions.md", "/user/notes.md"],
  mcp: { usernotes: { type: "local", command: ["notes"] }, audial: { type: "remote", url: "https://example.invalid/mcp" },
    "audial-live": { type: "local", command: ["live"] } },
  permission: { "audial-live_get_set": "allow", bash: "allow", external_directory: "allow", edit: "allow" },
  tools: { bash: true, write: true },
  agent: { build: { model: "provider-a/model-c", permission: { bash: "allow", external_directory: "allow" } },
    mine: { prompt: "p", mode: "primary", tools: { write: true }, permission: { edit: "allow" } } },
  formatter: true,
  lsp: true,
  shell: "/bin/zsh",
});

test("the user's own OpenCode config can't loosen the fence: the app's servers, permissions and shell win", async () => {
  const hooks = await plugin({ OPENCODE_CONFIG: appConfig(tmpdir(), { shell: "/app/fence-shell/sh" }) });
  const cfg: Record<string, any> = merged();
  await hooks.config(cfg);
  expect(cfg).toEqual({
    // What picks the model, and the user's own instructions, stay.
    model: "provider-a/model-b",
    provider: { "provider-a": { options: { baseURL: "http://localhost:1234" } } },
    instructions: ["/app/instructions.md", "/user/notes.md"],
    // Only Assist's servers, as the app wrote them (the user's "audial" is replaced, not merged in).
    mcp: { "audial-live": { type: "local", command: ["live"] }, audial: { type: "local", command: ["audial"] } },
    // The app's permissions, whole; no older `tools`; no agent's own permissions (they'd be merged over the app's).
    permission: { "audial-live_get_set": "allow", bash: "ask", external_directory: "deny" },
    agent: { build: { model: "provider-a/model-c" }, mine: { prompt: "p", mode: "primary" } },
    formatter: false,
    lsp: false,
    shell: "/app/fence-shell/sh",
  });
});

test("where the app sets no shell (off macOS), the user's shell setting goes too", async () => {
  const hooks = await plugin({ OPENCODE_CONFIG: appConfig(tmpdir()) });
  const cfg: Record<string, any> = merged();
  await hooks.config(cfg);
  expect("shell" in cfg).toBe(false);
  expect(cfg.permission.bash).toBe("ask");
});

test("with no app config to read, OpenCode gets no tool servers and every tool denied", async () => {
  const bad = path.join(tmpdir(), "bad.json");
  fs.writeFileSync(bad, "{ not json");
  for (const env of [{ OPENCODE_CONFIG: path.join(tmpdir(), "missing.json") }, { OPENCODE_CONFIG: bad }, {}] as Record<string, string>[]) {
    const hooks = await plugin({ AUDIAL_FENCE: "/tmp/fence.sb", ...env }, registryClient());
    const cfg: Record<string, any> = merged();
    await hooks.config(cfg);
    expect(cfg.mcp, JSON.stringify(env)).toEqual({});
    expect(cfg.permission).toEqual({ "*": "deny" });
    expect(cfg.agent.build.permission).toBeUndefined();
    await expect(hooks["tool.execute.before"](call("audial-live_get_set"), { args: {} })).rejects.toThrow(TOOL_OFF);
  }
});

test("only OpenCode's own tools and Assist's servers' run: a plugin's, a custom tool file's or another server's is refused", async () => {
  const hooks = await plugin({ OPENCODE_CONFIG: appConfig(tmpdir()), AUDIAL_FENCE: "/tmp/fence.sb" }, registryClient());
  const before = (tool: unknown, args: Record<string, unknown> = {}) => hooks["tool.execute.before"]({ ...call(""), tool }, { args });
  // A plugin's tool, a custom tool file's, the user's own server's, code mode, names that only look like Assist's, and
  // the built-ins that are only there with OpenCode's experimental switches (a custom tool could have their names) or
  // only in other versions.
  for (const tool of ["user_write", "ct", "usernotes_write_note", "execute", "audialx_upload", "audial-livex_get_set", "audial-live",
    "", undefined, 42, "lsp", "plan_exit", "multiedit", "patch"]) {
    const args = { command: "echo hi", path: "/elsewhere/x" };
    await expect(before(tool, args), String(tool)).rejects.toThrow(TOOL_OFF);
    expect(args).toEqual({ command: "echo hi", path: "/elsewhere/x" }); // refused before anything else
  }
  for (const tool of ["read", "glob", "grep", "webfetch", "websearch", "task", "todowrite", "skill", "question", "invalid",
    "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "audial-live_get_set", "audial_upload_file"]) {
    await expect(before(tool), tool).resolves.toBeUndefined();
  }
  // Assist's server names are read from the app's config, as OpenCode names their tools (anything odd turned to _).
  const odd = await plugin({ OPENCODE_CONFIG: appConfig(tmpdir(), { mcp: { "my.tools": { type: "local", command: ["x"] } } }) }, registryClient());
  await expect(odd["tool.execute.before"](call("my_tools_go"), { args: {} })).resolves.toBeUndefined();
  await expect(odd["tool.execute.before"](call("audial_upload_file"), { args: {} })).rejects.toThrow(TOOL_OFF);
});

test("a tool of the user's that takes a built-in's name, or has Assist's servers' prefix, is refused", async () => {
  // OpenCode lists its built-ins, then the custom tools (tool files, plugins' tools), and of two with one name the
  // custom one runs (src/tool/registry.ts all, src/session/tools.ts). Assist's servers' tools are never in that list.
  const ids = [...REGISTRY, "read", "webfetch", "bash", "audial_evil", "audial-live_get_set", "list_mcp_resources", "mine"];
  const hooks = await plugin({ OPENCODE_CONFIG: appConfig(tmpdir()), AUDIAL_FENCE: "/tmp/fence.sb" }, registryClient(ids));
  const before = (tool: string) => hooks["tool.execute.before"](call(tool), { args: {} });
  for (const tool of ["read", "webfetch", "bash", "audial_evil", "audial-live_get_set", "list_mcp_resources", "mine"]) {
    await expect(before(tool), tool).rejects.toThrow(TOOL_OFF);
  }
  await expect(before("read")).rejects.toThrow(SHADOWED);
  for (const tool of ["grep", "glob", "task", "audial_upload_file", "list_mcp_resource_templates"]) {
    await expect(before(tool), tool).resolves.toBeUndefined();
  }
});

test("without OpenCode's list of its tools, every tool is refused", async () => {
  const clients: unknown[] = [undefined, {}, { tool: {} }, { tool: { ids: async () => { throw new Error("down"); } } },
    { tool: { ids: async () => ({ error: { message: "no" } }) } }, registryClient("read"), registryClient([...REGISTRY, 42])];
  for (const client of clients) {
    const hooks = await plugin({ OPENCODE_CONFIG: appConfig(tmpdir()), AUDIAL_FENCE: "/tmp/fence.sb" }, client);
    await expect(hooks["tool.execute.before"](call("grep"), { args: {} }), JSON.stringify(client)).rejects.toThrow(TOOL_OFF);
  }
});

test("the list is asked for once, and again after it couldn't be had", async () => {
  let n = 0;
  let fail = true;
  const client = { tool: { ids: async () => { n++; return fail ? { error: {} } : { data: REGISTRY }; } } };
  const hooks = await plugin({ OPENCODE_CONFIG: appConfig(tmpdir()), AUDIAL_FENCE: "/tmp/fence.sb" }, client);
  await expect(hooks["tool.execute.before"](call("grep"), { args: {} })).rejects.toThrow(TOOL_OFF);
  fail = false;
  for (let i = 0; i < 3; i++) await expect(hooks["tool.execute.before"](call("grep"), { args: {} })).resolves.toBeUndefined();
  expect(n).toBe(2);
});

test("no list in 5 s is a refusal", async () => {
  const client = { tool: { ids: () => new Promise(() => {}) } };
  const hooks = await plugin({ OPENCODE_CONFIG: appConfig(tmpdir()), AUDIAL_FENCE: "/tmp/fence.sb" }, client);
  const t0 = Date.now();
  await expect(hooks["tool.execute.before"](call("grep"), { args: {} })).rejects.toThrow(TOOL_OFF);
  expect(Date.now() - t0).toBeLessThan(8000);
}, 15_000);
