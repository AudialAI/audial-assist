"""The MCP server's handle on Live: a reconnecting client plus bar/beat helpers shared by the tools."""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from audial_live.client import DEFAULT_SESSION, LiveClient, LiveError


class Live:
    def __init__(self, session_path: Path | str = DEFAULT_SESSION, timeout_s: float = 30.0, client: str = "audial-live"):
        self.client = LiveClient(session_path, timeout_s=timeout_s, client=client)
        self._song: dict | None = None
        self._song_t = 0.0

    # -- requests (reconnect once when Live restarted: the session file has a new port and token) ----------------
    def _retry(self, fn):
        try:
            return fn()
        except LiveError as e:
            if e.code != "NOT_RUNNING":
                raise
            self.client.close()
            return fn()

    def call(self, op: str, _timeout: float | None = None, **args: Any) -> Any:
        if op not in ("song.info", "set.snapshot", "track.info", "clip.info", "notes.get", "lom.get", "ping"):
            self._song = None
        return self._retry(lambda: self.client.call(op, _timeout=_timeout, **args))

    def many(self, reqs: list[tuple[str, dict]], timeout_s: float | None = None, raise_errors: bool = True) -> list:
        self._song = None
        return self._retry(lambda: self.client.call_many(reqs, timeout_s=timeout_s, raise_errors=raise_errors))

    def batch(self, steps: list[dict], stop_on_error: bool = True, timeout_s: float | None = None,
              keep: list[str] | None = None) -> dict:
        self._song = None
        return self._retry(lambda: self.client.batch(steps, stop_on_error=stop_on_error, timeout_s=timeout_s, keep=keep))

    def close(self) -> None:
        self.client.close()

    # -- song facts (cached for a second; any write invalidates) --------------------------------------------------
    def song(self, fresh: bool = False) -> dict:
        if fresh or self._song is None or time.monotonic() - self._song_t > 1.0:
            self._song = self._retry(lambda: self.client.call("song.info"))
            self._song_t = time.monotonic()
        return self._song

    def beats_per_bar(self) -> float:
        s = self.song()
        return float(s.get("signature_numerator", 4)) * 4.0 / float(s.get("signature_denominator", 4))

    def to_beats(self, bar: float | None = None, beat: float | None = None, default: float = 0.0,
                 beats_per_bar: float | None = None) -> float:
        """Bars are 1-based (bar 1 = beat 0); beats are quarter notes from the start of the song."""
        if beat is not None:
            return float(beat)
        if bar is not None:
            if float(bar) < 1:
                raise LiveError("BAD_ARGS", "bars start at 1")
            return (float(bar) - 1.0) * (beats_per_bar or self.beats_per_bar())
        return default

    def to_bar(self, beats: float) -> float:
        return round(beats / self.beats_per_bar() + 1.0, 4)

    def clip_spec(self, clip: dict) -> dict:
        """Tool clip specs → Remote Script specs: bar / beat become "at"."""
        if not isinstance(clip, dict) or "track" not in clip:
            if isinstance(clip, dict) and "$obj" in clip:
                return clip
            raise LiveError("BAD_ARGS", 'a clip is {"track": t, "slot": i} or {"track": t, "bar": n} '
                                        'or {"track": t, "arrangement": i} or {"track": t, "name": "..."}')
        out = {k: v for k, v in clip.items() if k in ("track", "slot", "arrangement", "name", "at")}
        if "bar" in clip or "beat" in clip:
            out["at"] = self.to_beats(clip.get("bar"), clip.get("beat"))
        return out
