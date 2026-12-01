"""Audial for Ableton Live: the control-surface script Live loads (Settings → Link, Tempo & MIDI → Control Surface)."""


def create_instance(c_instance):
    from .surface import AudialSurface

    return AudialSurface(c_instance)
