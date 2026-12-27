// One command for a release of Audial Assist:
//
//   npm run release                 build, notarize, staple and check the Mac apps here; take the Windows installer
//                                   that CI built for this commit; write checksums; put everything in
//                                   release/<version>/. Nothing is uploaded.
//   npm run release -- --draft      the same, then upload it as a DRAFT release v<version> of
//                                   AudialAI/audial-assist-releases (the updater can't see drafts)
//   npm run release -- --publish    publish that draft: from then on every installed app updates to it
//
// Options for trying the pipeline: --no-notarize (signed only; refuses --draft and --publish), --skip-mac (reuse the
// Mac files already in release/<version>/), --skip-windows.
//
// Needs: a clean, pushed commit (CI builds the Windows installer from it); a "Developer ID Application" identity in
// the keychain (the only one there, or the one named by AUDIAL_SIGN_IDENTITY); notarytool's keychain profile
// `audial-notary`; `gh` signed in with access to AudialAI.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASES_REPO = "AudialAI/audial-assist-releases";
const NOTARY_PROFILE = "audial-notary";
const ARCHES = ["arm64", "x64"];

const args = new Set(process.argv.slice(2));
const flag = (f) => args.has(f);
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const tag = `v${version}`;
const out = path.join(root, "release", version);
const notes = path.join(root, "release-notes", `${version}.md`);

const step = (s) => console.log(`\n== ${s}`);
const sh = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
const run = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { cwd: root, stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(" ")} exited ${r.status}`);
};
const fail = (m) => { console.error(`\nrelease: ${m}`); process.exit(1); };
const sha256 = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const sha512 = (f) => crypto.createHash("sha512").update(fs.readFileSync(f)).digest("base64");
/** `shasum -a 256` format, as the other Audial downloads ship it. */
const writeSha = (f) => fs.writeFileSync(f + ".sha256", `${sha256(f)}  ${path.basename(f)}\n`);

if ((flag("--draft") || flag("--publish")) && flag("--no-notarize")) fail("--no-notarize builds can't be uploaded");

if (flag("--publish")) {
  step(`publish the draft ${tag} of ${RELEASES_REPO}`);
  const info = JSON.parse(sh("gh", ["release", "view", tag, "-R", RELEASES_REPO, "--json", "isDraft,assets"]));
  if (!info.isDraft) fail(`${tag} is already published`);
  const names = info.assets.map((a) => a.name);
  for (const need of ["latest-mac.yml", "latest.yml"]) if (!names.includes(need)) fail(`the draft has no ${need}`);
  run("gh", ["release", "edit", tag, "-R", RELEASES_REPO, "--draft=false", "--latest"]);
  console.log(`published: https://github.com/${RELEASES_REPO}/releases/tag/${tag}`);
  process.exit(0);
}

