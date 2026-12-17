"""Open the Audial Assist desktop app when Live starts, if the app asked for that (its "Open with Live" toggle
writes ~/.audial/live/open-app.json). Runs inside Live, so stdlib only and never raises."""
import json
import os
import re
import subprocess
import sys

FLAG_PATH = os.path.join(os.path.expanduser("~"), ".audial", "live", "open-app.json")
_BUNDLE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.-]{0,200}$")
# Non-empty once this Live has asked. Live builds the control surface again each time a set loads, but its modules stay
# loaded until Live quits, so this lasts exactly as long as Live does.
_STARTED = []


def open_app_when_live_starts(started=None, flag_path=FLAG_PATH, popen=subprocess.Popen, platform=sys.platform):
    """Open the app once per Live, at the first control surface start; not again for each set loaded, or a user who
    quit the app would see it come back. True if it started the app."""
    started = _STARTED if started is None else started
    if started:
        return False
    started.append(True)
    return open_app_if_requested(flag_path, popen, platform)


def open_app_if_requested(flag_path=FLAG_PATH, popen=subprocess.Popen, platform=sys.platform):
    """True if it started the app."""
    try:
        with open(flag_path) as f:
            cfg = json.load(f)
        if platform == "darwin":
            bundle = cfg.get("mac_bundle_id")
            if not isinstance(bundle, str) or not _BUNDLE_ID.match(bundle):
                return False
            popen(["open", "-g", "-b", bundle])
            return True
        if platform == "win32":
            exe = cfg.get("win_exe")
            if not isinstance(exe, str) or not exe.lower().endswith(".exe"):
                return False
            popen([exe])
            return True
    except Exception:
        return False
    return False
