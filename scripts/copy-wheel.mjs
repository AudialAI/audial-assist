// Copy the audial-live wheel (built with `uv build --wheel` in live/, or from the dist folder given as the first
// argument) into resources/python/. The wheel is committed: every build, CI's included, bundles exactly this one.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.resolve(process.argv[2] || path.join(root, "live", "dist"));
if (!fs.existsSync(src)) throw new Error(`no ${src}: run \`uv build --wheel\` in live/ first`);
const wheels = fs.readdirSync(src).filter((f) => /^audial_live-.*\.whl$/.test(f)).sort();
if (!wheels.length) throw new Error(`no audial_live wheel in ${src}: run \`uv build --wheel\` there`);
const dest = path.join(root, "resources", "python");
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });
fs.copyFileSync(path.join(src, wheels.at(-1)), path.join(dest, wheels.at(-1)));
console.log("copied", wheels.at(-1));
