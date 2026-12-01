"""Loopback socket server for the Audial Remote Script.

Non-blocking and polled from Live's main thread on every tick: no threads, so no hand-offs between threads and no
waiting on the GIL. The first message on a connection must be `hello` with the token from the session file.
"""
import json
import os
import selectors
import socket
import sys
import time

from .framing import FrameError, LineFramer, encode

try:
    from hmac import compare_digest as _same
except ImportError:  # pragma: no cover - Live always has hmac, but never fail to load over it
    def _same(a, b):
        return a == b

DEFAULT_PORTS = range(9890, 9900)
RECV_CHUNK = 1 << 20
SEND_CHUNK = 4 << 20


class _Conn(object):
    __slots__ = ("cid", "sock", "framer", "out", "authed", "closing")

    def __init__(self, cid, sock):
        self.cid = cid
        self.sock = sock
        self.framer = LineFramer()
        self.out = bytearray()
        self.authed = False
        self.closing = False


class SocketServer(object):
    def __init__(self, token, info, session_path, ports=DEFAULT_PORTS, host="127.0.0.1", log=None):
        self.token = token
        self._info = info  # dict or callable returning the hello result
        self.session_path = session_path
        self.ports = ports
        self.host = host
        self.log = log or (lambda msg: None)
        self._sel = selectors.DefaultSelector()
        self._conns = {}
        self.clients = {}  # cid -> the client name its hello gave (kept until the core pops it)
        self._next = 1
        self._closed = []
        self._sock = None
        self.port = None

    # -- lifecycle -------------------------------------------------------------------------------------------------
    def start(self):
        last = None
        for port in self.ports:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                if sys.platform == "win32":
                    s.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_EXCLUSIVEADDRUSE", socket.SO_REUSEADDR), 1)
                else:
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                s.bind((self.host, port))
                s.listen(16)
            except OSError as e:
                s.close()
                last = e
                continue
            s.setblocking(False)
            self._sock = s
            self.port = port
            break
        if self._sock is None:
            raise OSError("no free port in %d-%d (%s)" % (self.ports[0], self.ports[-1], last))
        self._sel.register(self._sock, selectors.EVENT_READ, None)
        self._write_session()
        return self.port

    def close(self):
        for c in list(self._conns.values()):
            self._drop(c)
        if self._sock is not None:
            try:
                self._sel.unregister(self._sock)
            except Exception:
                pass
            self._sock.close()
            self._sock = None
        try:
            self._sel.close()
        except Exception:
            pass
        self._remove_session()

    @property
    def connections(self):
        return len(self._conns)

    def info(self):
        return self._info() if callable(self._info) else dict(self._info)

    # -- session file ----------------------------------------------------------------------------------------------
    def _write_session(self):
        info = self.info()
        data = {
            "port": self.port,
            "token": self.token,
            "pid": os.getpid(),
            "script_version": info.get("script_version"),
            "live_version": info.get("live_version"),
            "started_at": time.time(),
        }
        d = os.path.dirname(self.session_path)
        os.makedirs(d, mode=0o700, exist_ok=True)
        tmp = "%s.%d.tmp" % (self.session_path, os.getpid())
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(data, f)
        os.replace(tmp, self.session_path)

    def _remove_session(self):
        try:
            with open(self.session_path) as f:
                data = json.load(f)
            if data.get("token") == self.token:
                os.remove(self.session_path)
        except Exception:
            pass

    # -- I/O -------------------------------------------------------------------------------------------------------
    def poll(self):
        """Accept and read whatever is ready. Returns authenticated requests as (conn_id, msg)."""
        out = []
        if self._sock is None:
            return out
        for key, _mask in self._sel.select(0):
            if key.data is None:
                self._accept()
            else:
                self._read(key.data, out)
        return out

    def wait(self, timeout):
        """Block up to `timeout` seconds until a socket is readable. True if one is."""
        if self._sock is None:
            return False
        try:
            return bool(self._sel.select(timeout))
        except (OSError, ValueError):
            return False

    def client_of(self, cid):
        return self.clients.get(cid)

    def closed_connections(self):
        """Connection ids closed since the last call (so queued work for them can be dropped)."""
        closed, self._closed = self._closed, []
        return closed

    def backlog(self, cid):
        """Bytes queued for a connection that it hasn't read yet."""
        c = self._conns.get(cid)
        return len(c.out) if c is not None else 0

    def send(self, cid, msg):
        c = self._conns.get(cid)
        if c is not None:
            c.out += encode(msg)

    def flush(self):
        for c in list(self._conns.values()):
            while c.out:
                try:
                    n = c.sock.send(memoryview(c.out)[:SEND_CHUNK])
                except (BlockingIOError, InterruptedError):
                    break
                except OSError:
                    self._drop(c)
                    break
                if n <= 0:
                    break
                del c.out[:n]
            if c.closing and not c.out and c.cid in self._conns:
                self._drop(c)

    def _accept(self):
        while True:
            try:
                sock, _addr = self._sock.accept()
            except (BlockingIOError, InterruptedError):
                return
            except OSError:
                return
            sock.setblocking(False)
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
            c = _Conn(self._next, sock)
            self._next += 1
            self._conns[c.cid] = c
            self._sel.register(sock, selectors.EVENT_READ, c)

    def _read(self, c, out):
        while c.cid in self._conns:
            try:
                data = c.sock.recv(RECV_CHUNK)
            except (BlockingIOError, InterruptedError):
                return
            except OSError:
                self._drop(c)
                return
            if not data:
                self._drop(c)
                return
            for msg in c.framer.feed(data):
                if c.closing:
                    break
                if isinstance(msg, FrameError):
                    self.send(c.cid, {"id": None, "ok": False, "error": {"code": msg.code, "message": msg.message}})
                elif not c.authed:
                    self._hello(c, msg)
                elif msg.get("op") == "hello":
                    self.send(c.cid, {"id": msg.get("id"), "ok": True, "result": self.info()})
                else:
                    out.append((c.cid, msg))
            if len(data) < RECV_CHUNK:
                return

    def _hello(self, c, msg):
        args = msg.get("args") if isinstance(msg.get("args"), dict) else {}
        token = args.get("token")
        good = (
            msg.get("op") == "hello"
            and isinstance(token, str)
            and _same(token.encode("utf-8"), self.token.encode("utf-8"))
        )
        if not good:
            text = "send hello with the session token first" if msg.get("op") != "hello" else "wrong session token"
            self.send(c.cid, {"id": msg.get("id"), "ok": False, "error": {"code": "AUTH", "message": text}})
            c.closing = True
            return
        c.authed = True
        self.clients[c.cid] = args.get("client")
        self.send(c.cid, {"id": msg.get("id"), "ok": True, "result": self.info()})

    def _drop(self, c):
        if self._conns.pop(c.cid, None) is None:
            return
        try:
            self._sel.unregister(c.sock)
        except Exception:
            pass
        try:
            c.sock.close()
        except OSError:
            pass
        self._closed.append(c.cid)
