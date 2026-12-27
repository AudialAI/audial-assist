"""Live's browser: list, search (indexed a slice per tick, then cached) and load onto a track or into a slot."""
from collections import deque

from . import ops_keep
from .dispatch import NOT_YET, OpError, Pending
from .lom import _index, _safe_name, arm_states, find_slot, find_track, restore_arms

ROOTS = ("user_library", "current_project", "sounds", "drums", "instruments", "audio_effects", "midi_effects",
         "plugins", "max_for_live", "samples", "clips", "packs", "user_folders")
DEFAULT_SEARCH = ("user_library", "current_project", "instruments", "audio_effects", "midi_effects", "plugins",
                  "drums", "sounds", "samples", "max_for_live", "user_folders")
CACHE_TTL_S = 600.0


def _root_items(browser, name):
    if not hasattr(browser, name):
        return []
    v = getattr(browser, name)
    if name == "user_folders":
        return [(_safe_name(x), x) for x in v]
    return [(name, v)]


def _row(item, path):
    d = {"name": _safe_name(item), "path": path}
    for key in ("uri", "is_folder", "is_loadable", "is_device"):
        try:
            d[key] = getattr(item, key)
        except Exception:
            pass
    return d


def _children(item):
    try:
        return list(item.children)
    except Exception:
        return []


class _Index(object):
    """A breadth-first walk of one browser root, done incrementally and kept for CACHE_TTL_S."""

    def __init__(self, root_name, top, max_nodes, now):
        self.root = root_name
        self.rows = []
        self.items = {}
        self.queue = deque([([root_name], top)])
        self.max_nodes = max_nodes
        self.done = False
        self.truncated = False
        self.started = now

    def step(self, deadline, clock):
        while self.queue:
            if clock() >= deadline:
                return False
            path, item = self.queue.popleft()
            for ch in _children(item):
                p = path + [_safe_name(ch)]
                row = _row(ch, p)
                self.rows.append(row)
                if row.get("uri"):
                    self.items[row["uri"]] = ch
                if len(self.rows) >= self.max_nodes:
                    self.queue.clear()
                    self.truncated = True
                    break
                if row.get("is_folder") or (not row.get("is_loadable") and _has_children(ch)):
                    self.queue.append((p, ch))
        self.done = True
        return True


def _has_children(item):
    try:
        return bool(len(item.children))
    except Exception:
        return False


def _indexes(ctx):
    return ctx.cache.setdefault("browser", {})


def _get_index(ctx, root, top, max_nodes, refresh):
    idx = _indexes(ctx)
    cur = idx.get(root)
    now = ctx.clock()
    if refresh or cur is None or (cur.done and now - cur.started > CACHE_TTL_S) or (cur.truncated and cur.max_nodes < max_nodes):
        cur = _Index(root, top, max_nodes, now)
        idx[root] = cur
    return cur


def op_roots(ctx, a):
    b = ctx.app.browser
    return [name for name in ROOTS if hasattr(b, name)]


def op_list(ctx, a):
    """Children of a browser folder: root + path of names (case-insensitive)."""
    b = ctx.app.browser
    root = a.get("root", "user_library")
    tops = _root_items(b, root)
    if not tops:
        raise OpError("NOT_FOUND", "no browser root %r; roots: %s" % (root, ", ".join(op_roots(ctx, {}))))
    path = list(a.get("path") or [])
    if root == "user_folders":
        if not path:
            return [_row(item, [root, n]) for n, item in tops]
        node = [x for n, x in tops if n.lower() == str(path[0]).lower()]
        if not node:
            raise OpError("NOT_FOUND", "no user folder %r" % path[0])
        node, walked, rest = node[0], [root, path[0]], path[1:]
    else:
        node, walked, rest = tops[0][1], [root], path
    for name in rest:
        kids = _children(node)
        hit = [k for k in kids if _safe_name(k).lower() == str(name).lower()]
        if not hit:
            raise OpError("NOT_FOUND", "no %r in %s; there is: %s" % (name, "/".join(walked), ", ".join(_safe_name(k) for k in kids[:40])))
        node = hit[0]
        walked.append(_safe_name(node))
    limit = int(a.get("limit", 500))
    return [_row(k, walked + [_safe_name(k)]) for k in _children(node)[:limit]]


