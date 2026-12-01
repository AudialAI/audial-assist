"""The action log for the Audial Assist desktop app: one event when each tool call starts and one when it ends,
posted to the app's local socket (AUDIAL_APP_SOCKET): a Unix socket on macOS, a named pipe (\\\\.\\pipe\\…) on Windows.
Without the variable it does nothing.

emit() only puts the event on a queue; a daemon thread does the posting, so a tool call never waits on the app and
never fails because of it. When the app isn't listening, events are dropped.
"""
from __future__ import annotations

import http.client
import io
import json
import queue
import socket
import threading
import time
from typing import Any

MAX_STR = 200
MAX_ITEMS = 20
QUEUE_MAX = 1000
RETRY_S = 1.0


def trim(value: Any, depth: int = 0) -> Any:
    """Keep the log small: long strings and lists are cut, deep structures summarised."""
    if isinstance(value, str):
        return value if len(value) <= MAX_STR else value[:MAX_STR] + "…"
    if isinstance(value, (list, tuple)):
        items = [trim(v, depth + 1) for v in value[:MAX_ITEMS]]
        if len(value) > MAX_ITEMS:
            items.append(f"… {len(value) - MAX_ITEMS} more")
        return items
    if isinstance(value, dict):
        if depth > 3:
            return "{…}"
        return {str(k): trim(v, depth + 1) for k, v in list(value.items())[:MAX_ITEMS * 2]}
    if value is None or isinstance(value, (bool, int, float)):
        return value
    return trim(str(value), depth)


def _open_pipe(name: str):
    """A Windows named pipe, opened like a file (read and write)."""
    return open(name, "r+b", buffering=0)


class _Unclosed(io.RawIOBase):
    """Reads from the pipe; closing it (http.client closes each response) leaves the pipe open for the next event."""

    def __init__(self, f):
        self._f = f

    def readable(self) -> bool:
        return True

    def readinto(self, b) -> int:
        return self._f.readinto(b) or 0


class _PipeSock:
    """The part of a socket http.client uses, over a duplex file: a Windows named pipe. Python has no AF_UNIX there."""

    def __init__(self, f):
        self._f = f

    def sendall(self, data) -> None:
        view = memoryview(data)
        while view:
            n = self._f.write(view) or 0
            view = view[n:]

    def makefile(self, mode: str = "rb", *args, **kwargs):
        return io.BufferedReader(_Unclosed(self._f))

    def settimeout(self, timeout) -> None:
        pass  # a pipe opened as a file has none; the posting thread is a daemon, so a stuck app never holds a tool call

    def close(self) -> None:
        self._f.close()


class _UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float = 2.0):
        super().__init__("hub", timeout=timeout)
        self._path = path

    def connect(self) -> None:
        if self._path.startswith("\\\\"):
            self.sock = _PipeSock(_open_pipe(self._path))
            return
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self._path)
        self.sock = s


class AppLog:
    def __init__(self, socket_path: str | None):
        self.path = socket_path or None
        self.enabled = self.path is not None
        self._q: queue.Queue = queue.Queue(maxsize=QUEUE_MAX)
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()

    def emit(self, event: dict) -> None:
        if not self.enabled:
            return
        try:
            self._q.put_nowait(event)
        except queue.Full:
            return
        if self._thread is None:
            with self._lock:
                if self._thread is None:
                    self._thread = threading.Thread(target=self._run, name="audial-applog", daemon=True)
                    self._thread.start()

    def _run(self) -> None:
        conn: _UnixHTTP | None = None
        down_until = 0.0
        while True:
            event = self._q.get()
            if time.monotonic() < down_until:
                continue  # the app isn't listening: drop rather than pile up
            body = json.dumps(event, ensure_ascii=False, separators=(",", ":"), default=str).encode("utf-8")
            for attempt in (0, 1):
                try:
                    if conn is None:
                        conn = _UnixHTTP(self.path)
                    conn.request("POST", "/log", body, {"content-type": "application/json"})
                    conn.getresponse().read()
                    break
                except (OSError, http.client.HTTPException):
                    if conn is not None:
                        conn.close()
                    conn = None
                    if attempt:
                        down_until = time.monotonic() + RETRY_S
