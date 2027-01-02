"""A small fake of Live's Python object model, for testing the Remote Script and the MCP tools without Live.

It copies the behaviour we rely on and have seen in Live: a new track joins a group when inserted strictly
inside it; deleting a group deletes its children; the last track in a group can't be deleted; session clips need a
MIDI track; notes use the Live 11 API (MidiNoteSpecification, note ids).
"""
import itertools
import math
import os
import types

_ptr = itertools.count(1000)
_note_ids = itertools.count(1)


class LiveObj(object):
    __module__ = "Live.Base"
    # Like Live, each object knows its canonical_parent: what an attribute in _KIDS (a list) or _KID (one object)
    # holds gets this object as its parent when it is assigned or added.
    _KIDS = ()
    _KID = ()

    def __init__(self):
        self._live_ptr = next(_ptr)
        self.deleted = False

    def __setattr__(self, name, value):
        if name in self._KIDS and isinstance(value, list):
            value = Kids(self, value)
        elif name in self._KID and isinstance(value, LiveObj):
            value.canonical_parent = self
        object.__setattr__(self, name, value)

    def __eq__(self, other):
        return isinstance(other, LiveObj) and other._live_ptr == self._live_ptr

    def __hash__(self):
        return self._live_ptr


class Vector(list):
    """Live returns read-only vectors; a list subclass is close enough."""


class Kids(Vector):
    """A vector whose items have `owner` as their canonical_parent, however they are added."""

    def __init__(self, owner, items=()):
        Vector.__init__(self)
        self._owner = owner
        self.extend(items)

    def _own(self, x):
        if isinstance(x, LiveObj):
            x.canonical_parent = self._owner
        return x

    def append(self, x):
        Vector.append(self, self._own(x))

    def insert(self, i, x):
        Vector.insert(self, i, self._own(x))

    def extend(self, xs):
        Vector.extend(self, [self._own(x) for x in xs])

    def __setitem__(self, i, x):
        Vector.__setitem__(self, i, [self._own(y) for y in x] if isinstance(i, slice) else self._own(x))


class DeviceParameter(LiveObj):
    __module__ = "Live.DeviceParameter"

    def __init__(self, name, value=0.0, min=0.0, max=1.0, quantized=False, items=None, display=None):
        LiveObj.__init__(self)
        self.name = name
        self.original_name = name
        self.value = value
        self.min = min
        self.max = max
        self.is_quantized = quantized
        self.value_items = Vector(items or [])
        self.is_enabled = True
        self.default_value = value
        self.automation_state = 0
        self._display = display

    def str_for_value(self, v):
        if self._display:
            return self._display(v)
        if self.is_quantized and self.value_items:
            return str(self.value_items[int(round(v - self.min))])
        return "%.2f" % v

    def __str__(self):
        return self.str_for_value(self.value)


def volume_display(v):
    # Live-like curve: 0.85 = 0 dB, 1.0 = +6 dB, 0 = -inf
    if v <= 0:
        return "-inf dB"
    db = 6.0 + 40.0 * math.log10(v) if v >= 0.85 else -70.0 * (1 - v / 0.85) ** 1.6 + 6.0 + 40.0 * math.log10(0.85)
    return "%.1f dB" % db


def pan_display(v):
    n = int(round(abs(v) * 50))
    return "C" if n == 0 else ("%dL" % n if v < 0 else "%dR" % n)


class MixerDevice(LiveObj):
    __module__ = "Live.MixerDevice"
    _KIDS = ("sends",)
    _KID = ("volume", "panning", "track_activator", "cue_volume", "crossfader", "song_tempo")

    def __init__(self, n_sends=0):
        LiveObj.__init__(self)
        self.volume = DeviceParameter("Track Volume", 0.85, 0.0, 1.0, display=volume_display)
        self.panning = DeviceParameter("Track Panning", 0.0, -1.0, 1.0, display=pan_display)
        self.sends = Vector(DeviceParameter("Send %s" % chr(65 + i), 0.0, 0.0, 1.0, display=volume_display)
                            for i in range(n_sends))
        self.track_activator = DeviceParameter("Track Activator", 1.0, 0.0, 1.0, quantized=True, items=["Off", "On"])
        self.crossfade_assign = 1
        self.cue_volume = DeviceParameter("Cue Volume", 0.85, display=volume_display)
        self.crossfader = DeviceParameter("Crossfade", 0.0, -1.0, 1.0)
        self.song_tempo = DeviceParameter("Song Tempo", 120.0, 20.0, 999.0)


class Chain(LiveObj):
    __module__ = "Live.Chain"
    _KIDS = ("devices",)
    _KID = ("mixer_device",)

    def __init__(self, name, devices=None):
        LiveObj.__init__(self)
        self.name = name
        self.devices = Vector(devices or [])
        self.mixer_device = MixerDevice()
        self.mute = False
        self.solo = False

    def delete_device(self, index):
        del self.devices[index]


class DrumPad(LiveObj):
    __module__ = "Live.DrumPad"
    _KIDS = ("chains",)

    def __init__(self, note, name, chains=None):
        LiveObj.__init__(self)
        self.note = note
        self.name = name
        self.chains = Vector(chains or [])
        self.mute = False
        self.solo = False


class Device(LiveObj):
    __module__ = "Live.Device"
    _KIDS = ("parameters", "chains", "drum_pads")

    def __init__(self, name, class_name=None, params=None, chains=None, pads=None, kind=1):
        LiveObj.__init__(self)
        self.name = name
        self.class_name = class_name or name
        self.class_display_name = name
        self.type = kind  # like Live's DeviceType: 1 instrument, 2 audio effect, 4 MIDI effect
        on = DeviceParameter("Device On", 1.0, 0.0, 1.0, quantized=True, items=["Off", "On"])
        self.parameters = Vector([on] + list(params or []))
        self.chains = Vector(chains or [])
        self.drum_pads = Vector(pads or [])
        self.can_have_chains = bool(chains) or bool(pads)
        self.can_have_drum_pads = bool(pads)
        self.is_active = True
        self.calls = []  # methods below that were called, in order

    # a rack's variations, macros and drum pads, and the A/B compare slot
    def delete_selected_variation(self):
        self.calls.append("delete_selected_variation")

    def store_variation(self):
        self.calls.append("store_variation")

    def add_macro(self):
        self.calls.append("add_macro")

    def save_preset_to_compare_ab_slot(self):
        self.calls.append("save_preset_to_compare_ab_slot")

    def copy_pad(self, source, dest):
        self.calls.append("copy_pad")
        src = [p for p in self.drum_pads if p.note == source][0]
        dst = [p for p in self.drum_pads if p.note == dest][0]
        dst.chains = Vector(Chain(c.name, list(c.devices)) for c in src.chains)


