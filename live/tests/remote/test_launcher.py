"""Opening the desktop app when Live starts (only when the app asked for it)."""
import json

from audial_live.remote_script.Audial import launcher


def test_launcher_opens_bundle(tmp_path):
    flag = tmp_path / "open-app.json"
    flag.write_text(json.dumps({"mac_bundle_id": "ai.audialmusic.audialforlive"}))
    calls = []
    assert launcher.open_app_if_requested(str(flag), popen=lambda argv: calls.append(argv), platform="darwin")
    assert calls == [["open", "-g", "-b", "ai.audialmusic.audialforlive"]]


def test_launcher_windows_exe(tmp_path):
    flag = tmp_path / "open-app.json"
    flag.write_text(json.dumps({"win_exe": "C:\\Apps\\Audial Assist.exe"}))
    calls = []
    assert launcher.open_app_if_requested(str(flag), popen=lambda argv: calls.append(argv), platform="win32")
    assert calls == [["C:\\Apps\\Audial Assist.exe"]]


def test_launcher_ignores_missing_or_bad_flag(tmp_path):
    calls = []
    assert not launcher.open_app_if_requested(str(tmp_path / "none.json"), popen=calls.append, platform="darwin")
    bad = tmp_path / "bad.json"
    bad.write_text("{not json")
    assert not launcher.open_app_if_requested(str(bad), popen=calls.append, platform="darwin")
    other = tmp_path / "other.json"
    other.write_text(json.dumps({"mac_bundle_id": "x; rm -rf /"}))
    assert not launcher.open_app_if_requested(str(other), popen=calls.append, platform="darwin")

    def boom(argv):
        raise OSError("no open")

    ok = tmp_path / "ok.json"
    ok.write_text(json.dumps({"mac_bundle_id": "ai.audialmusic.audialforlive"}))
    assert not launcher.open_app_if_requested(str(ok), popen=boom, platform="darwin")
    assert calls == []


def test_opens_when_live_starts_not_on_every_set_load(tmp_path):
    # Live builds the control surface again each time a set loads. The app opens once, when Live starts: a user who
    # quit it must not see it come back when they open another set.
    flag = tmp_path / "open-app.json"
    flag.write_text(json.dumps({"mac_bundle_id": "ai.audialmusic.audialassist"}))
    calls, started = [], []
    assert launcher.open_app_when_live_starts(started, str(flag), popen=calls.append, platform="darwin")
    assert not launcher.open_app_when_live_starts(started, str(flag), popen=calls.append, platform="darwin")
    assert not launcher.open_app_when_live_starts(started, str(flag), popen=calls.append, platform="darwin")
    assert calls == [["open", "-g", "-b", "ai.audialmusic.audialassist"]]


def test_a_flag_written_after_live_started_waits_for_the_next_start(tmp_path):
    # The setting was off when Live started (the app is open, the user turns it on): loading a set doesn't open it.
    flag = tmp_path / "open-app.json"
    calls, started = [], []
    assert not launcher.open_app_when_live_starts(started, str(flag), popen=calls.append, platform="darwin")
    flag.write_text(json.dumps({"mac_bundle_id": "ai.audialmusic.audialassist"}))
    assert not launcher.open_app_when_live_starts(started, str(flag), popen=calls.append, platform="darwin")
    assert calls == []