def op_search(ctx, a):
    """Find browser items whose name contains every word of the query. Indexes roots across ticks, then caches."""
    query = str(a.get("query", "")).lower().split()
    if not query:
        raise OpError("BAD_ARGS", "query is empty")
    roots = a.get("roots") or list(DEFAULT_SEARCH)
    limit = int(a.get("limit", 50))
    max_nodes = int(a.get("max_nodes", 60000))
    loadable_only = a.get("loadable_only", True)
    exts = [e.lower() for e in (a.get("extensions") or [])]
    refresh = bool(a.get("refresh"))
    b = ctx.app.browser
    work = []
    for r in roots:
        for name, top in _root_items(b, r):
            key = r if r != "user_folders" else "user_folders:" + name
            work.append(_get_index(ctx, key, top, max_nodes, refresh))
    if not work:
        raise OpError("NOT_FOUND", "none of these browser roots exist: %s" % roots)

    def finish():
        hits = []
        for ix in work:
            for row in ix.rows:
                nm = row["name"].lower()
                if loadable_only and not row.get("is_loadable"):
                    continue
                if exts and not any(nm.endswith(e) for e in exts):
                    continue
                if all(w in nm for w in query):
                    hits.append(row)
        exact = [h for h in hits if h["name"].lower() == " ".join(query)]
        rest = [h for h in hits if h not in exact]
        out = (exact + rest)[:limit]
        return {"results": out, "total": len(hits), "truncated": any(ix.truncated for ix in work)}

    def check(deadline):
        for ix in work:
            if not ix.done and not ix.step(deadline, ctx.clock):
                return NOT_YET
        return finish()

    return Pending(check, timeout_s=float(a.get("timeout_s", 60)), hint="the browser is very large; narrow roots")


def _best_hit(rows, query, exts=()):
    q = query.lower().strip()
    words = q.split()
    hits = [r for r in rows if r.get("is_loadable") and all(w in r["name"].lower() for w in words)]
    if exts:
        hits = [r for r in hits if any(r["name"].lower().endswith(e) for e in exts)]
    if not hits:
        return None

    def rank(r):
        nm = r["name"].lower()
        stem = nm.rsplit(".", 1)[0] if "." in nm else nm
        return (0 if nm == q or stem == q else 1 if nm.startswith(q) else 2, len(nm))

    return sorted(hits, key=rank)[0]


def _find_item(ctx, item, deadline):
    """item: a uri (looked up in the indexes built so far), {"root": r, "path": [...]}, or {"query": "..."}."""
    if isinstance(item, dict) and "query" in item:
        rows = []
        for key in item.get("_keys") or []:
            ix = _indexes(ctx).get(key)
            if ix is not None:
                rows.extend(ix.rows)
        hit = _best_hit(rows, str(item["query"]), [e.lower() for e in item.get("extensions") or []])
        return None if hit is None else _find_item(ctx, hit["uri"], deadline)
    if isinstance(item, dict):
        rows = op_list(ctx, {"root": item.get("root", "user_library"), "path": item.get("path", [])[:-1]})
        want = str(item["path"][-1]).lower() if item.get("path") else None
        hit = [r for r in rows if r["name"].lower() == want]
        if not hit:
            raise OpError("NOT_FOUND", "no browser item %s" % item)
        item = hit[0]["uri"]
    for ix in _indexes(ctx).values():
        if item in ix.items:
            return ix.items[item]
    return None