class Sample(LiveObj):
    """A Simpler's sample: its slices."""
    __module__ = "Live.Sample"

    def __init__(self):
        LiveObj.__init__(self)
        self.calls = []
        self.gain = 1.0

    def insert_slice(self, t):
        self.calls.append("insert_slice")


class SimplerDevice(Device):
    __module__ = "Live.SimplerDevice"
    _KID = ("sample",)

    def __init__(self, name="Simpler", **kw):
        Device.__init__(self, name, **kw)
        self.sample = Sample()

    def crop(self):
        self.calls.append("crop")


class LooperDevice(Device):
    __module__ = "Live.LooperDevice"

    def __init__(self, name="Looper", **kw):
        Device.__init__(self, name, kind=2, **kw)

    def clear(self):
        self.calls.append("clear")

    def record(self):
        self.calls.append("record")

    def overdub(self):
        self.calls.append("overdub")

    def undo(self):
        self.calls.append("undo")

    def half_length(self):
        self.calls.append("half_length")

    def double_speed(self):
        self.calls.append("double_speed")


class PluginDevice(Device):
    """A plug-in: Live's API shows its parameters and presets, never its own state (the patch it holds), so nothing
    can rebuild one."""
    __module__ = "Live.PluginDevice"

    def __init__(self, name, state=None, **kw):
        Device.__init__(self, name, **kw)
        self.presets = Vector()
        self.selected_preset_index = 0
        self._state = state  # what only the plug-in knows


def _kind_of(name):
    return 1 if name in Browser.INSTRUMENTS + ("Drum Rack", "Wavetable") else 4 if name == "Arpeggiator" else 2


class MidiNote(object):
    def __init__(self, spec):
        self.note_id = next(_note_ids)
        for k in ("pitch", "start_time", "duration", "velocity", "mute", "probability", "velocity_deviation",
                  "release_velocity"):
            setattr(self, k, getattr(spec, k))


class MidiNoteSpecification(object):
    def __init__(self, pitch, start_time, duration, velocity=100, mute=False, probability=1.0, velocity_deviation=0.0,
                 release_velocity=64.0):
        self.pitch, self.start_time, self.duration, self.velocity = pitch, start_time, duration, velocity
        self.mute, self.probability = mute, probability
        self.velocity_deviation, self.release_velocity = velocity_deviation, release_velocity


