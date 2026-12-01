// After npm install: node-pty's prebuilt macOS spawn-helper arrives without its execute bit, and without it every
// terminal fails to start ("posix_spawnp failed"). `npm run rebuild` compiles a fresh one; this makes the prebuilt
// one usable too (CI uses it). Nothing to do on Windows.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const prebuilds = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "node-pty", "prebuilds");
for (const d of fs.existsSync(prebuilds) ? fs.readdirSync(prebuilds) : []) {
  const helper = path.join(prebuilds, d, "spawn-helper");
  if (d.startsWith("darwin-") && fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
}
