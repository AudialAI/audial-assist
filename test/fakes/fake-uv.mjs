// A stand-in for uv: logs its arguments, answers `audial-live install` and `doctor --json`, and refuses offline runs
// when FAKE_UV_OFFLINE=fail (nothing in uv's cache yet). Usage: fake-uv.mjs <log file> <home> <uv's arguments…>
import fs from "node:fs";
import path from "node:path";

const [log, home, ...args] = process.argv.slice(2);
const all = args.join(" ");
fs.appendFileSync(log, all + "\n");
if (all.includes("--offline") && process.env.FAKE_UV_OFFLINE === "fail") { process.stderr.write("network disabled\n"); process.exit(2); }
if (all.includes("audial-live install")) {
  process.stdout.write(`Installed 0.1.0 to ${path.join(home, "Music", "Ableton", "User Library", "Remote Scripts", "Audial")}\n`);
} else if (all.includes("doctor --json")) {
  process.stdout.write(JSON.stringify({ prefs: null, user_library: "/u", script: process.env.FAKE_DOCTOR_SCRIPT || "0.1.0",
    package: process.env.FAKE_DOCTOR_PACKAGE || "0.1.0", live: { version: "12.4.16", round_trip_ms: 1.0 }, error: null }) + "\n");
}
