"""duplicate_track says how the copy's devices compare, and can leave the copy silent (review runs P05a/b).

P05a duplicated a piano track to play new notes with its sound. Live listed 60 parameters on the original's Simpler and
50 on the copy's (the ten missing were filter-envelope controls, and the filter envelope was off). The run stopped there,
rightly, but the copy still had all 50 of the original's clips, so every one played twice. P05b deleted them and went
on. Live's reason for the shorter list isn't known, so a different list is reported as a difference, never as a match.
"""
from fake_live import Chain, Device, DeviceParameter, Song


def _piano(song):
    t = song.create_midi_track(-1)
    t.name = "50-Grand Piano"
    fe = [DeviceParameter(n, 0.3) for n in ("Fe Init", "Fe A Slope", "Fe Peak", "Fe D Slope", "Fe End", "Fe R Slope",
                                            "Fe Mode", "Fe Loop", "Fe Retrig", "Fe R < Vel")]
    simpler = Device("Grand Piano", "OriginalSimpler", [DeviceParameter("Fe On", 0.0), DeviceParameter("Volume", 0.7),
                                                          *fe])
    rack = Device("Channel_EQ & Stereo Field Rack", "AudioEffectGroupDevice",
                  chains=[Chain("Chain", [Device("EQ Eight", "Eq8", [DeviceParameter("1 Gain A", 0.5)]),
                                          Device("Utility", "StereoGain", [DeviceParameter("Width", 0.8)])])])
    t.devices.extend([simpler, rack, Device("Spectrum", "SpectrumAnalyzer"), Device("Kickstart 2", "PluginDevice")])
    for k in range(3):
        c = t.create_midi_clip(16.0 * k, 4.0)
        c.name = f"part {k}"
    t.clip_slots[0].create_clip(4.0)
    return t


def test_an_exact_copy_matches(tool, stack):
    t = _piano(stack.song)
    out = tool("duplicate_track", track=t.name, name="Answer")
    assert out["devices"] == {"match": True, "differences": []}
    assert out["clips_on_copy"] == 4  # three arrangement clips and one session clip, as Live copies them


def test_a_shorter_parameter_list_is_a_difference_not_a_match(tool, stack, monkeypatch):
    """P05a: dynamic controls Live doesn't list on the copy. Named, with the values both lists share compared."""
    t = _piano(stack.song)
    monkeypatch.setattr(Song, "duplicate_hides", {"Grand Piano": ("Fe Init", "Fe A Slope", "Fe Peak", "Fe D Slope",
                                                                  "Fe End", "Fe R Slope", "Fe Mode", "Fe Loop",
                                                                  "Fe Retrig", "Fe R < Vel")})
    out = tool("duplicate_track", track=t.name, name="Answer")
    d = out["devices"]
    assert d["match"] is False and len(d["differences"]) == 1
    diff = d["differences"][0]
    assert diff["device"] == "Grand Piano" and diff["parameters"] == {"original": 13, "copy": 3}
    assert diff["only_on_original"][:2] == ["Fe Init", "Fe A Slope"] and len(diff["only_on_original"]) == 10
    assert diff["values_differ"] == [] and "only_on_copy" not in diff


def test_a_value_that_differs_is_named(tool, stack, monkeypatch):
    t = _piano(stack.song)
    real = Song.duplicate_track

    def drift(self, index):
        real(self, index)
        self.tracks[index + 1].devices[1].chains[0].devices[1].parameters[1].value = 0.2  # the copy's Utility Width
    monkeypatch.setattr(Song, "duplicate_track", drift)
    out = tool("duplicate_track", track=t.name, name="Answer")
    diff = out["devices"]["differences"]
    assert out["devices"]["match"] is False
    assert diff == [{"device": "Channel_EQ & Stereo Field Rack > Chain > Utility",
                     "values_differ": [{"name": "Width", "original": 0.8, "copy": 0.2}]}]


def test_a_missing_device_is_named(tool, stack, monkeypatch):
    t = _piano(stack.song)
    real = Song.duplicate_track

    def lose(self, index):
        real(self, index)
        del self.tracks[index + 1].devices[3]
    monkeypatch.setattr(Song, "duplicate_track", lose)
    out = tool("duplicate_track", track=t.name, name="Answer")
    assert out["devices"]["match"] is False
    assert {"device": "Kickstart 2", "missing_on_copy": True} in out["devices"]["differences"]


def test_without_clips_the_copy_is_silent_and_the_original_untouched(tool, stack):
    """The safe way to play new notes with a track's sound: the copy never holds the original's clips, so stopping
    at any point leaves nothing playing twice."""
    t = _piano(stack.song)
    before = [(c.name, c.start_time) for c in t.arrangement_clips]
    out = tool("duplicate_track", track=t.name, name="Answer", clips=False)
    copy = stack.song.tracks[out["index"]]
    assert out["clips_on_copy"] == 0 and len(copy.arrangement_clips) == 0
    assert not any(s.has_clip for s in copy.clip_slots)
    assert [(c.name, c.start_time) for c in t.arrangement_clips] == before and t.clip_slots[0].has_clip
    assert [d.name for d in copy.devices] == [d.name for d in t.devices]


def test_a_copy_whose_clips_wont_go_says_so(tool, stack, monkeypatch):
    from fake_live import Track
    t = _piano(stack.song)

    def stuck(self, clip):
        raise RuntimeError("Clip can't be deleted")
    monkeypatch.setattr(Track, "delete_clip", stuck)
    err = tool.fails("duplicate_track", track=t.name, name="Answer", clips=False)
    assert "3 of the copy's clips are still on it" in err and "mute" in err
    copy = stack.song.tracks[1]
    assert copy.mute is True  # nothing plays twice while the user decides


def test_a_group_copy_mutes_every_member_whose_clips_wont_go(tool, stack, monkeypatch):
    from fake_live import Song, Track
    s = stack.song
    s.create_group_for_test(0, "G", ["midi", "midi"])
    a, b = s.tracks[1], s.tracks[2]
    a.name, b.name = "A", "B"
    a.create_midi_clip(0.0, 4.0)
    b.create_midi_clip(0.0, 4.0)
    real_dup, real_del = Song.duplicate_track, Track.delete_clip

    def dup_with_members(self, index):  # like Live: the members' copies get their clips too
        members = self._members(self.tracks[index])
        real_dup(self, index)
        at = index + 1 + len(members)
        for j, m in enumerate(members):
            mc = self.tracks[at + 1 + j]
            for clip in m.arrangement_clips:
                if not any(abs(c.start_time - clip.start_time) < 1e-9 for c in mc.arrangement_clips):
                    mc.arrangement_clips.append(clip._clone(mc, clip.start_time))

    def refuse_on_copies(self, clip):
        if self is not a and self is not b:
            raise RuntimeError("Live won't")
        return real_del(self, clip)
    monkeypatch.setattr(Song, "duplicate_track", dup_with_members)
    monkeypatch.setattr(Track, "delete_clip", refuse_on_copies)
    err = tool.fails("duplicate_track", track="G", clips=False)
    copies = s.tracks[3:]
    assert [t.name for t in copies[1:]] == ["A", "B"]
    assert all(t.mute for t in copies[1:])  # both copies, not only the first
    assert "index 4" in err and "index 5" in err
    assert not a.mute and not b.mute
