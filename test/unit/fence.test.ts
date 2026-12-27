import { execFile, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FENCE_MESSAGE, insideRoots, seatbeltProfile } from "../../src/main/undo/fence";
import { tmpdir } from "./helpers";

let root: string;
let other: string;
beforeEach(() => {
  process.env.AUDIAL_TEST_HOME = tmpdir();
  root = path.join(tmpdir(), "work");
  other = path.join(tmpdir(), "elsewhere");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
});
afterEach(() => {
  for (const d of [root, other]) fs.rmSync(path.dirname(d), { recursive: true, force: true });
});

describe("fence", () => {
  it("says what the constraints say", () => {
    expect(FENCE_MESSAGE).toBe("Assist lets you change files only in this set's work folder, so every change can be undone. To save, move, rename or remove a file anywhere else, use the files tool.");
  });
  it("inside", () => {
    fs.mkdirSync(path.join(root, "a"));
    expect(insideRoots(path.join(root, "a", "x.wav"), [root])).toBe(true);
  });
  it("outside", () => {
    expect(insideRoots(path.join(other, "x.wav"), [root])).toBe(false);
  });
  it("a symlink pointing out is outside", () => {
    fs.symlinkSync(other, path.join(root, "link"));
    expect(insideRoots(path.join(root, "link", "x.wav"), [root])).toBe(false);
    expect(insideRoots(path.join(root, "link"), [root])).toBe(false);
  });
  it("a dangling link pointing out is outside, and one pointing at a missing path inside is inside", () => {
    fs.symlinkSync(path.join(other, "new.txt"), path.join(root, "dlink"));
    expect(insideRoots(path.join(root, "dlink"), [root])).toBe(false);
    fs.symlinkSync(path.join(root, "later", "new.txt"), path.join(root, "ilink"));
    expect(insideRoots(path.join(root, "ilink"), [root])).toBe(true);
    // a chain of links, the last pointing out, and a link that loops
    fs.symlinkSync(path.join(root, "dlink"), path.join(root, "chain"));
    expect(insideRoots(path.join(root, "chain"), [root])).toBe(false);
    fs.symlinkSync(path.join(root, "loop2"), path.join(root, "loop1"));
    fs.symlinkSync(path.join(root, "loop1"), path.join(root, "loop2"));
    expect(insideRoots(path.join(root, "loop1"), [root])).toBe(false);
  });
  it("a relative dangling link is read from where it really sits, not from the path used to reach it", () => {
    const out = path.join(path.dirname(root), "out");
    fs.mkdirSync(out);
    fs.symlinkSync(".", path.join(root, "c"));
    fs.symlinkSync("../out/new.txt", path.join(root, "dl"));
    expect(insideRoots(path.join(root, "dl"), [root])).toBe(false);
    expect(insideRoots(path.join(root, "c", "dl"), [root])).toBe(false);
  });
  it("a .. after a link part in a link's target goes up from where that link leads", () => {
    // work/sub → <outside>/a/b and work/dl → sub/../new.txt: a write through dl lands at <outside>/a/new.txt.
    fs.mkdirSync(path.join(other, "a", "b"), { recursive: true });
    fs.symlinkSync(path.join(other, "a", "b"), path.join(root, "sub"));
    fs.symlinkSync(["sub", "..", "new.txt"].join(path.sep), path.join(root, "dl"));
    expect(insideRoots(path.join(root, "dl"), [root])).toBe(false);
  });
  it("a .. after a link part in the path itself goes up from where that link leads", () => {
    // work/c2 → <outside>/deep/dir: work/c2/../x.txt is <outside>/deep/x.txt to the kernel.
    fs.mkdirSync(path.join(other, "deep", "dir"), { recursive: true });
    fs.symlinkSync(path.join(other, "deep", "dir"), path.join(root, "c2"));
    expect(insideRoots([root, "c2", "..", "x.txt"].join(path.sep), [root])).toBe(false);
  });
  it("a path with .. is judged as written and as tidied (a tool may tidy it first): both must be inside", () => {
    // work/lnk → work/a/b: work/lnk/../../out.txt is work/out.txt to the kernel, but <parent>/out.txt once tidied.
    fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
    fs.symlinkSync(path.join(root, "a", "b"), path.join(root, "lnk"));
    expect(insideRoots([root, "lnk", "..", "..", "out.txt"].join(path.sep), [root])).toBe(false);
    expect(insideRoots([root, "lnk", "..", "x.txt"].join(path.sep), [root])).toBe(true); // work/a/x.txt or work/x.txt
  });
  it("a .. back out of a missing folder still follows the links it meets", () => {
    fs.symlinkSync(other, path.join(root, "evil"));
    expect(insideRoots([root, "missing", "..", "evil", "x.txt"].join(path.sep), [root])).toBe(false);
    expect(insideRoots([root, "missing", "..", "..", "x.txt"].join(path.sep), [root])).toBe(false);
    expect(insideRoots([root, "missing", "..", "kept", "x.txt"].join(path.sep), [root])).toBe(true);
  });
  it(".. escaping is outside", () => {
    expect(insideRoots(path.join(root, "..", "elsewhere", "x.wav"), [root])).toBe(false);
    expect(insideRoots(path.join(root, "a", "..", "x.wav"), [root])).toBe(true);
  });
  it.runIf(process.platform === "darwin")("other letter case is inside on darwin", () => {
    expect(insideRoots(path.join(root.toUpperCase(), "X.wav"), [root])).toBe(true);
  });
  it("a new file in a missing subfolder is inside", () => {
    expect(insideRoots(path.join(root, "no", "such", "x.wav"), [root])).toBe(true);
    expect(insideRoots(path.join(other, "no", "such", "x.wav"), [root])).toBe(false);
  });
  it("the root itself is inside", () => {
    expect(insideRoots(root, [root])).toBe(true);
  });
  it("a folder that only shares the root's name as a prefix is outside", () => {
    fs.mkdirSync(`${root}-more`);
    expect(insideRoots(path.join(`${root}-more`, "x"), [root])).toBe(false);
  });
});

