// The Windows rules, checked on any machine (the platform is a parameter). The Windows CI runner also runs every
// other test on Windows itself.
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { installCommand, setupShell } from "../../src/main/agents/install";
import { cmdLine, spawnable } from "../../src/main/agents/spawnable";
import { pathKey, which } from "../../src/main/agents/which";
import { regPathValue, withCommonBins } from "../../src/main/shellenv";
import { tmpdir } from "./helpers";

test("which: Windows looks for the PATHEXT extensions, never a bare name (npm's sh script for Git Bash)", () => {
  const dir = tmpdir("afl-which ");
  fs.writeFileSync(path.join(dir, "codex"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(dir, "codex.cmd"), "@echo off\n");
  fs.writeFileSync(path.join(dir, "claude.exe"), "");
  const env = { Path: `C:\\nowhere;${dir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  expect(which("codex", env, "win32")).toBe(path.join(dir, "codex.cmd"));
  expect(which("claude", env, "win32")).toBe(path.join(dir, "claude.exe"));
  expect(which("opencode", env, "win32")).toBeNull();
  expect(pathKey({ Path: "x" }, "win32")).toBe("Path");
  expect(pathKey({ PATH: "x" }, "darwin")).toBe("PATH");
});

test("withCommonBins: Windows adds where the vendors' installers and npm put commands, once, with ;", () => {
  const env = { USERPROFILE: "C:\\Users\\Ana", APPDATA: "C:\\Users\\Ana\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\Ana\\AppData\\Local",
    ProgramFiles: "C:\\Program Files", Path: "C:\\Windows\\System32;C:\\Users\\Ana\\AppData\\Roaming\\npm" };
  const out = withCommonBins(env, "win32");
  expect(out.Path).toBeUndefined(); // one PATH key, whatever its case was
  const parts = out.PATH.split(";");
  expect(parts[0]).toBe("C:\\Windows\\System32");
  for (const d of ["C:\\Users\\Ana\\.local\\bin", "C:\\Users\\Ana\\AppData\\Roaming\\npm", "C:\\Program Files\\nodejs",
    "C:\\Users\\Ana\\scoop\\shims", "C:\\Users\\Ana\\.bun\\bin", "C:\\Users\\Ana\\AppData\\Local\\Microsoft\\WinGet\\Links"]) {
    expect(parts.filter((p) => p.toLowerCase() === d.toLowerCase())).toHaveLength(1);
  }
  expect(parts.some((p) => p.startsWith("/"))).toBe(false);
});

test("the user's PATH from the registry (an install made while the app ran), with %VARS% expanded", () => {
  const out = [
    "", "HKEY_CURRENT_USER\\Environment",
    "    Path    REG_EXPAND_SZ    %USERPROFILE%\\.local\\bin;C:\\Tools", "",
  ].join("\r\n");
  expect(regPathValue(out, { USERPROFILE: "C:\\Users\\Ana" })).toEqual(["C:\\Users\\Ana\\.local\\bin", "C:\\Tools"]);
  expect(regPathValue("ERROR: The system was unable to find the specified registry key or value.", {})).toEqual([]);
});

test("spawnable: an npm .cmd shim runs its script with node, so no argument passes through cmd.exe", () => {
  const dir = tmpdir("afl-shim ");
  const shim = path.join(dir, "codex.cmd");
  fs.writeFileSync(shim, [
    "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*', "",
  ].join("\r\n"));
  fs.writeFileSync(path.join(dir, "node.exe"), "");
  const s = spawnable(shim, ["app-server", "-c", 'x="a & b"'], {}, "win32");
  expect(s).toEqual({ file: path.join(dir, "node.exe"), args: [path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js"), "app-server", "-c", 'x="a & b"'] });
  fs.rmSync(path.join(dir, "node.exe"));
  const bin = tmpdir("afl-node ");
  fs.writeFileSync(path.join(bin, "node.exe"), "");
  expect(spawnable(shim, [], { PATH: bin, PATHEXT: ".EXE" }, "win32").file).toBe(path.join(bin, "node.exe"));
});

test("spawnable: a shim straight to a program runs the program", () => {
  const dir = tmpdir("afl-shim ");
  const shim = path.join(dir, "opencode.cmd");
  fs.writeFileSync(shim, '@ECHO off\r\nGOTO start\r\n:start\r\nSETLOCAL\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n');
  expect(spawnable(shim, ["serve"], {}, "win32")).toEqual({ file: path.join(dir, "node_modules", "opencode-ai", "bin", "opencode.exe"), args: ["serve"] });
});

test("spawnable: any other .cmd runs through cmd.exe with every argument escaped; programs and macOS run as they are", () => {
  const dir = tmpdir("afl-cmd ");
  const other = path.join(dir, "my tool.cmd");
  fs.writeFileSync(other, "@echo off\r\necho hi %*\r\n");
  const s = spawnable(other, ["Drums & Bass", "100%", 'say "hi"'], { ComSpec: "C:\\Windows\\system32\\cmd.exe" }, "win32");
  expect(s.file).toBe("C:\\Windows\\system32\\cmd.exe");
  expect(s.verbatim).toBe(true);
  expect(s.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
  expect(s.args[3]).toBe(cmdLine(other, ["Drums & Bass", "100%", 'say "hi"']));
  // Every cmd.exe metacharacter is escaped (twice: the batch file's %* is read again).
  expect(s.args[3]).not.toMatch(/(?<!\^)[&%|<>]/);
  expect(spawnable("C:\\x\\claude.exe", ["-p"], {}, "win32")).toEqual({ file: "C:\\x\\claude.exe", args: ["-p"] });
  expect(spawnable("/usr/local/bin/codex", ["app-server"], {}, "darwin")).toEqual({ file: "/usr/local/bin/codex", args: ["app-server"] });
});

test("install commands on Windows: the vendors' PowerShell installer, or npm", () => {
  const dir = tmpdir("afl-npm ");
  fs.writeFileSync(path.join(dir, "npm.cmd"), "");
  const withNpm = { PATH: dir, PATHEXT: ".CMD" };
  expect(installCommand("claude", {}, "win32")).toBe("irm https://claude.ai/install.ps1 | iex");
  expect(installCommand("codex", withNpm, "win32")).toBe("npm install -g @openai/codex");
  expect(installCommand("opencode", withNpm, "win32")).toBe("npm install -g @opencode/cli@2.7.0");
  expect(installCommand("codex", {}, "win32")).toBeNull();
  expect(installCommand("opencode", {}, "win32")).toBeNull();
  // macOS is unchanged.
  expect(installCommand("claude", {}, "darwin")).toBe("curl -fsSL https://claude.ai/install.sh | bash");
});

test("setup commands run in PowerShell on Windows and in the login shell on macOS", () => {
  expect(setupShell("npm install -g opencode-ai", { SystemRoot: "C:\\Windows" }, "win32")).toEqual({
    file: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "npm install -g opencode-ai"] });
  expect(setupShell("brew install --cask codex", { SHELL: "/bin/bash" }, "darwin")).toEqual({ file: "/bin/bash", args: ["-lc", "brew install --cask codex"] });
  expect(setupShell("x", {}, "darwin")).toEqual({ file: "/bin/zsh", args: ["-lc", "x"] });
});

test("the Windows hook: the Python hook through the bundled uv, offline; Claude Code's command quotes each word", async () => {
  const { hookCommand, PYTHON, uvPath } = await import("../../src/main/mcp/servers");
  const { resourcesDir } = await import("../../src/main/paths");
  const { commandLine } = await import("../../src/main/agents/quote");
  const argv = hookCommand("win32");
  expect(argv).toEqual([uvPath(), "run", "--no-project", "--offline", "--quiet", "--python", PYTHON, path.join(resourcesDir(), "hooks", "audial_hook.py")]);
  expect(fs.existsSync(argv.at(-1)!)).toBe(true);
  expect(commandLine(["C:\\Program Files\\Audial Assist\\resources\\bin\\uv.exe", "run", "C:\\x y\\audial_hook.py"], "win32"))
    .toBe('"C:/Program Files/Audial Assist/resources/bin/uv.exe" "run" "C:/x y/audial_hook.py"');
  expect(commandLine(["/Applications/A B.app/hook"], "darwin")).toBe("'/Applications/A B.app/hook'");
  expect(hookCommand("darwin")).toEqual([path.join(resourcesDir(), "hooks", "audial-hook")]);
});

test("Claude Code's permission rules name a Windows path in its POSIX form (/c/Users/…)", async () => {
  const { rulePath } = await import("../../src/main/agents/claude");
  expect(rulePath("C:\\Users\\Ana\\Music\\Audial Assist\\Sessions\\abc\\PROJECT.md", "win32")).toBe("/c/Users/Ana/Music/Audial Assist/Sessions/abc/PROJECT.md");
  expect(rulePath("D:/Sets/x/PROJECT.md", "win32")).toBe("/d/Sets/x/PROJECT.md");
  expect(rulePath("/Users/ana/Music/x/PROJECT.md", "darwin")).toBe("/Users/ana/Music/x/PROJECT.md");
});
