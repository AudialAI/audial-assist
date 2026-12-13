// Bundle the main process, preload and renderer with esbuild into dist/.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const common = { bundle: true, sourcemap: "linked", logLevel: "warning", define: { __APP_VERSION__: JSON.stringify(pkg.version), __STAGED_BUILD__: JSON.stringify(process.env.STAGED_BUILD === "1") } };

fs.rmSync(out, { recursive: true, force: true });
await Promise.all([
  build({ ...common, entryPoints: [path.join(root, "src/main/main.ts")], outfile: path.join(out, "main.js"),
    platform: "node", format: "cjs", target: "node22", external: ["electron", "node-pty", "electron-updater"] }),
  build({ ...common, entryPoints: [path.join(root, "src/preload/preload.ts")], outfile: path.join(out, "preload.js"),
    platform: "node", format: "cjs", target: "node22", external: ["electron"] }),
  build({ ...common, entryPoints: [path.join(root, "src/renderer/main.tsx")], outfile: path.join(out, "renderer", "main.js"),
    platform: "browser", format: "iife", target: "chrome140", jsx: "automatic", loader: { ".woff2": "file" } }),
]);
fs.copyFileSync(path.join(root, "src/renderer/index.html"), path.join(out, "renderer", "index.html"));
console.log("built", path.relative(process.cwd(), out));
