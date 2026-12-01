"""Newline-delimited JSON framing for the Audial Remote Script (runs inside Live's Python 3.11, stdlib only)."""
import json

MAX_LINE_BYTES = 8 * 1024 * 1024


class FrameError(Exception):
    """A line that could not become a request: too large, not JSON, or not a JSON object."""

    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message

    def __eq__(self, other):
        return isinstance(other, FrameError) and other.code == self.code

    def __hash__(self):
        return hash(self.code)

    def __repr__(self):
        return "FrameError(%r, %r)" % (self.code, self.message)


class LineFramer(object):
    """Accumulates bytes and returns complete messages in order. A bad line yields a FrameError in its place."""

    def __init__(self, max_line=MAX_LINE_BYTES):
        self._buf = bytearray()
        self._max = max_line
        self._skipping = False  # inside an oversize line: drop bytes up to its newline

    def feed(self, data):
        out = []
        buf = self._buf
        buf += data
        start = 0
        while True:
            nl = buf.find(b"\n", start)
            if nl < 0:
                break
            line = bytes(buf[start:nl])
            start = nl + 1
            if self._skipping:
                self._skipping = False
                continue
            if len(line) > self._max:
                out.append(FrameError("TOO_LARGE", "request over %d bytes" % self._max))
                continue
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                out.append(FrameError("BAD_ARGS", "request is not valid JSON"))
                continue
            if not isinstance(msg, dict):
                out.append(FrameError("BAD_ARGS", "request must be a JSON object"))
                continue
            out.append(msg)
        if start:
            del buf[:start]
        if len(buf) > self._max:
            if not self._skipping:
                out.append(FrameError("TOO_LARGE", "request over %d bytes" % self._max))
            self._skipping = True
            del buf[:]
        return out


def _default(o):
    return str(o)


def encode(msg):
    """One message as compact UTF-8 JSON plus a newline."""
    return (json.dumps(msg, ensure_ascii=False, separators=(",", ":"), default=_default, allow_nan=False) + "\n").encode(
        "utf-8"
    )