class Clip(LiveObj):
    __module__ = "Live.Clip"

    def __init__(self, parent, midi=True, length=4.0, start_time=0.0, arrangement=False, file_path=None, seconds=None,
                 sample_rate=44100, tempo=120.0):
        LiveObj.__init__(self)
        self.canonical_parent = parent
        self.is_midi_clip = midi
        self.is_audio_clip = not midi
        self.is_arrangement_clip = arrangement
        self.name = ""
        self.color = 0xFF0000
        self.looping = midi
        self.start_marker = 0.0
        self.loop_start = 0.0
        self.start_time = start_time
        self.signature_numerator, self.signature_denominator = 4, 4
        self.is_playing = self.is_recording = self.is_triggered = False
        self.muted = False
        self.launch_mode = 0
        self.launch_quantization = 0
        self.legato = False
        self.velocity_amount = 0.0
        self.has_envelopes = False
        self._envelopes = {}  # parameter ptr -> Envelope
        self._notes = []
        self.file_path = file_path
        self.sample_rate = sample_rate
        self.sample_length = int((seconds or 0) * sample_rate)
        self.gain = 0.5
        self.pitch_coarse = 0
        self.pitch_fine = 0.0
        self.warp_mode = 0
        self._tempo = tempo
        if midi:
            self.warping = False
            self._end = float(length)
        else:
            self.warping = True  # Live auto-warps, rounding up to whole bars
            beats = (seconds or 0) * tempo / 60.0
            self._end = math.ceil(beats / 4.0) * 4.0 if beats else float(length)
        self.end_marker = self._end
        self.loop_end = self._end
        self._ready = True

    @property
    def warping(self):
        return self._warping

    @warping.setter
    def warping(self, v):
        self._warping = bool(v)
        if not self.is_midi_clip and not v and self.__dict__.get("_ready"):
            # unwarped: markers become seconds; Live keeps the old end marker, and (P06a, P06b) an arrangement
            # clip's length follows its markers again
            self._arrangement_end = None
            self.looping = False

    # Like Live (P06a): after a change to its markers, loop or warping, a clip can report its old length and end
    # for a while. settle_ticks = how many ticks (0 = at once; float("inf") = never: a permanent mismatch).
    settle_ticks = 0
    _stale = None  # (length, end_time, tick it settles at) while Live still reports the old values

    _SETTLING = ("end_marker", "loop_end", "start_marker", "loop_start", "warping", "looping")

    # Like Live while it analyses a file that has no .asd yet: a clip made from it comes in off (muted), and a copy in
    # the arrangement reports off for a while, then on. analysing_ticks = how long the copy reads off (0 = never off).
    analysing_ticks = 0
    _off_until = None

    def __getattribute__(self, key):
        if key == "muted":
            until = object.__getattribute__(self, "_off_until")
            if until is not None:
                song = object.__getattribute__(self, "_song")()
                if song is None or song._ticks < until:
                    return True
                object.__setattr__(self, "_off_until", None)
        return object.__getattribute__(self, key)

    def __setattr__(self, key, value):
        if key in Clip._SETTLING and self.__dict__.get("_ready") and Clip.settle_ticks:
            song = self._song()
            if song is not None and self._stale is None:
                object.__setattr__(self, "_stale", (self.length, self.end_time, song._ticks + Clip.settle_ticks))
        object.__setattr__(self, key, value)

    def _song(self):
        p = self.canonical_parent
        if isinstance(p, ClipSlot):
            p = p.canonical_parent
        return getattr(p, "song", None)

    def _settled(self):
        st = self._stale
        if st is None:
            return True
        song = self._song()
        if song is not None and song._ticks >= st[2]:
            object.__setattr__(self, "_stale", None)
            return True
        return False

    @property
    def length(self):
        if not self._settled():
            return self._stale[0]
        return self._length()

    def _length(self):
        if self.is_audio_clip and not self.warping:
            return (self.end_marker - self.start_marker) * self._tempo / 60.0
        return self.loop_end - self.loop_start if self.looping else self.end_marker - self.start_marker

    @property
    def end_time(self):
        if not self._settled():
            return self._stale[1]
        if self._arrangement_end is not None:  # a looping clip drawn out in the arrangement (its loop repeats)
            return self._arrangement_end
        return self.start_time + self.length

    _arrangement_end = None

    def _units_per_beat(self):
        """Clip marker units per song beat: seconds for an unwarped audio clip, beats otherwise."""
        return 60.0 / self._tempo if self.is_audio_clip and not self.warping else 1.0

    def _trim_end(self, at):
        """Like Live when something lands on its tail: the clip now stops at song beat `at` (a looping one keeps its
        loop and stops sooner)."""
        if self._arrangement_end is not None or self.looping:
            self._arrangement_end = at
            return
        cut = (self.end_time - at) * self._units_per_beat()
        self.end_marker -= cut
        if not self.looping:
            self.loop_end -= cut

    def _trim_start(self, at):
        """Like Live when something lands on its head: the clip now starts at song beat `at`, later in its audio."""
        end = self.end_time
        cut = (at - self.start_time) * self._units_per_beat()
        self.start_time = at
        self.start_marker += cut
        if self.looping:
            self._arrangement_end = end
        else:
            self.loop_start += cut

    def _clone(self, parent, start_time):
        """A copy of this clip in `parent`'s arrangement at `start_time` (duplicate_clip_to_arrangement)."""
        c = Clip.__new__(Clip)
        c.__dict__.update(self.__dict__)
        LiveObj.__init__(c)
        object.__setattr__(c, "_stale", None)
        c.canonical_parent = parent
        c.is_arrangement_clip = True
        c.start_time = float(start_time)
        c._arrangement_end = None
        c.is_playing = c.is_triggered = False
        c._notes = [_copy_note(n) for n in self._notes]
        c._envelopes = dict(self._envelopes)
        if self._warp_markers is not None:
            c._warp_markers = list(self._warp_markers)
        song = parent.song if hasattr(parent, "song") else None
        object.__setattr__(c, "_off_until", song._ticks + Clip.analysing_ticks
                           if Clip.analysing_ticks and song is not None else None)
        return c

    @property
    def warp_markers(self):
        """Like Live: audio clips only; beat_time in clip beats, sample_time in seconds of the file. A warped clip that
        nobody warped by hand has a marker at the start and one 1/32 beat later (as Live 12 shows them). After real
        markers are added, Live lists its "shadow" marker 1/32 beat after the last one (it can't be deleted)."""
        if self.is_midi_clip:
            raise AttributeError("warp_markers")
        pts = list(self._real_markers())
        if len(pts) > 1:
            (b0, t0), (b1, t1) = pts[-2], pts[-1]
            slope = (t1 - t0) / (b1 - b0)
        else:
            slope = 60.0 / self._tempo
        last_b, last_t = pts[-1]
        pts.append((last_b + 0.03125, last_t + 0.03125 * slope))
        return Vector(types.SimpleNamespace(beat_time=float(b), sample_time=float(t)) for b, t in pts)

    _warp_markers = None  # real markers, [(beat, seconds)]; None = Live's initial single marker at the start
    marker_at_end = "taken"  # a marker exactly at the file's end: "taken", or "refused" (Live's rule is unknown)
    add_marker_takes = "dict"  # what add_warp_marker accepts: "dict", "object" or "nothing" (a Live that refuses)

    def _real_markers(self):
        return self._warp_markers if self._warp_markers is not None else [(0.0, 0.0)]

    def add_warp_marker(self, wm):
        if self.is_midi_clip or not self.warping:
            raise RuntimeError("Warp markers need a warped audio clip")
        if self.add_marker_takes == "nothing":
            return
        if isinstance(wm, dict):
            if self.add_marker_takes != "dict":
                raise TypeError("expected a WarpMarker")
            b, t = wm["beat_time"], wm.get("sample_time")
        else:
            b, t = wm.beat_time, wm.sample_time
        pts = [m for m in self._real_markers() if abs(m[0] - b) > 1e-9]
        if t is None:
            t = self.beat_to_sample_time(b) / self.sample_rate
        if self.sample_length:  # like Live (P04): a marker past the file's last sample isn't added
            end = self.sample_length / float(self.sample_rate)
            if t > end + 1e-9 or (Clip.marker_at_end == "refused" and t >= end - 1e-9):
                raise RuntimeError("Invalid warp marker position")
        pts.append((float(b), float(t)))
        self._warp_markers = sorted(pts)

    def remove_warp_marker(self, beat):
        pts = list(self._real_markers())
        hit = [m for m in pts if abs(m[0] - beat) < 1e-9]
        if not hit:
            if abs(self.warp_markers[-1].beat_time - beat) < 1e-9:
                raise RuntimeError("The shadow marker can't be deleted.")
            raise RuntimeError("No warp marker at %s" % beat)
        if len(pts) == 1:
            raise RuntimeError("The last warp marker can't be deleted.")
        pts.remove(hit[0])
        self._warp_markers = pts

    @property
    def gain_display_string(self):
        return volume_display(self.gain * 1.0)

    # notes (Live 11 API)
    def add_new_notes(self, specs):
        ids = []
        for s in specs:
            n = MidiNote(s)
            self._notes.append(n)
            ids.append(n.note_id)
        return ids

    def get_notes_extended(self, from_pitch, pitch_span, from_time, time_span):
        return Vector(n for n in self._notes if from_pitch <= n.pitch < from_pitch + pitch_span
                      and from_time <= n.start_time < from_time + time_span)

    def remove_notes_extended(self, from_pitch, pitch_span, from_time, time_span):
        gone = set(id(n) for n in self.get_notes_extended(from_pitch, pitch_span, from_time, time_span))
        self._notes = [n for n in self._notes if id(n) not in gone]

    def remove_notes_by_id(self, ids):
        ids = set(ids)
        self._notes = [n for n in self._notes if n.note_id not in ids]

    def get_notes_by_id(self, ids):
        ids = set(ids)
        return Vector(_copy_note(n) for n in self._notes if n.note_id in ids)

    def apply_note_modifications(self, vec):
        by_id = {n.note_id: n for n in vec}
        self._notes = [by_id.get(n.note_id, n) for n in self._notes]

    def fire(self):
        self.is_playing = True

    def stop(self):
        self.is_playing = False

    # automation envelopes (Live 11 API)
    def automation_envelope(self, p):
        return self._envelopes.get(p._live_ptr)

    def create_automation_envelope(self, p):
        env = self._envelopes[p._live_ptr] = Envelope()
        self.has_envelopes = True
        return env

    def clear_envelope(self, p):
        self._envelopes.pop(p._live_ptr, None)
        self.has_envelopes = bool(self._envelopes)

    def clear_all_envelopes(self):
        self._envelopes = {}
        self.has_envelopes = False

    def crop(self):
        """Like Live for a MIDI clip: only its loop is left (Live writes a new file for an audio clip)."""
        a, b = self.loop_start, self.loop_end
        self._notes = [n for n in self._notes if a <= n.start_time < b]
        self.start_marker, self.end_marker = a, b

    def duplicate_loop(self):
        """Like Live: the loop twice as long, its notes (and envelopes) copied into the second half."""
        a, b = self.loop_start, self.loop_end
        for n in [n for n in self._notes if a <= n.start_time < b]:
            c = _copy_note(n)
            c.start_time += b - a
            self._notes.append(c)
        self.loop_end = self.end_marker = b + (b - a)

    def beat_to_sample_time(self, beat):
        return (beat - self.start_marker) * 60.0 / self._tempo * self.sample_rate + self._file_offset

    def sample_to_beat_time(self, sample):
        return (sample - self._file_offset) / self.sample_rate * self._tempo / 60.0 + self.start_marker

    _file_offset = 0.0


