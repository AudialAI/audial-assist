"""Truthful results: references the model writes slightly wrong still find the right thing, and a refusal or a
proposal is never reported like a write (December 20 runs P02a, P01b, P10)."""


def test_a_doubly_quoted_track_id_finds_the_track(tool, stack):
    # P02a #15: track "\"#392310\"" came back NOT_FOUND and the turn went on to clean up
    s = stack.song
    s.create_audio_track(-1).name = "Drums"
    ref = tool("get_set")["tracks"][0]["ref"]
    assert tool("get_track", track=f'"#{ref}"', include=["clips"])["name"] == "Drums"
    assert tool("get_track", track=f"'#{ref}'", include=["clips"])["name"] == "Drums"
    assert tool("get_track", track='"Drums"', include=["clips"])["name"] == "Drums"


def test_a_track_really_named_with_quotes_is_matched_exactly_first(tool, stack):
    s = stack.song
    s.create_audio_track(-1).name = "Drums"
    s.create_audio_track(-1).name = '"Drums"'
    assert tool("get_track", track='"Drums"', include=["clips"])["index"] == 1
    assert "no track named" in tool.fails("get_track", track='"Bass"')


def test_a_wav_given_as_a_preset_is_still_refused_and_says_where_samples_go(tool, stack, tmp_path):
    # P01b #8: refusing the .wav was right; the message should name the route that works (P01a: browse, then
    # load_browser_item makes a Simpler)
    from fake_live import write_wav
    stack.song.create_midi_track(-1).name = "Tuba"
    wav = write_wav(str(tmp_path / "tuba.wav"), seconds=0.5)
    err = tool.fails("load_device", track=0, preset=wav)
    assert "unsupported preset type .wav" in err
    assert "load_browser_item" in err and "import_audio" in err
    assert len(stack.song.tracks[0].devices) == 0
