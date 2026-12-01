"""Align MIDI to audio: a numpy port of the author's alignment method (reference/alignment, kept verbatim beside the package).

One module per file of his: dsp (core.c, bandenv.c, pitchenv.c, xc.c and his ffmpeg band filters), decode (his
`ffmpeg -ac 1 -ar 20000` step), livepad (livepad.py). METHOD.md maps every one of his steps to its module.
"""
