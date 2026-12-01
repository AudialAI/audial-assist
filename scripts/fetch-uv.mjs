// Download uv into resources/bin, checking each archive's sha256: both Mac architectures (resources/bin/<arch>/uv) on
// macOS, Windows x64 (resources/bin/win-x64/uv.exe) on Windows. `--all` fetches all three (a Mac preparing a release
// that CI builds for Windows doesn't need it; it is there for checking).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UV_VERSION = "0.11.16";
const ALL = {
  arm64: { triple: "aarch64-apple-darwin", ext: "tar.gz", exe: "uv" },
  x64: { triple: "x86_64-apple-darwin", ext: "tar.gz", exe: "uv" },
  "win-x64": { triple: "x86_64-pc-windows-msvc", ext: "zip", exe: "uv.exe" },
};
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wanted = process.argv.includes("--all") ? Object.keys(ALL) : process.platform === "win32" ? ["win-x64"] : ["arm64", "x64"];

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

for (const target of wanted) {
  const { triple, ext, exe } = ALL[target];
  const dest = path.join(root, "resources", "bin", target, exe);
  const stamp = dest + ".version";
  if (fs.existsSync(dest) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === UV_VERSION) continue;
  const base = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${triple}.${ext}`;
  const [archive, sum] = await Promise.all([get(base), get(base + ".sha256")]);
  const want = sum.toString().trim().split(/\s+/)[0];
  const have = crypto.createHash("sha256").update(archive).digest("hex");
  if (want !== have) throw new Error(`sha256 mismatch for ${triple}: ${have} != ${want}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uv-"));
  const file = path.join(tmp, `uv.${ext}`);
  fs.writeFileSync(file, archive);
  execFileSync("tar", ["-xf", file, "-C", tmp]); // bsdtar (macOS, Windows 10+) reads .zip too
  const found = [path.join(tmp, `uv-${triple}`, exe), path.join(tmp, exe)].find((p) => fs.existsSync(p));
  if (!found) throw new Error(`no ${exe} in uv-${triple}.${ext}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(found, dest);
  fs.chmodSync(dest, 0o755);
  fs.writeFileSync(stamp, UV_VERSION + "\n");
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("uv", UV_VERSION, target);
}
