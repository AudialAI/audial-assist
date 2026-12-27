"""Audial Assist on Windows: forwards an agent's hook or notify payload to the app and prints the app's reply (which
a UserPromptSubmit hook adds to the agent's context). The same contract as audial-hook (the sh script macOS uses);
Windows has no sh or curl for it, and the app listens on a named pipe there. The app runs it with its bundled uv.

Usage: audial_hook.py <agent> <event> [json]. The body is the third argument when given (Codex notify), otherwise
stdin (Claude Code hooks). Always exits 0, within a few seconds, so the agent never stalls or fails because the app is
closed. Standard library only.

audial_hook.py --gate <agent> <event>: the fence's gate before a file edit (Claude Code's PreToolUse hook; the same
contract as the sh gate, audial-gate). The app's reply is printed as it is: empty lets the edit go on, otherwise it is
the hook's deny. Unlike the hook it fails closed: with no app to ask (no address, an error, a reply other than 200, one
cut off or without its Content-Length, or no answer in time) the edit is refused, exit 2 with the reason on stderr.
"""
import os
import sys
import threading
from urllib.parse import quote

TIMEOUT_S = 3.0
GATE_TIMEOUT_S = 5.0
FENCE_MESSAGE = (
    "Assist lets you change files only in this set's work folder, so every change can be undone. To save, move,"
    " rename or remove a file anywhere else, use the files tool."
)


def _connect(address):
    if address.startswith("\\\\"):
        # A named pipe: read and written like a file.
        return open(address, "r+b", buffering=0)
    import socket

    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(TIMEOUT_S)
    s.connect(address)
    return s.makefile("rwb", buffering=0)


def _post(address, path, body, out, whole=False):
    """POST body to the app; its 200 reply's body goes in out. whole (the gate): only a reply that says how long it
    is and came all through counts, as curl -f does for the sh gate: a deny cut off must never read as an allow."""
    head = (
        f"POST {path} HTTP/1.1\r\nHost: hub\r\nContent-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode("ascii")
    f = _connect(address)
    try:
        f.write(head + body)
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = f.read(65536)
            if not chunk:
                return
            data += chunk
        header, rest = data.split(b"\r\n\r\n", 1)
        lines = header.decode("latin-1").split("\r\n")
        if len(lines[0].split()) < 2 or lines[0].split()[1] != "200":
            return
        length = None
        for line in lines[1:]:
            name, _, value = line.partition(":")
            if name.strip().lower() == "content-length":
                length = int(value.strip())
        while length is None or len(rest) < length:
            try:
                chunk = f.read(65536)
            except OSError:  # the app closed the pipe after its answer
                break
            if not chunk:
                break
            rest += chunk
        if whole and (length is None or len(rest) < length):
            return
        out.append(rest if length is None else rest[:length])
    finally:
        try:
            f.close()
        except OSError:
            pass


def main(argv):
    """Returns the exit code: 0, or for the gate 2 when the edit is refused."""
    gate = argv[:1] == ["--gate"]
    if gate:
        argv = argv[1:]
    if len(argv) < 2:
        return 2 if gate else 0
    agent, event = argv[0], argv[1]
    address = os.environ.get("AUDIAL_APP_SOCKET")
    if not address:
        return 2 if gate else 0
    raw = argv[2].encode("utf-8") if len(argv) >= 3 else sys.stdin.buffer.read()
    path = f"/hook/{quote(agent)}/{quote(event)}?launch={quote(os.environ.get('AUDIAL_LAUNCH_ID', ''), safe='')}"
    out = []

    def run():
        try:
            _post(address, path, raw, out, whole=gate)
        except (OSError, ValueError):
            pass

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(GATE_TIMEOUT_S if gate else TIMEOUT_S)
    if not out:
        return 2 if gate else 0
    sys.stdout.buffer.write(out[0])
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    code = 2 if sys.argv[1:2] == ["--gate"] else 0
    try:
        code = main(sys.argv[1:])
    except Exception:  # never fail the agent; the gate refuses instead
        pass
    if code == 2:
        sys.stderr.write(FENCE_MESSAGE + "\n")
        sys.stderr.flush()
    os._exit(code)
