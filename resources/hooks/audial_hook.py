"""Audial Assist on Windows: forwards an agent's hook or notify payload to the app and prints the app's reply (which
a UserPromptSubmit hook adds to the agent's context). The same contract as audial-hook (the sh script macOS uses);
Windows has no sh or curl for it, and the app listens on a named pipe there. The app runs it with its bundled uv.

Usage: audial_hook.py <agent> <event> [json]. The body is the third argument when given (Codex notify), otherwise
stdin (Claude Code hooks). Always exits 0, within a few seconds, so the agent never stalls or fails because the app is
closed. Standard library only.
"""
import os
import sys
import threading
from urllib.parse import quote

TIMEOUT_S = 3.0


def _connect(address):
    if address.startswith("\\\\"):
        # A named pipe: read and written like a file.
        return open(address, "r+b", buffering=0)
    import socket

    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(TIMEOUT_S)
    s.connect(address)
    return s.makefile("rwb", buffering=0)


def _post(address, path, body, out):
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
        out.append(rest if length is None else rest[:length])
    finally:
        try:
            f.close()
        except OSError:
            pass


def main():
    if len(sys.argv) < 3:
        return
    agent, event = sys.argv[1], sys.argv[2]
    address = os.environ.get("AUDIAL_APP_SOCKET")
    if not address:
        return
    raw = sys.argv[3].encode("utf-8") if len(sys.argv) >= 4 else sys.stdin.buffer.read()
    path = f"/hook/{quote(agent)}/{quote(event)}?launch={quote(os.environ.get('AUDIAL_LAUNCH_ID', ''), safe='')}"
    out = []

    def run():
        try:
            _post(address, path, raw, out)
        except (OSError, ValueError):
            pass

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(TIMEOUT_S)
    if out:
        sys.stdout.buffer.write(out[0])
        sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    except Exception:  # never fail the agent
        pass
    os._exit(0)