// ---- preconditions
step(`Audial Assist ${version}`);
if (process.platform !== "darwin") fail("run this on the Mac (it signs and notarizes the Mac apps)");
// A design preview build (STAGED_BUILD=1) never checks for updates: shipped to users, it would strand them on that version.
if (process.env.STAGED_BUILD) fail("STAGED_BUILD is set: a release must check for updates");
const dirty = sh("git", ["status", "--porcelain", "--untracked-files=no"]);
if (dirty) fail(`the working tree has changes:\n${dirty}`);
const commit = sh("git", ["rev-parse", "HEAD"]);
const pushed = sh("git", ["branch", "-r", "--contains", commit]);
if (!pushed) fail(`${commit.slice(0, 7)} isn't pushed: CI builds the Windows installer from a pushed commit`);
if (flag("--draft") && !fs.existsSync(notes)) fail(`no release notes: write ${path.relative(root, notes)}`);
// The signing identity: the one "Developer ID Application" identity in the keychain, or AUDIAL_SIGN_IDENTITY when
// there are several. Its team id (in brackets at the end) is the notary's.
const identities = [...new Set([...sh("security", ["find-identity", "-v", "-p", "codesigning"])
  .matchAll(/"(Developer ID Application: [^"]+)"/g)].map((m) => m[1]))];
const IDENTITY = process.env.AUDIAL_SIGN_IDENTITY || (identities.length === 1 ? identities[0] : "");
if (!IDENTITY) fail(identities.length ? `several Developer ID identities in the keychain: set AUDIAL_SIGN_IDENTITY to one of\n  ${identities.join("\n  ")}`
  : "no Developer ID Application identity in the keychain");
if (!identities.includes(IDENTITY)) fail(`no "${IDENTITY}" in the keychain`);
const TEAM_ID = IDENTITY.match(/\(([A-Z0-9]{10})\)$/)?.[1] ?? "<team id>";
if (!flag("--no-notarize")) {
  try { sh("xcrun", ["notarytool", "history", "--keychain-profile", NOTARY_PROFILE]); } catch (e) {
    fail(`notarytool can't use the keychain profile ${NOTARY_PROFILE}: ${(e.stderr || e.message).trim()}\n`
      + `It lives in the login keychain and has gone missing before. Recreate it (it asks for an app-specific password):\n`
      + `  xcrun notarytool store-credentials ${NOTARY_PROFILE} --apple-id <Apple ID> --team-id ${TEAM_ID}`);
  }
}
const wheels = fs.readdirSync(path.join(root, "resources", "python")).filter((f) => f.endsWith(".whl"));
if (wheels.length !== 1) fail(`resources/python should hold exactly one audial-live wheel, not ${wheels.length}`);
fs.mkdirSync(out, { recursive: true });

// ---- macOS: signed, notarized and stapled app (electron-builder), then the DMG signed, notarized and stapled too
if (!flag("--skip-mac")) {
  step("Mac apps: build, sign, notarize (electron-builder)");
  run("node", ["scripts/fetch-uv.mjs"]);
  run("npm", ["run", "build"]);
  // The built app must be the one that checks for updates (the compile-time staged flag is false).
  if (!/updateFeed\(process\.env, \w+\.app\.isPackaged, false\)/.test(fs.readFileSync(path.join(root, "dist", "main.js"), "utf8"))) {
    fail("dist/main.js is not the updating build (updateFeed(…, false) is missing): is this a staged build?");
  }
  fs.rmSync(path.join(root, "dist-app"), { recursive: true, force: true });
  const env = { ...process.env, CSC_NAME: IDENTITY.replace(/^Developer ID Application: /, "") };
  if (!flag("--no-notarize")) env.APPLE_KEYCHAIN_PROFILE = NOTARY_PROFILE;
  else delete env.APPLE_KEYCHAIN_PROFILE;
  try {
    run("npx", ["electron-builder", "--mac", "--publish", "never"], { env });
  } finally {
    run("npm", ["run", "rebuild"]); // node-pty back to this Mac's own architecture, for development
  }

  const dist = path.join(root, "dist-app");
  const feed = yaml.load(fs.readFileSync(path.join(dist, "latest-mac.yml"), "utf8"));
  for (const arch of ARCHES) {
    const app = path.join(dist, arch === "x64" ? "mac" : `mac-${arch}`, "Audial Assist.app");
    const dmg = path.join(dist, `Audial-Assist-${version}-${arch}.dmg`);
    const zip = path.join(dist, `Audial-Assist-${version}-${arch}-mac.zip`);
    for (const f of [app, dmg, zip, zip + ".blockmap"]) if (!fs.existsSync(f)) fail(`missing ${path.relative(root, f)}`);
    if (!feed.files.some((f) => f.url === path.basename(zip))) fail(`latest-mac.yml doesn't list ${path.basename(zip)}`);

    step(`check the ${arch} app`);
    run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
    const detail = spawnSync("codesign", ["-dv", "--verbose=2", app], { encoding: "utf8" }).stderr;
    if (!detail.includes(`Authority=${IDENTITY}`)) fail(`${arch} app isn't signed by ${IDENTITY}`);
    if (!/flags=.*runtime/.test(detail)) fail(`${arch} app lacks the hardened runtime`);
    // The fence's gate (electron-builder.yml): without it Claude Code's file edits would go on unchecked.
    const gate = path.join(app, "Contents", "Resources", "hooks", "audial-gate");
    if (!fs.existsSync(gate) || !(fs.statSync(gate).mode & 0o111)) fail(`${arch} app lacks an executable hooks/audial-gate`);
    if (!flag("--no-notarize")) {
      run("xcrun", ["stapler", "validate", app]);
      const gk = spawnSync("spctl", ["-a", "-vvv", "-t", "exec", app], { encoding: "utf8" });
      if (gk.status !== 0 || !/source=Notarized Developer ID/.test(gk.stderr)) fail(`Gatekeeper refuses the ${arch} app:\n${gk.stderr}`);
      console.log(gk.stderr.trim());
    }

    step(`the ${arch} DMG: sign${flag("--no-notarize") ? "" : ", notarize, staple"}`);
    run("codesign", ["--sign", IDENTITY, "--timestamp", "--force", dmg]);
    if (!flag("--no-notarize")) {
      const sub = spawnSync("xcrun", ["notarytool", "submit", dmg, "--keychain-profile", NOTARY_PROFILE, "--wait"], { encoding: "utf8" });
      process.stdout.write(sub.stdout);
      if (sub.status !== 0 || !/status: Accepted/.test(sub.stdout)) fail(`notarization of ${path.basename(dmg)} failed:\n${sub.stderr}`);
      run("xcrun", ["stapler", "staple", dmg]);
      run("xcrun", ["stapler", "validate", dmg]);
      const gk = spawnSync("spctl", ["-a", "-vvv", "-t", "open", "--context", "context:primary-signature", dmg], { encoding: "utf8" });
      if (gk.status !== 0 || !/source=Notarized Developer ID/.test(gk.stderr)) fail(`Gatekeeper refuses ${path.basename(dmg)}:\n${gk.stderr}`);
      console.log(gk.stderr.trim());
    }

    // The update zip's own app: what Squirrel installs.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "assist-zip-"));
    run("ditto", ["-x", "-k", zip, tmp]);
    run("codesign", ["--verify", "--deep", "--strict", path.join(tmp, "Audial Assist.app")]);
    if (!flag("--no-notarize")) run("xcrun", ["stapler", "validate", path.join(tmp, "Audial Assist.app")]);
    fs.rmSync(tmp, { recursive: true, force: true });

    // Signing and stapling changed the DMG: latest-mac.yml gets its new hash and size (the updater itself uses the zip).
    for (const f of feed.files) if (f.url === path.basename(dmg)) { f.sha512 = sha512(dmg); f.size = fs.statSync(dmg).size; }
    for (const f of [dmg, zip, zip + ".blockmap"]) fs.copyFileSync(f, path.join(out, path.basename(f)));
    writeSha(path.join(out, path.basename(dmg)));
    writeSha(path.join(out, path.basename(zip)));
  }
  fs.writeFileSync(path.join(out, "latest-mac.yml"), yaml.dump(feed, { lineWidth: -1 }));
}

// ---- Windows: the installer CI built for this commit
if (!flag("--skip-windows")) {
  const APP_REPO = sh("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]); // this repo, on GitHub
  step(`Windows installer from CI (commit ${commit.slice(0, 7)})`);
  const runs = () => JSON.parse(sh("gh", ["run", "list", "-R", APP_REPO, "--workflow", "ci.yml", "--commit", commit, "--json", "databaseId,status,conclusion,event", "--limit", "20"]));
  let found = runs();
  if (!found.length) {
    const branch = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
    console.log(`no CI run for this commit yet: starting one on ${branch}`);
    run("gh", ["workflow", "run", "ci.yml", "-R", APP_REPO, "--ref", branch]);
    for (let i = 0; i < 30 && !found.length; i++) { spawnSync("sleep", ["10"]); found = runs(); }
  }
  let ci = found.find((r) => r.conclusion === "success") ?? found[0];
  if (!ci) fail("CI didn't start");
  if (ci.status !== "completed") {
    console.log(`waiting for CI run ${ci.databaseId}…`);
    spawnSync("gh", ["run", "watch", String(ci.databaseId), "-R", APP_REPO], { cwd: root, stdio: "inherit" }); // its result is checked below
    ci = runs().find((r) => r.databaseId === ci.databaseId);
  }
  if (ci.conclusion !== "success") fail(`CI run ${ci.databaseId} ended ${ci.conclusion}: https://github.com/${APP_REPO}/actions/runs/${ci.databaseId}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "assist-win-"));
  run("gh", ["run", "download", String(ci.databaseId), "-R", APP_REPO, "-n", "windows-installer", "-D", tmp]);
  const exe = path.join(tmp, `Audial-Assist-Setup-${version}.exe`);
  for (const f of [exe, exe + ".blockmap", exe + ".sha256", path.join(tmp, "latest.yml")]) if (!fs.existsSync(f)) fail(`CI's artifact has no ${path.basename(f)}`);
  const winFeed = yaml.load(fs.readFileSync(path.join(tmp, "latest.yml"), "utf8"));
  if (winFeed.version !== version) fail(`CI built ${winFeed.version}, not ${version}`);
  if (winFeed.files[0].sha512 !== sha512(exe)) fail("latest.yml's sha512 doesn't match the installer");
  if (fs.readFileSync(exe + ".sha256", "utf8").split(/\s+/)[0] !== sha256(exe)) fail("the installer's .sha256 doesn't match it");
  for (const f of [exe, exe + ".blockmap", path.join(tmp, "latest.yml")]) fs.copyFileSync(f, path.join(out, path.basename(f)));
  writeSha(path.join(out, path.basename(exe)));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- what's in the release
step(`release/${version}/`);
const files = fs.readdirSync(out).sort();
for (const f of files) console.log(`  ${f}  ${(fs.statSync(path.join(out, f)).size / 1e6).toFixed(1)} MB`);

if (flag("--draft")) {
  step(`upload a draft ${tag} to ${RELEASES_REPO}`);
  for (const need of ["latest-mac.yml", "latest.yml"]) if (!files.includes(need)) fail(`release/${version} has no ${need}`);
  const paths = files.map((f) => path.join(out, f));
  const exists = spawnSync("gh", ["release", "view", tag, "-R", RELEASES_REPO, "--json", "isDraft"], { encoding: "utf8" });
  if (exists.status === 0) {
    if (!JSON.parse(exists.stdout).isDraft) fail(`${tag} is already published; bump the version`);
    run("gh", ["release", "upload", tag, "-R", RELEASES_REPO, "--clobber", ...paths]);
    run("gh", ["release", "edit", tag, "-R", RELEASES_REPO, "--notes-file", notes, "--title", `Audial Assist ${version}`]);
  } else {
    run("gh", ["release", "create", tag, "-R", RELEASES_REPO, "--draft", "--title", `Audial Assist ${version}`, "--notes-file", notes, ...paths]);
  }
  console.log(`draft ready: check it on https://github.com/${RELEASES_REPO}/releases, then \`npm run release -- --publish\``);
} else {
  console.log("\nnothing uploaded (add --draft to upload a draft release)");
}
