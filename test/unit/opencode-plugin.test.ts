import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { resourcesDir } from "../../src/main/paths";
import { script, tmpdir, WIN } from "./helpers";

/** A hook that appends its arguments to `log`: a sh script, or on Windows (where the real one is a JSON list: uv and
 * the Python hook) node with a script. */
function logHook(dir: string, log: string): string[] {
  if (!WIN) return [script(dir, "hook", `echo "$@" >> "${log}"`)];
  const js = path.join(dir, "hook.mjs");
  fs.writeFileSync(js, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");`);
  return [process.execPath, js];
}
const asEnv = (argv: string[]) => (argv.length === 1 ? argv[0] : JSON.stringify(argv));

async function plugin(env: Record<string, string>, client: unknown) {
  Object.assign(process.env, env);
  const mod = await import(pathToFileURL(path.join(resourcesDir(), "opencode-plugin.js")).href + `?t=${Math.random()}`);
  return mod.AudialAssist({ client });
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