const sb = (profile: string, ...cmd: string[]) => spawnSync("/usr/bin/sandbox-exec", ["-p", profile, ...cmd], { encoding: "utf8", timeout: 2000 });

describe.skipIf(process.platform !== "darwin")("seatbelt", () => {
  it.runIf(process.platform === "darwin")("writes inside are allowed", () => {
    const f = path.join(root, "in.txt");
    const r = sb(seatbeltProfile([root]), "/bin/sh", "-c", `echo hi > '${f}'`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(f, "utf8")).toBe("hi\n");
  });
  it.runIf(process.platform === "darwin")("writes outside fail and leave no file", () => {
    // Not under $TMPDIR (the profile allows that), and never under the real home.
    const f = path.join(process.cwd(), `seatbelt-outside-${process.pid}.txt`);
    try {
      const r = sb(seatbeltProfile([root]), "/bin/sh", "-c", `echo hi > '${f}'`);
      expect(r.status).not.toBe(0);
      expect(fs.existsSync(f)).toBe(false);
    } finally {
      fs.rmSync(f, { force: true });
    }
  });
  it.runIf(process.platform === "darwin")("connections to this computer's own programs are blocked: TCP, IPv6 and unix sockets", async () => {
    // A command could otherwise drive the unsandboxed OpenCode server, Live's remote script, Assist's hub or any local
    // daemon, and change things nothing records. Each listener is checked unsandboxed first, so the refusal is the
    // sandbox's.
    const reply = (c: net.Socket) => { c.on("error", () => {}); c.end("HTTP/1.0 200 OK\r\n\r\nhi\n"); };
    const servers: net.Server[] = [];
    const listen = (...args: unknown[]) => new Promise<net.Server>((resolve) => {
      const srv = net.createServer(reply);
      servers.push(srv);
      (srv.listen as (...a: unknown[]) => void)(...args, () => resolve(srv));
    });
    const port = (srv: net.Server) => (srv.address() as net.AddressInfo).port;
    const curl = (sandboxed: boolean, ...args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
      const argv = ["-s", "-m", "3", ...args];
      const [file, list] = sandboxed ? ["/usr/bin/sandbox-exec", ["-p", seatbeltProfile([root]), "/usr/bin/curl", ...argv]] : ["/usr/bin/curl", argv];
      execFile(file as string, list as string[], { encoding: "utf8" }, (err, out) => resolve({ code: err ? Number((err as any).code) : 0, out }));
    });
    try {
      const v4 = await listen(0, "127.0.0.1");
      const v6 = await listen(0, "::1");
      const sock = path.join(root, "s.sock");
      await listen(sock);
      // A listener on 127.0.0.1 only (as Live's remote script binds) is also reached by its IPv4-mapped IPv6 address,
      // which the sandbox's "localhost" doesn't cover: IPv6 is cut off as a whole.
      const targets = [[`http://127.0.0.1:${port(v4)}/`], [`http://localhost:${port(v4)}/`], [`http://[::1]:${port(v6)}/`],
        [`http://[::ffff:127.0.0.1]:${port(v4)}/`], [`http://[::ffff:7f00:1]:${port(v4)}/`], ["--unix-socket", sock, "http://x/"]];
      for (const t of targets) {
        expect(await curl(false, ...t), t.join(" ")).toEqual({ code: 0, out: "hi\n" });
        expect((await curl(true, ...t)).code, t.join(" ")).toBe(7); // couldn't connect
      }
      // The one socket left open: name lookups (the system's DNS service), so the internet still works.
      expect((await curl(true, "--unix-socket", "/private/var/run/mDNSResponder", "http://x/")).code).not.toBe(7);
    } finally {
      for (const srv of servers) srv.close();
    }
  });
  it.runIf(process.platform === "darwin")("UDP to this computer is blocked, by IPv4 and by IPv4-mapped IPv6", async () => {
    const got: string[] = [];
    const srv = dgram.createSocket("udp4");
    srv.on("message", (m) => got.push(m.toString()));
    await new Promise<void>((resolve) => srv.bind(0, "127.0.0.1", resolve));
    const { port } = srv.address();
    // node sends one datagram (each address in turn) and prints what each send did.
    const send = (sandboxed: boolean, tag: string) => new Promise<string>((resolve) => {
      const js = `const d = require("node:dgram"); const out = [];
        const one = (type, host) => new Promise((r) => { const s = d.createSocket(type); s.send("${tag}-" + type, ${port}, host, (e) => { out.push(type + ":" + (e ? e.code : "sent")); s.close(); r(); }); });
        one("udp4", "127.0.0.1").then(() => one("udp6", "::ffff:127.0.0.1")).then(() => console.log(out.join(" ")));`;
      const argv = ["-e", js];
      const [file, list] = sandboxed ? ["/usr/bin/sandbox-exec", ["-p", seatbeltProfile([root]), process.execPath, ...argv]] : [process.execPath, argv];
      execFile(file, list, { encoding: "utf8", timeout: 10_000 }, (_err, out) => resolve(String(out).trim()));
    });
    try {
      expect(await send(false, "plain")).toBe("udp4:sent udp6:sent");
      expect(await send(true, "fenced")).toBe("udp4:EPERM udp6:EPERM");
      await new Promise((r) => setTimeout(r, 200));
      expect(got.sort()).toEqual(["plain-udp4", "plain-udp6"]); // nothing from inside the sandbox
    } finally {
      srv.close();
    }
  });
  it.runIf(process.platform === "darwin")("Live's session folder can't be read (its token would let a command drive Live)", () => {
    // The remote script writes the token to session.json, by way of a session.json.<pid>.tmp beside it.
    const live = path.join(path.dirname(root), "home", ".audial", "live");
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(path.join(live, "session.json"), '{"port":1,"token":"synthetic"}');
    fs.writeFileSync(path.join(live, "session.json.123.tmp"), '{"token":"synthetic"}');
    fs.writeFileSync(path.join(path.dirname(live), "other.json"), "{}");
    const profile = seatbeltProfile([root], [live]);
    const run = (cmd: string) => sb(profile, "/bin/sh", "-c", cmd);
    for (const f of ["session.json", "session.json.123.tmp"]) {
      const r = run(`cat '${path.join(live, f)}'`);
      expect(r.status, f).not.toBe(0);
      expect(r.stderr, f).toMatch(/Operation not permitted/);
    }
    // Not by another letter case, a link made in the work folder, or a copy either.
    expect(run(`cat '${path.join(path.dirname(path.dirname(live)), ".AUDIAL", "LIVE", "session.json")}'`).status).not.toBe(0);
    expect(run(`ln -s '${path.join(live, "session.json")}' '${path.join(root, "s")}' && cat '${path.join(root, "s")}'`).status).not.toBe(0);
    expect(run(`ln '${path.join(live, "session.json")}' '${path.join(root, "h")}'`).status).not.toBe(0);
    expect(run(`cp '${path.join(live, "session.json")}' '${root}/'`).status).not.toBe(0);
    expect(fs.existsSync(path.join(root, "h")) || fs.existsSync(path.join(root, "session.json"))).toBe(false);
    // The rest of the computer stays readable.
    expect(run(`cat '${path.join(path.dirname(live), "other.json")}'`).stdout).toBe("{}");
  });
  it.runIf(process.platform === "darwin")("settings can't be changed through the preferences service, which writes for the command", () => {
    // `defaults write` asks cfprefsd, outside the sandbox, to write ~/Library/Preferences/<domain>.plist: any program's
    // settings could be changed that way, unrecorded. A domain no one else uses; removed again should it ever land.
    const domain = `ai.audial.test.fence.${process.pid}.${Date.now()}`;
    const plist = path.join(os.homedir(), "Library", "Preferences", `${domain}.plist`);
    const cleanUp = () => {
      spawnSync("/usr/bin/defaults", ["delete", domain], { encoding: "utf8" });
      fs.rmSync(plist, { force: true });
    };
    try {
      const w = sb(seatbeltProfile([root]), "/usr/bin/defaults", "write", domain, "k", "v");
      expect(w.status, w.stderr).not.toBe(0);
      expect(spawnSync("/usr/bin/defaults", ["read", domain, "k"], { encoding: "utf8" }).status).not.toBe(0);
      expect(fs.existsSync(plist)).toBe(false);
      // Reading settings still works.
      const r = sb(seatbeltProfile([root]), "/usr/bin/defaults", "read", "NSGlobalDomain");
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.length).toBeGreaterThan(0);
    } finally {
      cleanUp();
    }
  });
  it.runIf(process.platform === "darwin")("Apple Events to Finder are blocked", () => {
    // Only ever run under the profile: outside it, this could raise a permission dialog.
    const r = sb(seatbeltProfile([root]), "/usr/bin/osascript", "-e", 'tell application "Finder" to get name of startup disk');
    expect(r.error).toBeUndefined(); // it failed by itself, not by a timeout kill
    expect(r.status, `${r.stdout}${r.stderr}`).toBeGreaterThan(0);
  });
  it.runIf(process.platform === "darwin")("launching an app is blocked", () => {
    const running = () => spawnSync("/usr/bin/pgrep", ["-x", "Calculator"]).status === 0;
    const was = running();
    try {
      const r = sb(seatbeltProfile([root]), "/usr/bin/open", "-g", "-j", "-a", "Calculator");
      expect(r.error).toBeUndefined();
      expect(r.status, `${r.stdout}${r.stderr}`).toBeGreaterThan(0);
      if (!was) expect(running()).toBe(false);
    } finally {
      if (!was) spawnSync("/usr/bin/pkill", ["-x", "Calculator"]);
    }
  });
});