class Envelope(object):
    def __init__(self):
        self.steps = []

    def insert_step(self, t, length, value):
        self.steps.append((t, length, value))

    def value_at_time(self, t):
        hit = [v for s, n, v in self.steps if s <= t < s + n]
        return hit[-1] if hit else 0.0


def _copy_note(n):
    c = MidiNote.__new__(MidiNote)
    c.__dict__.update(n.__dict__)
    return c


class ClipSlot(LiveObj):
    __module__ = "Live.ClipSlot"

    def __init__(self, track):
        LiveObj.__init__(self)
        self.canonical_parent = track
        self.clip = None
        self.is_playing = False
        self.has_stop_button = True

    @property
    def has_clip(self):
        return self.clip is not None

    def create_clip(self, length):
        if not self.canonical_parent.has_midi_input:
            raise RuntimeError("Clips can only be created on MIDI tracks")
        if self.clip is not None:
            raise RuntimeError("Clip slot is not empty")
        self.clip = Clip(self, True, length)

    def create_audio_clip(self, path):
        if self.canonical_parent.has_midi_input:
            raise RuntimeError("audio clips need an audio track")
        self.clip = Clip(self, False, file_path=path, seconds=_fake_seconds(path), tempo=self.canonical_parent.song.tempo)
        self.clip.looping = True  # like Live: an imported (auto-warped) clip loops
        if Clip.analysing_ticks:
            self.clip.muted = True  # like Live: a file it hasn't analysed yet comes in off

    def delete_clip(self):
        self.clip = None

    def duplicate_clip_to(self, other):
        c = Clip(other, self.clip.is_midi_clip, self.clip.length)
        c.name = self.clip.name
        c._notes = [_copy_note(n) for n in self.clip._notes]
        other.clip = c

    def fire(self):
        if self.clip:
            self.clip.fire()

    def stop(self):
        if self.clip:
            self.clip.stop()


def _fake_seconds(path):
    try:
        import soundfile as sf
        info = sf.info(path)
        return info.frames / float(info.samplerate)
    except Exception:
        return 2.0


class RoutingType(LiveObj):
    __module__ = "Live.Track"

    def __init__(self, display_name):
        LiveObj.__init__(self)
        self.display_name = display_name


class TrackView(LiveObj):
    __module__ = "Live.Track"

    def __init__(self):
        LiveObj.__init__(self)
        self.selected_device = None
        self.is_collapsed = False


