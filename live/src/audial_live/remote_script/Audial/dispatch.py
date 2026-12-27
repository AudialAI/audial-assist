"""Runs requests on Live's main thread in slices of at most `budget_s` per tick.

Ops are `fn(ctx, args)`. They return a result, or a `Pending` that is re-checked on later ticks. `batch` runs many
steps in one round trip; later steps can use earlier results through {"$ref": "step_id/key/0"}. Batches pause when
the tick budget is used up and resume on the next tick, so Live's UI never stalls.
"""
import time
from collections import deque

NOT_YET = object()
TICK_BUDGET_S = 0.020
DEFAULT_TIMEOUT_S = 10.0
MAX_BATCH_STEPS = 50000


class OpError(Exception):
    def __init__(self, code, message, step=None, data=None):
        Exception.__init__(self, message)
        self.code = code
        self.message = message
        self.step = step
        self.data = data

    def to_dict(self):
        d = {"code": self.code, "message": self.message}
        if self.step is not None:
            d["step"] = self.step
        if self.data is not None:
            d["data"] = self.data
        return d


class Pending(object):
    """An op result that arrives later. `check(deadline)` returns NOT_YET or the result; it may raise OpError.

    `deadline` is the clock time this tick's slice ends, for checks that do incremental work.
    `on_timeout()` runs once if the timeout passes first (cleanup, e.g. stop the transport).
    """

    def __init__(self, check, timeout_s=DEFAULT_TIMEOUT_S, hint=None, on_timeout=None):
        self.check = check
        self.timeout_s = timeout_s
        self.hint = hint
        self.on_timeout = on_timeout
        self.expires = None


def as_op_error(e):
    if isinstance(e, OpError):
        return e
    text = str(e) or type(e).__name__
    return OpError("LIVE_ERROR", text, data={"type": type(e).__name__})


def resolve_refs(value, results):
    if isinstance(value, dict):
        if len(value) == 1 and "$ref" in value:
            return lookup_ref(value["$ref"], results)
        return {k: resolve_refs(v, results) for k, v in value.items()}
    if isinstance(value, list):
        return [resolve_refs(v, results) for v in value]
    return value


def lookup_ref(ref, results):
    parts = str(ref).split("/")
    if parts[0] not in results:
        raise OpError("BAD_REF", "no result for step %r" % parts[0])
    cur = results[parts[0]]
    for p in parts[1:]:
        if isinstance(cur, dict) and p in cur:
            cur = cur[p]
            continue
        if isinstance(cur, list):
            try:
                cur = cur[int(p)]
                continue
            except (ValueError, IndexError):
                pass
        raise OpError("BAD_REF", "%r has no %r" % (ref, p))
    return cur


class _Batch(object):
    __slots__ = ("steps", "i", "results", "errors", "stop_on_error", "pending", "keep")

    def __init__(self, steps, stop_on_error, keep):
        self.steps = steps
        self.i = 0
        self.results = {}
        self.errors = {}
        self.stop_on_error = stop_on_error
        self.pending = None
        self.keep = keep


class _Job(object):
    __slots__ = ("rid", "op", "args", "pending", "batch", "t0")

    def __init__(self, rid, op, args):
        self.rid = rid
        self.op = op
        self.args = args
        self.pending = None
        self.batch = None
        self.t0 = None


# Ops that only read Live. Live applies many changes (transport, routing lists, solo state) only between its own
# ticks, so after any other op has run the core stops taking new requests until the next tick; reads may follow
# each other within a tick.
READ_OPS = frozenset((
    "ping", "lom.get", "lom.list", "lom.dir", "find", "param.get", "set.snapshot", "song.info", "track.info",
    "clip.info", "device.info", "notes.get", "browser.roots", "browser.list", "browser.search", "audio.clip_source",
    "observe.changes", "dev.stats", "dev.python", "wait.until", "takes.wait", "turn.status",
    "context.get", "mirror.mark", "mirror.changes", "mirror.accept", "mirror.turn_end", "undo.status", "undo.kept",
))


