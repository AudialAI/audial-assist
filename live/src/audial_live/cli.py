"""audial-live: run the MCP server (default), install the Live script, check the setup, measure speed."""
from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
from pathlib import Path

from audial_live import __version__, install, undo_store
from audial_live.client import DEFAULT_SESSION, LiveClient, LiveError


def _doctor(session: Path) -> int:
    ok = True
    ul = install.find_user_library()
    prefs = install.newest_prefs_dir()
    print(f"Live preferences: {prefs or 'not found'}")
    print(f"User Library:     {ul} {'(exists)' if ul.is_dir() else '(MISSING)'}")
    v = install.installed_version(ul)
    if v is None:
        ok = False
        print("Audial script:    not installed — run: uvx audial-live install")
    elif v != __version__:
        print(f"Audial script:    {v} installed, this package is {__version__} — run: uvx audial-live install")
    else:
        print(f"Audial script:    {v}")
    try:
        c = LiveClient(session, timeout_s=10)
        hello = c.connect()
        t0 = time.perf_counter()
        c.call("ping")
        print(f"Live:             {hello.get('live_version')} connected, round trip {1000 * (time.perf_counter() - t0):.1f} ms")
        print(f"Features:         {json.dumps(hello.get('features'))}")
        c.close()
    except LiveError as e:
        ok = False
        print(f"Live:             {e.message}")
    return 0 if ok else 1


def _doctor_json(session: Path) -> int:
    ul = install.find_user_library()
    prefs = install.newest_prefs_dir()
    out = {"prefs": str(prefs) if prefs else None, "user_library": str(ul), "script": install.installed_version(ul),
           "package": __version__, "live": None, "error": None}
    try:
        c = LiveClient(session, timeout_s=10)
        hello = c.connect()
        t0 = time.perf_counter()
        c.call("ping")
        out["live"] = {"version": hello.get("live_version"), "round_trip_ms": round(1000 * (time.perf_counter() - t0), 1)}
        c.close()
    except LiveError as e:
        out["error"] = e.message
    print(json.dumps(out))
    return 0 if out["live"] and out["script"] else 1


def _bench(session: Path, n: int) -> int:
    c = LiveClient(session, timeout_s=60)
    c.connect()

    def timed(fn):
        t0 = time.perf_counter()
        fn()
        return (time.perf_counter() - t0) * 1000

    ping = [timed(lambda: c.call("ping")) for _ in range(n)]
    get = [timed(lambda: c.call("lom.get", target="song", props=["tempo"])) for _ in range(n)]
    snap = [timed(lambda: c.call("set.snapshot")) for _ in range(max(3, n // 10))]
    steps = [{"op": "lom.get", "args": {"target": "song", "props": ["tempo"]}} for _ in range(200)]
    batch = [timed(lambda: c.batch(steps)) for _ in range(3)]
    pipe = timed(lambda: c.call_many([("ping", {})] * 200))
    st = c.call("dev.stats")

    def row(name, xs):
        xs = sorted(xs)
        print(f"{name:34s} median {statistics.median(xs):8.1f} ms   p90 {xs[int(0.9 * (len(xs) - 1))]:8.1f} ms")

    row("ping (round trip)", ping)
    row("read one property", get)
    row("whole-set snapshot", snap)
    row("batch of 200 reads (one trip)", batch)
    print(f"{'200 pipelined pings':34s} total  {pipe:8.1f} ms")
    for src, s in (st.get("tick_intervals_s") or {}).items():
        if s:
            print(f"tick source {src:22s} median {1000 * s['median']:8.2f} ms   p90 {1000 * s['p90']:8.2f} ms")
    c.close()
    return 0


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="audial-live", description="Audial for Ableton Live")
    ap.add_argument("--version", action="version", version=__version__)
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("serve", help="run the MCP server on stdio (the default)")
    p = sub.add_parser("install", help="copy the Audial control-surface script into Live's User Library")
    p.add_argument("--user-library", type=Path)
    p.add_argument("--force", action="store_true")
    d = sub.add_parser("doctor", help="check the installation and the connection to Live")
    d.add_argument("--json", action="store_true", help="print one JSON object (for the desktop app)")
    b = sub.add_parser("bench", help="measure round trips to Live")
    b.add_argument("-n", type=int, default=50)
    args = ap.parse_args(argv)
    session = Path(DEFAULT_SESSION)
    if args.cmd == "install":
        dest = install.install(args.user_library, force=args.force)
        print(f"Installed {__version__} to {dest}")
        try:
            c = LiveClient(session, timeout_s=5)
            c.connect()
            c.call("dev.reload")
            c.close()
            print("Live was running with Audial on: reloaded the script in place.")
        except LiveError:
            print('Next: restart Live, then Settings → Link, Tempo & MIDI → Control Surface → choose "Audial".')
        return
    if args.cmd == "doctor":
        sys.exit(_doctor_json(session) if args.json else _doctor(session))
    if args.cmd == "bench":
        sys.exit(_bench(session, args.n))
    if not os.environ.get("AUDIAL_UNDO_DIR"):
        # Run without the app: the history is ~/.audial/undo/standalone, and nothing else prunes it.
        try:
            undo_store.prune(int(time.time() * 1000))
        except OSError:
            pass  # an old copy left over never stops the server
    from audial_live.server import run

    run()


if __name__ == "__main__":
    main()