class Track(LiveObj):
    __module__ = "Live.Track"
    _KIDS = ("devices",)
    _KID = ("mixer_device",)

    def __init__(self, song, kind="midi", name=None):
        LiveObj.__init__(self)
        self.song = song
        self.kind = kind
        self.name = name or ("%d-%s" % (len(song.tracks) + 1, "MIDI" if kind == "midi" else "Audio"))
        self.color = 0x00FF00
        self.mute = self.solo = self.arm = False
        self.group_track = None
        self.fold_state = 0
        self.devices = Vector()
        self.clip_slots = Vector(ClipSlot(self) for _ in song.scenes)
        self.arrangement_clips = Vector()
        self.mixer_device = MixerDevice(len(song.return_tracks))
        self.current_monitoring_state = 1
        self.view = TrackView()
        self._ins = {}
        self._in_type = self.available_input_routing_types[0]
        self._refresh_input_channels()
        self.available_output_routing_types = Vector(RoutingType(n) for n in ("Main", "Sends Only"))
        self.output_routing_type = self.available_output_routing_types[0]
        self.available_output_routing_channels = Vector(RoutingType(n) for n in ("1/2",))
        self.output_routing_channel = self.available_output_routing_channels[0]
        self.output_meter_left = self.output_meter_right = 0.0
        self.back_to_arranger = False
        self.data = {}

    def get_data(self, key, default):
        return self.data.get(key, default)

    def set_data(self, key, value):
        self.data[key] = value

    @property
    def input_routing_type(self):
        return self._in_type

    @input_routing_type.setter
    def input_routing_type(self, rt):
        """Like Live, the channel list for a new input type appears on Live's next tick (with defer_routing)."""
        self._in_type = rt
        if self.song.defer_routing:
            self.song._later.append(self._refresh_input_channels)
        else:
            self._refresh_input_channels()

    def _refresh_input_channels(self):
        n = self._in_type.display_name
        if n.startswith("Ext") or n == "All Ins":
            names = ("1/2", "1", "2")
        elif n in ("Resampling", "No Input"):
            names = ()
        else:
            names = ("Pre FX", "Post FX", "Post Mixer")
        self.available_input_routing_channels = Vector(RoutingType(x) for x in names)
        self.input_routing_channel = self.available_input_routing_channels[0] if names else RoutingType("")

    @property
    def available_input_routing_types(self):
        """Like Live: audio tracks can take input from other tracks (by name) as well as Ext. In / Resampling."""
        if self.kind == "audio":
            names = ["Ext. In", "Resampling"] + [t.name for t in self.song.tracks if t is not self] + ["No Input"]
        else:
            names = ["All Ins", "No Input"]
        return Vector(self._ins.setdefault(n, RoutingType(n)) for n in names)

    @property
    def is_foldable(self):
        return self.kind == "group"

    @property
    def is_grouped(self):
        return self.group_track is not None

    @property
    def has_midi_input(self):
        return self.kind == "midi"

    @property
    def has_audio_input(self):
        return self.kind == "audio"

    @property
    def can_be_armed(self):
        return self.kind in ("audio", "midi")

    @property
    def is_visible(self):
        g = self.group_track
        while g is not None:
            if g.fold_state:
                return False
            g = g.group_track
        return True

    def create_audio_clip(self, path, position):
        """Like Live (P04): the new clip comes in warped and looped at the length Live's auto-warp gives it (here
        the file at the set tempo, rounded up to whole bars), and that footprint overwrites what it lands on, at
        once. Its arrangement length stays put when its markers change later; unwarping it frees it."""
        if self.kind != "audio":
            raise RuntimeError("audio clips need an audio track")
        c = Clip(self, False, start_time=position, arrangement=True, file_path=path, seconds=_fake_seconds(path),
                 tempo=self.song.tempo)
        c.looping = True
        c._arrangement_end = position + c._end
        self._overwrite(position, c._arrangement_end)
        self.arrangement_clips.append(c)
        self.arrangement_clips.sort(key=lambda x: x.start_time)
        return c

    def _overwrite(self, a, b):
        """Like Live, what lies under beats [a, b) goes: a clip wholly inside is deleted, one over an edge keeps the
        part outside, and one spanning the range is split in two."""
        for old in list(self.arrangement_clips):
            s, e = old.start_time, old.end_time
            if s >= b - 1e-9 or e <= a + 1e-9:
                continue
            if s >= a - 1e-9 and e <= b + 1e-9:
                self.arrangement_clips.remove(old)
            elif s < a and e > b:
                right = old._clone(self, s)
                right._arrangement_end = old._arrangement_end
                right._trim_start(b)
                old._trim_end(a)
                self.arrangement_clips.append(right)
            elif s < a:
                old._trim_end(a)
            else:
                old._trim_start(b)
        self.arrangement_clips.sort(key=lambda x: x.start_time)

    def create_midi_clip(self, start, length):
        if self.kind != "midi":
            raise RuntimeError("MIDI clips need a MIDI track")
        c = Clip(self, True, length, start_time=start, arrangement=True)
        self._overwrite(start, start + length)  # like Live: it trims or removes what it covers
        self.arrangement_clips.append(c)
        self.arrangement_clips.sort(key=lambda x: x.start_time)
        return c

    def delete_clip(self, clip):
        self.arrangement_clips.remove(clip)

    def duplicate_clip_to_arrangement(self, clip, t):
        """Like Live (P06b), an exact copy (markers, warp, loop, gain, mute) one clip-length long, which overwrites
        what it lands on."""
        c = clip._clone(self, t)
        self._overwrite(t, t + clip.length)
        self.arrangement_clips.append(c)
        self.arrangement_clips.sort(key=lambda x: x.start_time)
        return c

    NATIVE = ("Operator", "Drift", "Reverb", "EQ Eight", "Arpeggiator", "Drum Rack", "Auto Filter", "Compressor",
              "Simpler", "Wavetable", "Utility", "Delay")

    def insert_device(self, name, index=-1):
        if name not in self.NATIVE:
            raise RuntimeError("Unknown device name: %s" % name)  # like Live: native devices only
        d = Device(name, kind=_kind_of(name))
        if index < 0:
            self.devices.append(d)
        else:
            self.devices.insert(index, d)
        return d

    def delete_device(self, index):
        del self.devices[index]

    def stop_all_clips(self):
        for s in self.clip_slots:
            s.stop()


class Scene(LiveObj):
    __module__ = "Live.Scene"

    def __init__(self, name=""):
        LiveObj.__init__(self)
        self.name = name
        self.tempo = -1.0
        self.color = 0
        self.is_triggered = False

    def fire(self):
        self.is_triggered = True


class CuePoint(LiveObj):
    __module__ = "Live.CuePoint"

    def __init__(self, name, time):
        LiveObj.__init__(self)
        self.name, self.time = name, time


class SongView(LiveObj):
    __module__ = "Live.Song"

    def __init__(self, song):
        LiveObj.__init__(self)
        self._song = song
        self._selected = None
        self.selected_scene = None
        self.highlighted_clip_slot = None
        self.detail_clip = None
        self.follow_song = False
        self.draw_mode = False

    @property
    def selected_track(self):
        return self._selected

    @selected_track.setter
    def selected_track(self, t):
        if t is not None and not t.is_visible:
            raise RuntimeError("The given Track is invisible")
        self._selected = t


def _copy_param(p):
    q = DeviceParameter(p.name, p.value, p.min, p.max, p.is_quantized, list(p.value_items), p._display)
    q.original_name, q.default_value, q.is_enabled = p.original_name, p.default_value, p.is_enabled
    return q


def _copy_device(d, hides):
    """A device as Live's duplicate_track copies it: same class, chains and parameter values, less any parameters
    `hides` names for it (Song.duplicate_hides: P05a's copy listed ten fewer)."""
    c = Device.__new__(Device)
    LiveObj.__init__(c)
    c.name, c.class_name, c.class_display_name, c.type = d.name, d.class_name, d.class_display_name, d.type
    gone = set(hides.get(d.name, ()))
    c.parameters = Vector(_copy_param(p) for p in d.parameters if p.name not in gone)
    c.chains = Vector()
    for ch in d.chains:
        nc = Chain(ch.name, [_copy_device(x, hides) for x in ch.devices])
        nc.mute, nc.solo = ch.mute, ch.solo
        c.chains.append(nc)
    c.drum_pads = Vector(d.drum_pads)
    c.can_have_chains, c.can_have_drum_pads, c.is_active = d.can_have_chains, d.can_have_drum_pads, d.is_active
    return c


class Groove(LiveObj):
    __module__ = "Live.Groove"

    def __init__(self, name):
        LiveObj.__init__(self)
        self.name = name
        self.base = 1
        self.timing_amount = self.velocity_amount = self.random_amount = self.quantization_amount = 0.0


