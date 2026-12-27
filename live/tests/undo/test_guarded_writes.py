"""Every place audial-live writes a file keeps the old version first (see undo_store)."""
import ast
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "src" / "audial_live"
SKIP = {"install.py"}  # the user's own install command
SKIP_DIRS = {"remote_script"}  # runs inside Live, not as an Assist tool; writes only its own session file

SHUTIL = {"copy", "copy2", "copyfile", "copyfileobj", "copytree", "move", "rmtree"}
OS = {"replace", "rename", "remove", "unlink", "rmdir"}
# one-argument .replace/.rename are Path's; str.replace takes two
PATH_METHODS = {"rename", "replace", "unlink", "write_text", "write_bytes"}


def _is_write(node: ast.Call) -> bool:
    f = node.func
    if isinstance(f, ast.Attribute):
        base = f.value.id if isinstance(f.value, ast.Name) else None
        if base == "sf" and f.attr == "write":
            return True
        if base == "shutil" and f.attr in SHUTIL:
            return True
        if base == "os" and f.attr in OS:
            return True
        if base == "subprocess":  # only afconvert runs today; any new command has to say where it writes
            return True
        if f.attr == "save" and node.args:
            return True
        if f.attr in PATH_METHODS and base not in ("os", "shutil"):
            if f.attr in ("rename", "replace"):
                return len(node.args) == 1 and not isinstance(node.args[0], ast.Constant)
            return True
    if isinstance(f, ast.Name) and f.id == "open":
        mode = node.args[1] if len(node.args) > 1 else next((k.value for k in node.keywords if k.arg == "mode"), None)
        return isinstance(mode, ast.Constant) and isinstance(mode.value, str) and any(c in mode.value for c in "wax")
    return False


def _keeps(node: ast.Call) -> bool:
    f = node.func
    if isinstance(f, ast.Name):
        return f.id == "keep_before_write"
    if isinstance(f, ast.Attribute):
        return f.attr == "keep_before_write" or (isinstance(f.value, ast.Name) and f.value.id == "undo_store")
    return False


def _own_calls(fn):
    """The calls in fn's own body, not in functions nested inside it."""
    stack = list(ast.iter_child_nodes(fn))
    while stack:
        n = stack.pop()
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            continue
        if isinstance(n, ast.Call):
            yield n
        stack.extend(ast.iter_child_nodes(n))


def _offenders_in(text: str, name: str = "") -> list[str]:
    lines = text.splitlines()
    tree = ast.parse(text)
    parents: dict[ast.AST, ast.AST] = {}
    for p in ast.walk(tree):
        for c in ast.iter_child_nodes(p):
            parents[c] = p
    bad = []
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and _is_write(node)):
            continue
        if lines[node.lineno - 1].rstrip().endswith("# undo: temp"):
            continue
        fn = parents.get(node)
        while fn is not None and not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
            fn = parents.get(fn)
        # only the innermost function counts: a keep in an outer or sibling function proves nothing
        kept = fn is not None and any(_keeps(c) and c.lineno < node.lineno for c in _own_calls(fn))
        if not kept:
            bad.append("%s:%d  %s" % (name, node.lineno, lines[node.lineno - 1].strip()))
    return bad


def _offenders(path: Path) -> list[str]:
    return _offenders_in(path.read_text(), str(path.relative_to(SRC)))


def test_the_guard_flags_a_write_after_a_sibling_function_kept():
    snippet = (
        "def register(mcp):\n"
        "    def tool_a(p):\n"
        "        undo_store.keep_before_write(p)\n"
        "        p.unlink()\n"
        "    def tool_b(q):\n"
        "        q.unlink()\n"
        "    def tool_c(r):\n"
        "        undo_store.keep_before_write(r)\n"
        "        r.write_text('x')\n"
    )
    bad = _offenders_in(snippet)
    assert len(bad) == 1 and ":6 " in bad[0]


def test_every_file_write_keeps_a_copy_first():
    bad = []
    for path in sorted(SRC.rglob("*.py")):
        rel = path.relative_to(SRC)
        if path.name in SKIP and len(rel.parts) == 1 or rel.parts[0] in SKIP_DIRS:
            continue
        bad += _offenders(path)
    assert not bad, "writes with no keep_before_write / undo_store before them:\n" + "\n".join(bad)
