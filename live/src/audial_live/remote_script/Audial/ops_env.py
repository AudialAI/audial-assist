"""Clip automation envelopes and property listeners (change observation) for the Audial Remote Script."""
import time
from collections import deque

from . import ops_keep
from .dispatch import OpError
from .lom import _safe_name, _value_for_display, clip_of, encode, find_param, resolve

MAX_EVENTS = 500


def _param(ctx, spec):
    if isinstance(spec, dict) and ("$obj" in spec or "$path" in spec or "param" in spec):
        return resolve(ctx, spec)
    return find_param(ctx, spec)


def _owner_track(clip):
    p = clip.canonical_parent
    return p.canonical_parent if hasattr(p, "has_clip") else p


def _value(p, v):
    return _value_for_display(p, v) if isinstance(v, str) else float(v)


def op_envelope(ctx, a):
    """action get | set | clear | clear_all | list. Times are beats from the clip start. While Assist records an
    action, an envelope the clip had before it isn't changed (its undo can't put one back); one it makes is recorded
    so its undo can clear it (ops_keep)."""
    clip = clip_of(ctx, a.get("clip"))
    action = a.get("action", "get")
    act = ops_keep.recording(ctx)
    if action == "clear_all":
        if act is not None:
            ops_keep.check_clear_all(ctx, act, clip)
        clip.clear_all_envelopes()
        return None
    if action == "list":
        track = _owner_track(clip)
        out = []
        md = track.mixer_device
        candidates = [("Mixer", md.volume), ("Mixer", md.panning)] + [("Mixer", s) for s in md.sends]
        for dv in track.devices:
            candidates += [(_safe_name(dv), p) for p in dv.parameters]
        for owner, p in candidates:
            try:
                if clip.automation_envelope(p) is not None:
                    out.append({"device": owner, "parameter": _safe_name(p)})
            except Exception:
                pass
        return {"automated": out}
    p = _param(ctx, a.get("param"))
    if action == "clear":
        if act is not None:
            ops_keep.check_envelope(ctx, act, clip, p)
        clip.clear_envelope(p)
        return None
    env = clip.automation_envelope(p)
    start = float(getattr(clip, "loop_start", 0.0)) if getattr(clip, "looping", False) else float(
        getattr(clip, "start_marker", 0.0))
    end = start + float(clip.length)
    if action == "get":
        if env is None:
            return {"has_envelope": False, "points": []}
        step = max(1.0 / 64, float(a.get("sample_every", 0.25)))
        pts, t = [], start
        while t <= end + 1e-9 and len(pts) < 4096:
            pts.append([round(t, 6), env.value_at_time(t)])
            t += step
        return {"has_envelope": True, "parameter": _safe_name(p), "min": p.min, "max": p.max, "points": pts}
    if action != "set":
        raise OpError("BAD_ARGS", "action must be get, set, clear, clear_all or list")
    points = a.get("points") or []
    if not points:
        raise OpError("BAD_ARGS", "set needs points [[beat, value], ...]")
    if act is not None and env is not None:
        ops_keep.check_envelope(ctx, act, clip, p)
    if env is None:
        create = getattr(clip, "create_automation_envelope", None)
        if create is not None and act is not None:
            env = ops_keep.new_envelope(ctx, act, clip, p, create)
        else:
            env = create(p) if create is not None else None
    if env is None:
        raise OpError("LIVE_ERROR", "Live gave no envelope for %r on this clip" % _safe_name(p))
    pts = sorted(([float(t), _value(p, v)] for t, v in points), key=lambda x: x[0])
    for t, v in pts:
        if not p.min <= v <= p.max:
            raise OpError("BAD_ARGS", "%r takes %g..%g, got %g at beat %g" % (_safe_name(p), p.min, p.max, v, t))
    ramp = a.get("ramp")
    n = 0
    for i, (t, v) in enumerate(pts):
        t_next = pts[i + 1][0] if i + 1 < len(pts) else end
        if t_next <= t:
            continue
        if ramp and i + 1 < len(pts):
            v_next = pts[i + 1][1]
            k = max(1, int(round((t_next - t) / float(ramp))))
            for j in range(k):
                tt = t + (t_next - t) * j / k
                env.insert_step(tt, (t_next - t) / k, v + (v_next - v) * j / k)
                n += 1
        else:
            env.insert_step(t, t_next - t, v)
            n += 1
    return {"steps_written": n, "parameter": _safe_name(p)}


def _observers(ctx):
    return ctx.cache.setdefault("observers", {})


def op_observe(ctx, a):
    """Watch a property: changes are buffered (up to 500 per watch) until read with observe.changes."""
    obj = resolve(ctx, a.get("target"))
    prop = str(a.get("prop", ""))
    add = getattr(obj, "add_%s_listener" % prop, None)
    if add is None or prop.startswith("_"):
        raise OpError("NOT_FOUND", "%s can't be watched for %r" % (type(obj).__name__, prop))
    key = str(a.get("id") or "%s.%s#%d" % (type(obj).__name__, prop, ctx.reg.ref(obj)))
    obs = _observers(ctx)
    if key in obs:
        return {"id": key, "already": True}
    buf = deque(maxlen=MAX_EVENTS)

    def cb():
        try:
            buf.append([time.time(), encode(getattr(obj, prop), ctx.reg)])
        except Exception:
            pass

    add(cb)
    obs[key] = (obj, prop, cb, buf)
    return {"id": key, "value": encode(getattr(obj, prop), ctx.reg)}


def op_unobserve(ctx, a):
    obs = _observers(ctx)
    keys = [a["id"]] if a.get("id") else list(obs)
    for k in keys:
        item = obs.pop(k, None)
        if item is None:
            continue
        obj, prop, cb, _buf = item
        try:
            getattr(obj, "remove_%s_listener" % prop)(cb)
        except Exception:
            pass
    return {"removed": len(keys)}


def op_changes(ctx, a):
    out = {}
    for k, (_o, _p, _cb, buf) in _observers(ctx).items():
        if buf:
            out[k] = list(buf)
            buf.clear()
    return {"changes": out, "watching": list(_observers(ctx))}


def cleanup(ctx):
    op_unobserve(ctx, {})


OPS = {
    "envelope.edit": op_envelope,
    "observe.add": op_observe,
    "observe.remove": op_unobserve,
    "observe.changes": op_changes,
}