class GroovePool(LiveObj):
    __module__ = "Live.GroovePool"
    _KIDS = ("grooves",)

    def __init__(self):
        LiveObj.__init__(self)
        self.grooves = Vector([Groove("Swing 16-55")])


class Song(LiveObj):
    __module__ = "Live.Song"
    _KIDS = ("scenes", "cue_points")
    _KID = ("groove_pool",)
    zoom_snap = True  # see set_or_delete_cue
    _app = None
    duplicate_hides: dict = {}  # device name → parameter names Live doesn't list on a duplicated track's copy

    def __init__(self, n_scenes=8):
        LiveObj.__init__(self)
        self.tempo = 120.0
        self.signature_numerator, self.signature_denominator = 4, 4
        self.scenes = Vector(Scene() for _ in range(n_scenes))
        self.return_tracks = Vector()
        self.tracks = Vector()
        self.master_track = Track(self, "master", "Master")
        self.view = SongView(self)
        self.view.selected_scene = self.scenes[0]
        self.cue_points = Vector()
        self.is_playing = False
        self._time = 0.0
        self._jump = None
        self._later = []
        self.loop = False
        self.loop_start = 0.0
        self.loop_length = 16.0
        self.metronome = False
        self.record_mode = False
        self.session_record = False
        self.arrangement_overdub = False
        self.punch_in = self.punch_out = False
        self.exclusive_arm = True  # Live's Exclusive Arm preference (on by default); the API can't change it
        self.song_length = 0.0
        self.is_counting_in = False
        self.can_undo = self.can_redo = False
        self.root_note = 0
        self.scale_name = "Major"
        self.clip_trigger_quantization = 4
        self.undo_count = 0
        self.file_path = ""
        self.name = ""
        self.undo_log = []  # "begin" / "end" / "undo", in call order
        self._undo_open = None  # song state when the open undo group began
        self._undo_groups = []
        self.data = {}
        self.groove_pool = GroovePool()

    def move_device(self, device, target, position):
        """Like Live: the same device, moved onto another track or chain (or along its own) at `position`."""
        device.canonical_parent.devices.remove(device)
        target.devices.insert(min(position, len(target.devices)), device)
        return position

    # tracks
    def _insert(self, index, kind):
        n = len(self.tracks)
        if index == -1:
            index = n
        if not 0 <= index <= n:
            raise IndexError("index out of range")
        t = Track(self, kind)
        below = self.tracks[index] if index < n else None
        if below is not None and below.group_track is not None:
            t.group_track = below.group_track
        self.tracks.insert(index, t)
        return t

    def create_midi_track(self, index=-1):
        return self._insert(index, "midi")

    def create_audio_track(self, index=-1):
        return self._insert(index, "audio")

    def create_group_for_test(self, index, name, kids=()):
        g = Track(self, "group", name)
        self.tracks.insert(index, g)
        for j, kind in enumerate(kids):
            t = Track(self, kind)
            t.group_track = g
            self.tracks.insert(index + 1 + j, t)
        return g

    def create_return_track(self):
        t = Track(self, "return", "%s-Return" % chr(65 + len(self.return_tracks)))
        self.return_tracks.append(t)
        for tr in self.tracks:
            tr.mixer_device.sends.append(DeviceParameter("Send", 0.0, display=volume_display))
        return t

    def _members(self, g):
        return [t for t in self.tracks if _under(t, g)]

    def delete_track(self, index):
        t = self.tracks[index]
        g = t.group_track
        if g is not None and len([x for x in self.tracks if x.group_track is g]) == 1:
            raise RuntimeError("Couldn't delete track")
        for m in self._members(t):
            self.tracks.remove(m)
            m.deleted = True
        self.tracks.remove(t)
        t.deleted = True

    def delete_return_track(self, index):
        del self.return_tracks[index]

    def duplicate_track(self, index):
        t = self.tracks[index]
        members = self._members(t)
        at = index + 1 + len(members)
        c = Track(self, t.kind, t.name)
        c.group_track = t.group_track
        c.devices = Vector(_copy_device(d, self.duplicate_hides) for d in t.devices)
        c.mute = t.mute
        for k, slot in enumerate(t.clip_slots):  # Live copies the clips too (P05a: all 50)
            if slot.has_clip and k < len(c.clip_slots):
                sc = slot.clip._clone(c.clip_slots[k], 0.0)
                sc.is_arrangement_clip = False
                c.clip_slots[k].clip = sc
        for clip in t.arrangement_clips:
            c.arrangement_clips.append(clip._clone(c, clip.start_time))
        self.tracks.insert(at, c)
        for j, m in enumerate(members):
            mc = Track(self, m.kind, m.name)
            mc.group_track = c if m.group_track is t else m.group_track
            self.tracks.insert(at + 1 + j, mc)

    # scenes
    def create_scene(self, index=-1):
        s = Scene()
        if index == -1:
            self.scenes.append(s)
        else:
            self.scenes.insert(index, s)
        for t in self.tracks:
            t.clip_slots.insert(len(t.clip_slots) if index == -1 else index, ClipSlot(t))
        return s

    def delete_scene(self, index):
        del self.scenes[index]
        for t in self.tracks:
            del t.clip_slots[index]

    def duplicate_scene(self, index):
        self.create_scene(index + 1)

    # transport
    def start_playing(self):
        self.is_playing = True

    defer_jumps = False  # like Live: a new song position only takes effect on Live's next tick
    defer_routing = False  # like Live: a new input type's channel list appears on Live's next tick

    @property
    def current_song_time(self):
        return self._time

    @current_song_time.setter
    def current_song_time(self, v):
        if self.defer_jumps:
            self._jump = float(v)
        else:
            self._time = float(v)

    _ticks = 0

    def _tick(self):
        self._ticks += 1
        if self._jump is not None:
            self._time, self._jump = self._jump, None
        later, self._later = self._later, []
        for fn in later:
            fn()

    def continue_playing(self):
        self.is_playing = True

    def stop_playing(self):
        was = self.is_playing
        self.is_playing = False
        if was and self.record_mode and self.punch_in:
            self._record_takes()

    record_dir = None

    def _record_takes(self):
        """Armed audio tracks get a take covering the punch range: a 440 Hz tone for Resampling, 220 Hz otherwise.

        Like Live, a track recording another track's output records silence while it is muted by someone's solo."""
        secs = self.loop_length * 60.0 / self.tempo
        any_solo = any(t.solo for t in list(self.tracks) + list(self.return_tracks))
        a, b = self.loop_start, self.loop_start + self.loop_length
        for t in self.tracks:
            # armed MIDI tracks, and the selected one (Live's auto-arm), record too: an empty take over the range
            if t.kind == "midi" and (t.arm or self.view.selected_track is t):
                for old in list(t.arrangement_clips):
                    if old.start_time < b and old.end_time > a:
                        t.arrangement_clips.remove(old)
                take = Clip(t, True, b - a, start_time=a, arrangement=True)
                take.name = "recorded"
                t.arrangement_clips.append(take)
        for t in self.tracks:
            if t.kind != "audio" or not t.arm:
                continue
            resampling = t.input_routing_type.display_name == "Resampling"
            freq = 440.0 if resampling else 220.0
            if not resampling and any_solo and not t.solo:
                freq = 0.0
            path = os.path.join(self.record_dir or "/tmp", "take-%d.wav" % t._live_ptr)
            write_wav(path, seconds=secs + 0.5, sr=48000, freq=freq)  # a little extra, as Live keeps recording
            c = Clip(t, False, start_time=self.loop_start, arrangement=True, file_path=path, seconds=secs,
                     sample_rate=48000, tempo=self.tempo)
            t.arrangement_clips.append(c)

    def stop_all_clips(self, quantized=1):
        for t in self.tracks:
            t.stop_all_clips()

    # Live's undo groups as measured on 12.4: a group stays open across ticks, an inner begin is ignored, and any
    # end closes the group. undo() puts back the tempo and the track list as they were when the group began.
    def _undo_state(self):
        return self.tempo, list(self.tracks)

    def undo(self):
        self.undo_count -= 1
        self.undo_log.append("undo")
        if self._undo_groups:
            self.tempo, tracks = self._undo_groups.pop()
            self.tracks[:] = tracks

    def redo(self):
        self.undo_count += 1
        self.undo_log.append("redo")

    def begin_undo_step(self):
        self.undo_log.append("begin")
        if self._undo_open is None:
            self._undo_open = self._undo_state()

    def end_undo_step(self):
        self.undo_log.append("end")
        if self._undo_open is not None:
            self._undo_groups.append(self._undo_open)
            self._undo_open = None
            self.undo_count += 1  # one more step in Live's undo history

    def get_data(self, key, default):
        return self.data.get(key, default)

    def set_data(self, key, value):
        self.data[key] = value

    def tap_tempo(self):
        pass

    def set_or_delete_cue(self):
        """Like Live: the locator at the playhead goes, or a new one comes on the Arrangement's grid line nearest the
        playhead (zoom_snap on: 4 beats apart at the starting zoom, half as far with each step in, exact from 30 in;
        at that line, one already there goes instead)."""
        t = self._time
        hit = [c for c in self.cue_points if abs(c.time - t) < 1e-9]
        if not hit and Song.zoom_snap and self._app is not None and self._app.view.zoom < 30:
            grid = 4.0 / 2 ** self._app.view.zoom
            t = round(t / grid) * grid
            hit = [c for c in self.cue_points if abs(c.time - t) < 1e-9]
        if hit:
            self.cue_points.remove(hit[0])
        else:
            self.cue_points.append(CuePoint("", t))
            self.cue_points.sort(key=lambda c: c.time)