def _item_where(ctx, item):
    """(root, path) of a browser item found through the indexes: what it is (an effect, an instrument, a sample)."""
    uri = getattr(item, "uri", None)
    for ix in _indexes(ctx).values():
        if uri is not None and ix.items.get(uri) is item:
            for row in ix.rows:
                if row.get("uri") == uri:
                    return ix.root, row["path"]
            return ix.root, [ix.root, _safe_name(item)]
    return None, [_safe_name(item)]


LOAD_ARM_SETTLE_S = 0.2  # after a load, how long Live's arming of the track is watched for and undone
LOAD_TIMEOUT_MAX_S = 600.0  # the longest a load may wait: other loads wait for it (ops_keep.begin_load)


def op_load(ctx, a):
    """Load a browser item onto a track (devices, presets, .vstpreset) or into a session slot (samples, clips).

    While Assist records an action, an item that may be an instrument (a plug-in) going onto a track that has one is
    loaded onto a scratch track first: an effect is then moved to the track, an instrument refused (ops_keep). While
    an earlier load is still in flight, even one that timed out, no load starts (ops_keep.begin_load)."""
    song = ctx.song
    timeout_s = a.get("timeout_s")
    try:
        timeout_s = None if isinstance(timeout_s, bool) else float(20 if timeout_s is None else timeout_s)
    except (TypeError, ValueError):
        timeout_s = None
    if timeout_s is None or not 0 < timeout_s <= LOAD_TIMEOUT_MAX_S:  # NaN and infinity too
        raise OpError("BAD_ARGS", "timeout_s must be a number of seconds above 0 and at most %d, got %r"
                      % (LOAD_TIMEOUT_MAX_S, a.get("timeout_s")))
    ops_keep.check_loading(ctx)  # it would land on the track this one selects
    track = find_track(ctx, a.get("track")) if a.get("track") is not None else song.view.selected_track
    act = ops_keep.recording(ctx)  # Live loads on a later tick, when nothing records: what it changes is read now
    if act is not None:
        ops_keep.read_first(ctx, track)  # the selected track, when none was named
        g = track
        while _bool(lambda: g.is_grouped):  # the groups it unfolds
            g = g.group_track
            ops_keep.read_first(ctx, g)
    slot = None
    if a.get("slot") is not None:
        slot = find_slot(ctx, {"track": {"$obj": ctx.reg.ref(track)}, "index": a["slot"]})
    item_spec = a.get("item")
    if item_spec is None:
        raise OpError("BAD_ARGS", "item must be a browser uri or {root, path}")
    b = ctx.app.browser
    state = {"phase": "find", "search": None, "item": None, "before": None, "view": None, "arms": None,
             "done_at": None, "dest": track, "scratch": None, "loading": None}

    def select(t):
        # A track inside a folded group can't be selected: unfold its groups first.
        g = t
        while _bool(lambda: g.is_grouped):
            g = g.group_track
            if _bool(lambda: g.fold_state):
                g.fold_state = 0
        song.view.selected_track = t

    def start(item):
        ops_keep.check_loading(ctx)  # another may have started while this one looked for its item
        state["arms"] = arm_states(ctx)
        root, path = _item_where(ctx, item)  # what it is: whether it may replace something, and how it shows up
        if act is not None:  # nothing Assist can't put back is replaced: an instrument, a clip
            kind = ops_keep.check_load(ctx, act, track, slot, root, path, _safe_name(item),
                                       ops_keep.is_device_item(item))
            if kind == "probe":
                state["dest"] = state["scratch"] = ops_keep.scratch_track(ctx)
        dest = state["dest"]
        select(dest)
        if slot is not None:
            state["view"] = ctx.app.view.focused_document_view
            ctx.app.view.focus_view("Session")
            song.view.highlighted_clip_slot = slot
            state["before"] = bool(slot.has_clip)
        else:
            state["before"] = len(dest.devices)
        state["loading"] = ops_keep.begin_load(ctx, _safe_name(item), dest, state["scratch"], slot, state["arms"],
                                               pending.timeout_s, plugin=str(root or "").split(":")[0] == "plugins")
        b.load_item(item)
        state["item"] = item
        state["phase"] = "wait"

    def done():
        if slot is not None:
            return slot.has_clip and not state["before"]
        return bool(ops_keep.came(state["loading"], state["dest"]))  # only the item itself counts as it landing

    def unscratch(place):
        """The load is over: an effect on the scratch track goes to `track`, an instrument is refused; the scratch
        track goes either way (ops_keep.place_probed), and `track` is selected, as after any load."""
        scratch, state["scratch"] = state["scratch"], None
        try:
            if place:
                ops_keep.place_probed(ctx, scratch, track, state["before"], _safe_name(state["item"]))
            else:
                ops_keep.drop_scratch(ctx, scratch)
        finally:
            state["dest"] = track
            try:
                select(track)
            except Exception:
                pass

    def restore():
        if state["arms"] is not None:
            restore_arms(ctx, state["arms"])
        if state["view"] and state["view"] != "Session":
            try:
                ctx.app.view.focus_view(state["view"])
            except Exception:
                pass

    def result():
        restore()
        out = {"loaded": _safe_name(state["item"]), "track": _safe_name(track)}
        if slot is not None:
            out["clip"] = _safe_name(slot.clip)
        else:
            out["devices"] = [_safe_name(d) for d in track.devices]
        return out

    is_query = isinstance(item_spec, dict) and "query" in item_spec
    roots = (item_spec.get("roots") if is_query else None) or list(DEFAULT_SEARCH)

    def indexes(refresh):
        out = []
        for r in roots:
            for n, top in _root_items(b, r):
                key = r if r != "user_folders" else "user_folders:" + n
                out.append(_get_index(ctx, key, top, 200000, refresh))
        if is_query:
            item_spec["_keys"] = [ix.root for ix in out]
        return out

    def check(deadline):
        if state["phase"] == "find":
            item = None if is_query else _find_item(ctx, item_spec, deadline)
            if item is None:
                if state["search"] is None:
                    state["search"] = indexes(bool(is_query and item_spec.get("refresh")))
                for ix in state["search"]:
                    if not ix.done and not ix.step(deadline, ctx.clock):
                        return NOT_YET
                item = _find_item(ctx, item_spec, deadline)
                if item is None and is_query and item_spec.get("wait_s"):
                    # a file just copied into the User Library may not be indexed by Live yet: look again
                    if state.get("retry_at") is None:
                        state["retry_at"] = ctx.clock() + 1.0
                        state["give_up"] = ctx.clock() + float(item_spec["wait_s"])
                    if ctx.clock() < state["give_up"]:
                        if ctx.clock() >= state["retry_at"]:
                            state["search"] = indexes(True)
                            state["retry_at"] = ctx.clock() + 1.0
                        return NOT_YET
                if item is None:
                    what = ("nothing in the browser matches %r" % item_spec["query"]) if is_query else (
                        "no browser item %r" % (item_spec,))
                    raise OpError("NOT_FOUND", what)
            if not getattr(item, "is_loadable", True):
                raise OpError("BAD_ARGS", "%r can't be loaded (it is a folder?)" % _safe_name(item))
            try:
                start(item)
            except Exception:
                ops_keep.end_load(ctx, state["loading"])
                if state["scratch"] is not None:
                    unscratch(False)
                raise
        try:
            return wait()
        except Exception:
            if state["done_at"] is not None:  # it landed: what went wrong after is the whole story
                ops_keep.end_load(ctx, state["loading"])
            else:  # it may still land, as after a timeout
                stalled()
            restore()
            raise

    def wait():
        if not done():
            return NOT_YET
        # Live may arm the track as the instrument lands: give it a moment, then put the arms back
        if state["done_at"] is None:
            state["done_at"] = ctx.clock()
        restore_arms(ctx, state["arms"])
        if ctx.clock() - state["done_at"] < LOAD_ARM_SETTLE_S:
            return NOT_YET
        if state["scratch"] is not None:
            unscratch(True)
        out = result()
        ops_keep.end_load(ctx, state["loading"])  # only now: until `track` is selected again, another load waits
        return out

    def stalled():
        """The op stops before the item landed, but Live may still land it: other loads wait (ops_keep), and what
        lands after the action isn't in its record."""
        if not ops_keep.load_timed_out(ctx, state["loading"]):
            return False
        if act is not None and ctx.cache.get("undo", {}).get("open") is act:
            act["untracked"] += 1
            act["untracked_ops"].append("browser.load")
        return True

    def on_timeout():
        if state["done_at"] is not None:  # it landed, but time ran out while Live settled: the scratch track goes
            try:
                if state["scratch"] is not None:
                    unscratch(False)
            except Exception:
                pass
            ops_keep.end_load(ctx, state["loading"])
        elif stalled():  # it may still land, on whatever is selected then
            pending.hint += (" It may still load: Assist starts no other load until it does, for up to %d s."
                             % ops_keep.LOAD_GRACE_S)
            if state["scratch"] is not None:  # which stays selected
                pending.hint += (" It would land on the track %r, which Assist deletes once it does."
                                 % ops_keep.SCRATCH_NAME)
        elif act is not None and ctx.cache.get("undo", {}).get("open") is act:
            act["untracked"] += 1  # it timed out before it began: counted, as ever
            act["untracked_ops"].append("browser.load")
        restore()

    pending = Pending(check, timeout_s=timeout_s, on_timeout=on_timeout,
                      hint="nothing appeared on the track; is the plug-in installed and enabled in Live's settings?")
    return pending