class Dispatcher(object):
    def __init__(self, ops, ctx=None, clock=time.monotonic):
        self.wrote = False  # set when a non-read op runs; the core clears it each tick
        self.cid = None  # the connection whose job is running
        self.before_write = None  # called as before_write(cid, op) before every non-read op (turns)
        self.after_write = None  # called as after_write(cid, op, ok) after one (undo: did it resolve anything?)
        self.ops = dict(ops)
        self.ctx = ctx
        self.clock = clock
        self._queues = {}
        self.op_stats = {}  # op -> [count, total_s, max_s]
        self.counts = {"requests": 0, "steps": 0, "errors": 0}

    # -- queue -----------------------------------------------------------------------------------------------------
    def submit(self, cid, msg):
        args = msg.get("args")
        job = _Job(msg.get("id"), msg.get("op"), args if isinstance(args, dict) else {})
        self._queues.setdefault(cid, deque()).append(job)
        self.counts["requests"] += 1

    def drop(self, cid):
        q = self._queues.pop(cid, None)
        if q:
            for job in q:
                self._cancel(job)

    def has_work(self):
        return any(self._queues.values())

    def queued(self):
        return sum(len(q) for q in self._queues.values())

    def tick(self, budget_s=TICK_BUDGET_S):
        deadline = self.clock() + budget_s
        replies = []
        for cid in list(self._queues):
            q = self._queues.get(cid)
            self.cid = cid
            while q:
                job = q[0]
                fresh = job.pending is None and job.batch is None
                if fresh and replies and self.clock() >= deadline:
                    break
                reply = self._advance(job, deadline)
                if reply is None:
                    break
                q.popleft()
                replies.append((cid, reply))
            if not q:
                self._queues.pop(cid, None)
        return replies

    # -- running ---------------------------------------------------------------------------------------------------
    def _call(self, op, args):
        if op not in READ_OPS:
            self.wrote = True
            if self.before_write is not None:
                self.before_write(self.cid, op)
        fn = self.ops.get(op)
        if fn is None:
            if op == "ping":
                return {"pong": True}
            raise OpError("UNKNOWN_OP", "unknown op %r" % (op,))
        t0 = self.clock()
        ctx = self.ctx
        prev = getattr(ctx, "writing", False)
        if ctx is not None:
            ctx.writing = op not in READ_OPS  # what a write resolves is the set mirror's "touched" (lom.touch)
        ok = False
        try:
            res = fn(ctx, args)
            ok = True
            return res
        finally:
            if ctx is not None:
                ctx.writing = prev
            if self.after_write is not None and op not in READ_OPS:
                self.after_write(self.cid, op, ok)
            dt = self.clock() - t0
            st = self.op_stats.get(op)
            if st is None:
                self.op_stats[op] = [1, dt, dt]
            else:
                st[0] += 1
                st[1] += dt
                if dt > st[2]:
                    st[2] = dt

    def _arm(self, p):
        p.expires = self.clock() + p.timeout_s

    def _check(self, p, deadline):
        if self.clock() > p.expires:
            if p.on_timeout is not None:
                try:
                    p.on_timeout()
                except Exception:
                    pass
            msg = "timed out after %.1f s" % p.timeout_s
            if p.hint:
                msg += ": " + p.hint
            raise OpError("TIMEOUT", msg)
        return p.check(deadline)

    def _advance(self, job, deadline):
        try:
            if job.batch is not None:
                return self._advance_batch(job, deadline)
            if job.pending is not None:
                if job.op not in READ_OPS:
                    self.wrote = True
                res = self._check(job.pending, deadline)
                return None if res is NOT_YET else self._ok(job, res)
            if job.op == "batch":
                job.batch = self._new_batch(job.args)
                return self._advance_batch(job, deadline)
            res = self._call(job.op, job.args)
            if isinstance(res, Pending):
                self._arm(res)
                job.pending = res
                res = self._check(res, deadline)
                return None if res is NOT_YET else self._ok(job, res)
            return self._ok(job, res)
        except Exception as e:  # noqa: BLE001 - every failure becomes an error reply, never a crash
            return self._fail(job, as_op_error(e))

    def _new_batch(self, args):
        steps = args.get("steps")
        if not isinstance(steps, list) or not steps:
            raise OpError("BAD_ARGS", "batch needs a non-empty list of steps")
        if len(steps) > MAX_BATCH_STEPS:
            raise OpError("TOO_LARGE", "batch has %d steps; the limit is %d" % (len(steps), MAX_BATCH_STEPS))
        norm, seen = [], set()
        for i, s in enumerate(steps):
            if not isinstance(s, dict) or not isinstance(s.get("op"), str):
                raise OpError("BAD_ARGS", "step %d needs an op" % i, step=str(i))
            sid = str(s.get("id", i))
            if sid in seen:
                raise OpError("BAD_ARGS", "duplicate step id %r" % sid, step=sid)
            if s["op"] == "batch":
                raise OpError("BAD_ARGS", "batches can't contain batches", step=sid)
            seen.add(sid)
            a = s.get("args")
            norm.append((sid, s["op"], a if isinstance(a, dict) else {}, bool(s.get("optional"))))
        keep = args.get("return")
        return _Batch(norm, args.get("stop_on_error", True), set(map(str, keep)) if isinstance(keep, list) else None)

    def _advance_batch(self, job, deadline):
        b = job.batch
        progressed = False
        while b.i < len(b.steps):
            sid, op, args, optional = b.steps[b.i]
            try:
                if b.pending is not None:
                    if op not in READ_OPS:
                        self.wrote = True
                    res = self._check(b.pending, deadline)
                    if res is NOT_YET:
                        return None
                    b.pending = None
                else:
                    if progressed and self.clock() >= deadline:
                        return None
                    res = self._call(op, resolve_refs(args, b.results))
                    self.counts["steps"] += 1
                    progressed = True
                    if isinstance(res, Pending):
                        self._arm(res)
                        b.pending = res
                        continue
            except Exception as e:  # noqa: BLE001
                b.pending = None
                err = as_op_error(e)
                err.step = sid
                if optional or not b.stop_on_error:
                    b.errors[sid] = err.to_dict()
                    b.results[sid] = None
                    b.i += 1
                    continue
                err.data = dict(err.data or {}, completed=b.i)
                return self._fail(job, err)
            b.results[sid] = res
            b.i += 1
        results = b.results if b.keep is None else {k: v for k, v in b.results.items() if k in b.keep}
        out = {"steps": results}
        if b.errors:
            out["errors"] = b.errors
        return self._ok(job, out)

    def _cancel(self, job):
        p = job.pending or (job.batch.pending if job.batch is not None else None)
        if p is not None and p.on_timeout is not None:
            try:
                p.on_timeout()
            except Exception:
                pass

    def _ok(self, job, result):
        return {"id": job.rid, "ok": True, "result": result}

    def _fail(self, job, err):
        self.counts["errors"] += 1
        return {"id": job.rid, "ok": False, "error": err.to_dict()}
