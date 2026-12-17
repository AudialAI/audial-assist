// Ask both MCP servers for their tools (initialize + tools/list over stdio) and write resources/tools.json:
// tool name -> read | write | destructive, from each tool's annotations.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wheel = fs.readdirSync(path.join(root, "resources", "python")).find((f) => f.endsWith(".whl"));
const uv = process.env.AUDIAL_UV || "uv";
const AUDIAL_MCP = "audial-mcp==0.13.0";

function listTools(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(uv, args, { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, AUDIAL_API_KEY: "" } });
    let buf = "";
    const timer = setTimeout(() => { p.kill(); reject(new Error("timed out: " + args.join(" "))); }, 120_000);
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
        } else if (msg.id === 2) {
          clearTimeout(timer); p.kill(); resolve(msg.result.tools);
        }
      }
    });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "audial-assist-manifest", version: "0" } } }) + "\n");
  });
}

// Read-only tools that reach outside this machine (openWorldHint: Audial's analysis uploads the file) count as
// writes, so "Ask before every change" asks before any audio leaves the computer.
const kind = (t) => (t.annotations?.destructiveHint ? "destructive"
  : t.annotations?.readOnlyHint && !t.annotations?.openWorldHint ? "read" : "write");
const toMap = (tools) => Object.fromEntries(tools.map((t) => [t.name, kind(t)]).sort());
const live = await listTools(["tool", "run", "--python", "3.12", "--from", path.join(root, "resources", "python", wheel), "audial-live", "serve"]);
const audial = await listTools(["tool", "run", "--python", "3.12", AUDIAL_MCP]);
const out = { live: toMap(live), audial: toMap(audial) };
fs.writeFileSync(path.join(root, "resources", "tools.json"), JSON.stringify(out, null, 2) + "\n");
console.log(`tools.json: ${live.length} audial-live, ${audial.length} audial`);
