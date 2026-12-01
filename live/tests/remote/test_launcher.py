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