def _under(t, g):
    p = t.group_track
    while p is not None:
        if p is g:
            return True
        p = p.group_track
    return False


class BrowserItem(LiveObj):
    __module__ = "Live.Browser"

    def __init__(self, name, children=(), loadable=None, device=False, kind=None, uri=None):
        LiveObj.__init__(self)
        self.name = name
        self.children = Vector(children)
        self.is_folder = bool(children) and loadable is None
        self.is_loadable = bool(loadable) if loadable is not None else not children
        self.is_device = device
        self.kind = kind  # "device" | "sample" | "preset"
        self.uri = uri or ("query:fake#%s" % name.replace(" ", ":"))
        self.source = "fake"


class Browser(LiveObj):
    __module__ = "Live.Browser"

    def __init__(self, app):
        LiveObj.__init__(self)
        self._app = app
        self.instruments = BrowserItem("Instruments", [
            BrowserItem("Operator", loadable=True, device=True, kind="device"),
            BrowserItem("Drift", loadable=True, device=True, kind="device"),
        ])
        self.audio_effects = BrowserItem("Audio Effects", [
            BrowserItem("Reverb", loadable=True, device=True, kind="device"),
            BrowserItem("EQ Eight", loadable=True, device=True, kind="device"),
        ])
        self.midi_effects = BrowserItem("MIDI Effects", [BrowserItem("Arpeggiator", loadable=True, device=True, kind="device")])
        self.plugins = BrowserItem("Plug-Ins", [BrowserItem("VST3", [
            BrowserItem("Vital", loadable=True, device=True, kind="device"),
            BrowserItem("Serum 2", loadable=True, device=True, kind="device"),
            BrowserItem("Pro-Q 3", loadable=True, device=True, kind="device"),  # an audio effect
        ])])
        self.user_library = BrowserItem("User Library", [
            BrowserItem("Presets", [BrowserItem("Instruments", [BrowserItem("Audial Tests", [
                BrowserItem("R01 Synth pluck - Vital.vstpreset", kind="preset"),
                BrowserItem("Broken.vstpreset", kind="nothing"),
            ])])]),
            BrowserItem("Samples", [BrowserItem("kick.wav", kind="sample")]),
            BrowserItem("Stuck", [BrowserItem("Stuck Synth.adg", kind="arms_only")]),
        ])
        self.sounds = BrowserItem("Sounds", [])
        self.drums = BrowserItem("Drums", [])
        self.samples = BrowserItem("Samples", [])
        self.packs = BrowserItem("Packs", [])
        self.current_project = BrowserItem("Current Project", [])
        self.user_folders = Vector()
        self.previewing = None
        self.hotswap_target = None

    INSTRUMENTS = ("Operator", "Drift", "Vital", "Serum 2", "Simpler")
    arm_on_load = True  # like Live 12 (P01a, P10, P25): see _instrument

    def load_item(self, item):
        song = self._app.song
        t = song.view.selected_track
        if item.kind == "sample":
            if self._app.view.focused_document_view == "Session":
                slot = song.view.highlighted_clip_slot
                slot.clip = Clip(slot, False, file_path="/fake/" + item.name, seconds=1.0)
            elif t is not None and t.kind == "midi":
                self._instrument(t, "Simpler")  # like Live (P01a): a sample dropped on a MIDI track becomes a Simpler
            return  # on an audio track it needs a clicked insert point in the arrangement: nothing happens
        if item.kind == "nothing":
            return
        if item.kind == "arms_only":  # a Live that arms the track for an instrument that then never appears
            self._arm(t)
            return
        name = {"preset": "Vital"}.get(item.kind, item.name)
        if t.kind == "midi" and name in self.INSTRUMENTS:
            self._instrument(t, name)
        else:
            t.devices.append(Device(name, kind=_kind_of(name)))

    def _instrument(self, t, name):
        """Like Live 12 in the December 20 runs: an instrument loaded onto an empty MIDI track arms it, and with
        Exclusive Arm on that disarms every other track (P01a, P10, P25; not P16 or P20, whose tracks had a clip)."""
        empty = not len(t.devices) and not len(t.arrangement_clips) and not any(x.has_clip for x in t.clip_slots)
        old = [i for i, d in enumerate(t.devices) if d.type == 1]
        if old:  # like Live: a track holds one instrument, and a new one replaces it
            t.devices[old[0]] = Device(name)
        else:
            t.devices.append(Device(name))
        if empty:
            self._arm(t)

    def _arm(self, t):
        song = self._app.song
        if not Browser.arm_on_load or not t.can_be_armed:
            return
        if song.exclusive_arm:
            for o in song.tracks:
                if o is not t and o.can_be_armed:
                    o.arm = False
        t.arm = True

    def preview_item(self, item):
        self.previewing = item

    def stop_preview(self):
        self.previewing = None


