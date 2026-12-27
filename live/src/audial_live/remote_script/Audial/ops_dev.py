"""Diagnostics and development ops: stats, settings, hot reload, and (only when switched on) exec."""
import os
import sys
import traceback

from . import ops_keep
from .dispatch import OpError
from .lom import encode

DEV_EXEC_FLAG = os.path.join(os.path.expanduser("~"), ".audial", "live", "dev-exec")


def percentiles(values):
    v = sorted(values)
    if not v:
        return None
    n = len(v)

    def at(q):
        return v[min(n - 1, int(q * n))]

    return {"n": n, "min": v[0], "median": at(0.5), "p90": at(0.9), "max": v[-1]}


def make(core):
    def op_stats(ctx, a):
        ticks = {src: percentiles(list(dq)) for src, dq in core.intervals.items()}
        ops = sorted(core.dispatch.op_stats.items(), key=lambda kv: -kv[1][1])[: int(a.get("top", 15))]
        return {
            "script_version": core.version,
            "tick_intervals_s": ticks,
            "slice_s": percentiles(list(core.slices)),
            "budget_s": core.ctx.config.get("budget_s"),
            "queued": core.dispatch.queued(),
            "connections": core.server.connections,
            "registry": len(core.ctx.reg),
            "counts": dict(core.dispatch.counts),
            "ops": [{"op": k, "count": s[0], "total_s": s[1], "avg_ms": 1000.0 * s[1] / s[0], "max_ms": 1000.0 * s[2]}
                    for k, s in ops],
            "features": core.features,
        }

    def op_config(ctx, a):
        if "budget_ms" in a:
            ms = float(a["budget_ms"])
            if not 1 <= ms <= 200:
                raise OpError("BAD_ARGS", "budget_ms must be 1..200")
            ctx.config["budget_s"] = ms / 1000.0
        for key, hi in (("linger_ms", 20), ("linger_max_ms", 50)):
            if key in a:
                ms = float(a[key])
                if not 0 <= ms <= hi:
                    raise OpError("BAD_ARGS", "%s must be 0..%d" % (key, hi))
                ctx.config[key[:-3] + "_s"] = ms / 1000.0
        if a.get("reset_stats"):
            core.dispatch.op_stats.clear()
            for dq in core.intervals.values():
                dq.clear()
            core.slices.clear()
        return {k[:-2] + "_ms": 1000.0 * ctx.config[k] for k in ("budget_s", "linger_s", "linger_max_s") if k in ctx.config}

    def op_reload(ctx, a):
        core.reload_requested = True
        return {"reloading": True}

    def op_exec(ctx, a):
        ops_keep.check_exec(ctx)  # what it changes can't be undone: off while Assist records, and for its tools
        if not os.path.exists(DEV_EXEC_FLAG):
            raise OpError("AUTH", "dev.exec is off (create %s to switch it on)" % DEV_EXEC_FLAG)
        ns = {"song": ctx.song, "app": ctx.app, "Live": ctx.live, "ctx": ctx, "core": core, "result": None}
        try:
            exec(compile(str(a.get("code", "")), "<dev.exec>", "exec"), ns)
        except Exception:
            raise OpError("LIVE_ERROR", traceback.format_exc()[-2000:])
        return encode(ns.get("result"), ctx.reg)

    def op_python(ctx, a):
        return {"version": sys.version, "executable": sys.executable}

    return {"dev.stats": op_stats, "dev.config": op_config, "dev.reload": op_reload, "dev.exec": op_exec,
            "dev.python": op_python}
