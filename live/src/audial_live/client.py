"""Client for the Audial Remote Script inside Live: one persistent loopback connection, pipelining, batches."""
from __future__ import annotations

import itertools
import json
import os
import socket
import threading
import time
from pathlib import Path
from typing import Any

DEFAULT_SESSION = Path.home() / ".audial" / "live" / "session.json"
NOTES_PER_CALL = 5000


class LiveError(Exception):
    def __init__(self, code: str, message: str, step: str | None = None, data: Any = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.step = step
        self.data = data

    def __str__(self) -> str:
        where = f" (step {self.step})" if self.step is not None else ""
        return f"{self.code}: {self.message}{where}"


NOT_RUNNING_MSG = (
    "Live isn't running, or the Audial control surface is off. In Live: Settings → Link, Tempo & MIDI → "
    "Control Surface → choose \"Audial\". If it isn't in the list, install it (Audial Assist does that during setup; "
    "without the app, run `uvx audial-live install`), then restart Live."
)


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes

        handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if handle:
            ctypes.windll.kernel32.CloseHandle(handle)
            return True
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def read_session(path: Path = DEFAULT_SESSION) -> dict:
    try:
        data = json.loads(Path(path).read_text())
    except FileNotFoundError:
        raise LiveError("NOT_RUNNING", NOT_RUNNING_MSG)
    except (OSError, ValueError) as e:
        raise LiveError("NOT_RUNNING", f"can't read {path}: {e}")
    if not _pid_alive(int(data.get("pid", 0))):
        raise LiveError("NOT_RUNNING", NOT_RUNNING_MSG)
    return data


class LiveClient:
    """Thread-safe: one request (or pipelined group) on the wire at a time."""

    def __init__(self, session_path: Path | str = DEFAULT_SESSION, timeout_s: float = 30.0, client: str = "audial-live"):
        self.session_path = Path(session_path)
        self.client_name = client
        self.timeout_s = timeout_s
        self._sock: socket.socket | None = None
        self._file = None
        self._ids = itertools.count(1)
        self._lock = threading.RLock()
        self.hello: dict | None = None

    # -- connection ------------------------------------------------------------------------------------------------
    def connect(self) -> dict:
        with self._lock:
            if self._sock is not None:
                return self.hello or {}
            s = read_session(self.session_path)
            try:
                sock = socket.create_connection(("127.0.0.1", int(s["port"])), timeout=5.0)
            except OSError:
                raise LiveError("NOT_RUNNING", NOT_RUNNING_MSG)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            sock.settimeout(self.timeout_s)
            self._sock = sock
            self._file = sock.makefile("rb")
            try:
                self.hello = self._roundtrip([("hello", {"token": s["token"], "client": self.client_name})])[0]
            except Exception:
                self.close()
                raise
            return self.hello

    def close(self) -> None:
        with self._lock:
            for x in (self._file, self._sock):
                try:
                    if x is not None:
                        x.close()
                except OSError:
                    pass
            self._sock = None
            self._file = None

    def __enter__(self) -> LiveClient:
        self.connect()
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # -- requests --------------------------------------------------------------------------------------------------
    def call(self, op: str, _timeout: float | None = None, **args: Any) -> Any:
        """One request. `_timeout` is how long to wait for Live; every other keyword goes to the op."""
        return self.call_many([(op, args)], timeout_s=_timeout)[0]

    def call_many(self, reqs: list[tuple[str, dict]], timeout_s: float | None = None, raise_errors: bool = True) -> list:
        """Send all requests before reading any reply (pipelining); results in order."""
        with self._lock:
            if self._sock is None:
                self.connect()
            try:
                return self._roundtrip(reqs, timeout_s, raise_errors)
            except (OSError, ConnectionError) as e:
                self.close()
                raise LiveError("NOT_RUNNING", f"lost the connection to Live ({e}). " + NOT_RUNNING_MSG)

    def batch(self, steps: list[dict], stop_on_error: bool = True, timeout_s: float | None = None,
              keep: list[str] | None = None) -> dict:
        args: dict[str, Any] = {"steps": steps, "stop_on_error": stop_on_error}
        if keep is not None:
            args["return"] = keep
        return self.call("batch", _timeout=timeout_s, **args)

    def _roundtrip(self, reqs, timeout_s=None, raise_errors=True):
        assert self._sock is not None and self._file is not None
        ids = []
        payload = bytearray()
        for op, args in reqs:
            rid = next(self._ids)
            ids.append(rid)
            payload += (json.dumps({"id": rid, "op": op, "args": args}, separators=(",", ":"), ensure_ascii=False)
                        + "\n").encode("utf-8")
        self._sock.settimeout(timeout_s or self.timeout_s)
        self._sock.sendall(payload)
        out: dict[int, Any] = {}
        deadline = time.monotonic() + (timeout_s or self.timeout_s) + 1.0
        while len(out) < len(ids):
            try:
                line = self._file.readline()
            except socket.timeout:
                self.close()
                raise LiveError("TIMEOUT", f"Live did not answer within {timeout_s or self.timeout_s:.0f} s "
                                           "(it may be busy: a dialog open, a plug-in scan, a big set loading)")
            if not line:
                self.close()
                raise LiveError("NOT_RUNNING", "Live closed the connection. " + NOT_RUNNING_MSG)
            msg = json.loads(line)
            rid = msg.get("id")
            if rid is None and "event" in msg:  # pushed to a subscribed connection; not a reply
                continue
            if rid is None and not msg.get("ok", True):
                err = msg.get("error") or {}
                raise LiveError(err.get("code", "LIVE_ERROR"), err.get("message", "request rejected"))
            out[rid] = msg
            if time.monotonic() > deadline:
                raise LiveError("TIMEOUT", "Live did not answer in time")
        results = []
        for rid in ids:
            msg = out[rid]
            if msg.get("ok"):
                results.append(msg.get("result"))
            else:
                err = msg.get("error") or {}
                e = LiveError(err.get("code", "LIVE_ERROR"), err.get("message", "error"), err.get("step"), err.get("data"))
                if raise_errors:
                    raise e
                results.append(e)
        return results

    # -- helpers ---------------------------------------------------------------------------------------------------
    def add_notes(self, clip: dict, notes: list, replace: bool = False) -> int:
        """Add notes in chunks so a huge list never exceeds the line limit. replace=True clears the clip first."""
        reqs = []
        for i in range(0, len(notes), NOTES_PER_CALL):
            chunk = notes[i:i + NOTES_PER_CALL]
            op = "notes.replace" if (replace and i == 0) else "notes.add"
            reqs.append((op, {"clip": clip, "notes": chunk}))
        if replace and not notes:
            reqs.append(("notes.replace", {"clip": clip, "notes": []}))
        self.call_many(reqs)
        return len(notes)