class AppView(LiveObj):
    __module__ = "Live.Application"

    def __init__(self):
        LiveObj.__init__(self)
        self.focused_document_view = "Arranger"
        self.visible = {"Arranger": True, "Session": False, "Browser": True, "Detail": True}
        self.zoom = 0  # the Arrangement's steps in from where it started

    def zoom_view(self, direction, view, modifier):
        if direction not in (0, 1, 2, 3):
            raise RuntimeError("Invalid Direction")
        if view == "Arranger" and direction in (2, 3):
            self.zoom += 1 if direction == 3 else -1

    def focus_view(self, name):
        if name in ("Arranger", "Session"):
            self.focused_document_view = name
        self.visible[name] = True

    def show_view(self, name):
        self.visible[name] = True
        if name in ("Arranger", "Session"):
            self.focused_document_view = name

    def hide_view(self, name):
        self.visible[name] = False

    def is_view_visible(self, name):
        return self.visible.get(name, False)

    def available_main_views(self):
        return ["Browser", "Arranger", "Session", "Detail", "Detail/Clip", "Detail/DeviceChain"]


class Application(LiveObj):
    __module__ = "Live.Application"

    def __init__(self, song):
        LiveObj.__init__(self)
        self.song = song
        song._app = self
        self.view = AppView()
        self.browser = Browser(self)

    def get_major_version(self):
        return 12

    def get_minor_version(self):
        return 4

    def get_bugfix_version(self):
        return 16


class WarpMarker(object):
    def __init__(self, sample_time=0.0, beat_time=0.0):
        self.sample_time = sample_time
        self.beat_time = beat_time


def _arm_exclusively(song, t):
    """Live arms the track a conversion makes; with Exclusive Arm on, that disarms the others (P02b)."""
    if song.exclusive_arm:
        for o in song.tracks:
            if o is not t and o.can_be_armed:
                o.arm = False
    t.arm = True


class Conversions(object):
    """Live 12's Conversions. Like Live, the audio-to-MIDI conversions run in the background: the new MIDI track
    (armed, with an Instrument Rack and a clip of the whole source clip) appears `delay_ticks` ticks later."""

    class AudioToMidiType(object):
        drums_to_midi, harmony_to_midi, melody_to_midi = 0, 1, 2

    delay_ticks = 3

    def __init__(self, song):
        self.song = song
        self.calls = []

    def _later(self, fn):
        song = self.song

        def step(n):
            if n <= 0:
                fn()
            else:
                song._later.append(lambda: step(n - 1))
        step(self.delay_ticks)

    def audio_to_midi_clip(self, song, clip, kind):
        self.calls.append(("audio_to_midi_clip", kind))
        src = clip.canonical_parent
        label = {0: "Drums", 1: "Harmony", 2: "Melody"}[int(kind)]

        def add():
            at = song.tracks.index(src) + 1 if src in song.tracks else len(song.tracks)
            t = song.create_midi_track(at)
            t.name = "%d-%s to MIDI" % (at + 1, label)
            _arm_exclusively(song, t)
            t.devices.append(Device("%s to MIDI" % label))
            c = t.create_midi_clip(clip.start_time, clip.length)
            c.add_new_notes([MidiNoteSpecification(pitch=60, start_time=0.0, duration=0.5, velocity=100)])
        self._later(add)

    def create_midi_track_with_simpler(self, song, clip):
        self.calls.append(("create_midi_track_with_simpler", None))

        def add():
            t = song.create_midi_track(-1)
            t.name = "Simpler"
            _arm_exclusively(song, t)
            t.devices.append(Device("Simpler"))
            t.create_midi_clip(clip.start_time, clip.length)
        self._later(add)

    def sliced_simpler_to_drum_rack(self, song, device):
        self.calls.append(("sliced_simpler_to_drum_rack", None))
        device.name = "Drum Rack"


def make_live(n_scenes=8):
    """(Live module stand-in, song, app)."""
    song = Song(n_scenes)
    app = Application(song)
    live = types.SimpleNamespace(
        Clip=types.SimpleNamespace(MidiNoteSpecification=MidiNoteSpecification, Clip=Clip, WarpMarker=WarpMarker),
        Conversions=Conversions(song),
        Track=types.SimpleNamespace(Track=Track),
        Song=types.SimpleNamespace(Song=Song),
        Application=types.SimpleNamespace(get_application=lambda: app),
    )
    return live, song, app


def write_wav(path, seconds=1.0, sr=44100, channels=2, freq=440.0):
    import numpy as np
    import soundfile as sf
    t = np.arange(int(seconds * sr)) / sr
    x = 0.3 * np.sin(2 * np.pi * freq * t)
    data = np.stack([x] * channels, axis=1) if channels > 1 else x
    os.makedirs(os.path.dirname(path), exist_ok=True)
    sf.write(path, data, sr)
    return path
