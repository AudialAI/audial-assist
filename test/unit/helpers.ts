import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const WIN = process.platform === "win32";

/** An address for a test's own hub: a socket in `dir`, or on Windows a named pipe. */
export function hubTestAddress(dir: string, name = "h.sock"): string {
  return WIN ? `\\\\.\\pipe\\afl-test-${crypto.randomBytes(6).toString("hex")}` : path.join(dir, name);
}

export function tmpdir(prefix = "afl-"): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

/** Git Bash, which runs the tests' sh scripts on Windows (the GitHub runners have it). */
const BASH = process.env.AUDIAL_TEST_BASH || "C:\\Program Files\\Git\\bin\\bash.exe";

/** The system folders a test's PATH needs: /usr/bin and /bin, or on Windows System32. */
export const SYS_PATH = WIN ? path.join(process.env.SystemRoot || "C:\\Windows", "System32") : "/usr/bin:/bin";

/** A PATH made of these folders (then the system's). */
export const pathOf = (...dirs: string[]) => [...dirs, SYS_PATH].join(path.delimiter);

/** Where script(dir, name) puts its command: `name`, or on Windows `name.cmd`. */
export const cmdPath = (dir: string, name: string) => path.join(dir, WIN ? `${name}.cmd` : name);

/** Write an executable sh script; on Windows the sh goes in <name>.sh and <name>.cmd runs it with Git Bash (so the app
 * finds and runs a .cmd, as it would an installed command). Returns the command's path. */
export function script(dir: string, name: string, body: string): string {
  const p = cmdPath(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (WIN) {
    fs.writeFileSync(path.join(dir, `${name}.sh`), body + "\n");
    fs.writeFileSync(p, `@"${BASH}" "%~dp0${name}.sh" %*\r\n`);
  } else {
    fs.writeFileSync(p, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  }
  return p;
}

/** Fake claude / codex / opencode binaries that answer --version and their sign-in status commands. */
export function fakeAgents(dir: string, signedIn = true): string {
  script(dir, "claude", `case "$1" in --version) echo "2.1.330 (Claude Code)";; auth) echo '{"loggedIn": ${signedIn}}';; esac`);
  script(dir, "codex", `case "$1" in --version) echo "codex-cli 0.153.4";; login) ${signedIn ? 'echo "Logged in using ChatGPT"; exit 0' : 'echo "Not logged in"; exit 1'};; esac`);
  script(dir, "opencode", `case "$1" in --version) echo "1.19.3";; providers) echo "└  ${signedIn ? 1 : 0} credentials";; esac`);
  return dir;
}
