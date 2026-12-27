"""New group tracks. Live's API has no "group these tracks", but duplicating a group copies its tracks and a track
created strictly inside a group joins it. So: copy the smallest group, add the new tracks to the copy, remove the
copied tracks."""
from __future__ import annotations

from audial_live.client import LiveError
from audial_live.tools._common import obj


def _descendants(tracks: list[dict], gi: int) -> list[int]:
    out, frontier = [], {gi}
    for t in tracks[gi + 1:]:
        if t.get("group") in frontier:
            out.append(t["i"])
            if t["kind"] == "group":
                frontier.add(t["i"])
        else:
            break
    return out


def make_group_impl(L, name: str, tracks: list[dict], color, template, index=None) -> dict:
    from audial_live.tools.tracks import track_steps

    snap = L.call("set.snapshot", scenes=False, returns=False)
    rows = snap["tracks"]
    groups = [t for t in rows if t["kind"] == "group" and not t.get("kept")]  # not one deleted and kept for undo
    if not groups:
        raise LiveError("NOT_FOUND", "this set has no group track to copy. Select any track in Live and press "
                                     "Cmd+G (Ctrl+G on Windows) once; after that make_group can create new groups.")
    if template is not None:
        ident = template.strip() if isinstance(template, str) else None
        tpl = next((g for g in groups if g["i"] == template or g["name"] == template
                    or (ident is not None and ident == "#%s" % g.get("ref"))), None)
        if tpl is None:
            raise LiveError("NOT_FOUND", f"no group track {template!r}")
    else:  # the cheapest copy: the group with the fewest tracks inside
        tpl = min(groups, key=lambda g: (len(_descendants(rows, g["i"])), -g["i"]))
    old_kids = _descendants(rows, tpl["i"])
    specs = tracks or [{"kind": "audio", "name": "Audio"}]
    # every track's steps before anything changes in Live: one that can't be made (an MP3 that can't be placed
    # exactly) must not leave a copied group behind. Made in reverse at the top of the group, for the request's order.
    made = []
    for i in reversed(range(len(specs))):
        spec = dict(specs[i], group=obj("grp/$obj"), position="start")
        spec.pop("index", None)
        made += track_steps(L, spec, f"t{i}")
    first = {"track": tpl["i"]}
    steps = [{"id": "g", "op": "track.duplicate", "args": {**first, "name": name}}]
    res = L.batch(steps)["steps"]["g"]
    gi = res["index"]
    copy_kids = list(range(gi + 1, gi + 1 + len(old_kids)))
    copied_top = [k for k, old in zip(copy_kids, old_kids) if rows[old].get("group") == tpl["i"]]
    steps = [{"id": f"old{j}", "op": "find", "args": {"target": {"track": k}}} for j, k in enumerate(copied_top)]
    steps.append({"id": "grp", "op": "find", "args": {"target": {"track": gi}}})
    if color is not None:
        steps.append({"op": "track.set", "args": {"track": obj("grp/$obj"), "props": {"color": color}}})
    steps += made
    steps += [{"op": "track.delete", "args": {"track": obj(f"old{j}/$obj")}} for j in range(len(copied_top))]
    steps.append({"id": "info", "op": "track.info", "args": {"track": obj("grp/$obj"), "include": ["devices"]}})
    out = L.batch(steps, timeout_s=300)["steps"]
    return {"group": {"index": out["info"]["index"], "name": out["info"]["name"]},
            "tracks": [out[f"t{i}"] for i in range(len(specs))], "copied_from": tpl["name"]}