def _bool(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def op_device_load(ctx, a):
    """Add a device by name (native devices through Live 12.3's insert_device, else the browser), by uri, or by
    browser query. `index` places native devices; browser loads append after the selected device."""
    track = find_track(ctx, a.get("track"))
    name = a.get("name")
    if name and not a.get("uri") and not a.get("browser_only") and hasattr(track, "insert_device"):
        if ops_keep.recording(ctx) is not None:
            ops_keep.check_replace(ctx, track, name)  # an instrument inserted replaces the track's
        before = len(track.devices)
        idx = a.get("index")
        try:
            if idx is None:
                track.insert_device(str(name), before)
            else:
                track.insert_device(str(name), int(idx))
        except Exception:
            pass
        if len(track.devices) > before:
            return {"loaded": str(name), "track": _safe_name(track), "devices": [_safe_name(d) for d in track.devices],
                    "via": "insert_device"}
    if a.get("uri"):
        item = a["uri"]
    elif name or a.get("query"):
        item = {"query": a.get("query") or name, "roots": a.get("roots"), "extensions": a.get("extensions"),
                "refresh": a.get("refresh"), "wait_s": a.get("wait_s")}
    else:
        raise OpError("BAD_ARGS", "give a device name, a browser uri or a query")
    return op_load(ctx, {"track": {"$obj": ctx.reg.ref(track)}, "item": item, "timeout_s": a.get("timeout_s", 30)})


def op_preview(ctx, a):
    b = ctx.app.browser
    if a.get("stop"):
        b.stop_preview()
        return None
    item = _find_item(ctx, a.get("item"), ctx.clock() + 0.01)
    if item is None:
        raise OpError("NOT_FOUND", "search or list the item first so its uri is known")
    b.preview_item(item)
    return None


def op_cache_clear(ctx, a):
    _indexes(ctx).clear()
    return None


OPS = {
    "browser.roots": op_roots,
    "browser.list": op_list,
    "browser.search": op_search,
    "browser.load": op_load,
    "device.load": op_device_load,
    "browser.preview": op_preview,
    "browser.cache_clear": op_cache_clear,
}
_ = _index
