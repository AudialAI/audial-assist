// "Align MIDI to audio": a small picker under the quick actions. It names the MIDI clip selected in Live and offers
// the audio tracks under it (the track above first); Align puts the request in the message box. It follows Live's
// selection while it is open. Escape or Cancel closes it.
import { useEffect, useRef, useState } from "react";
import { beatText } from "../../shared/align";
import type { AlignCandidates, LiveState } from "../../shared/types";

/** What the picker depends on: it asks Live again only when this changes. */
export function selectionKey(live: LiveState): string {
  const c = live.detail_clip, t = live.selected_track;
  return JSON.stringify([live.connected, c?.track_ref, c?.start, c?.name, c?.is_midi, t?.ref]);
}

export function AlignPicker({ live, request, onClose }: {
  live: LiveState; request: (m: NonNullable<AlignCandidates["midi"]>, a: AlignCandidates["audio"][number]) => string; onClose: (text?: string) => void;
}) {
  const [found, setFound] = useState<AlignCandidates | null>(null);
  const [pick, setPick] = useState("");
  const select = useRef<HTMLSelectElement>(null);
  const key = selectionKey(live);

  // The first look is at once; after that a change in the selection waits 200 ms, so arrowing through clips asks Live
  // once for where it stops, not for every clip it passes.
  const first = useRef(true);
  useEffect(() => {
    let stale = false;
    const look = () => void window.audial.alignCandidates().then((r) => {
      if (stale) return;
      setFound(r);
      setPick((p) => (r.audio.some((a) => a.ref === p) ? p : r.audio[0]?.ref ?? ""));
    });
    const wait = first.current ? 0 : 200;
    first.current = false;
    const t = setTimeout(look, wait);
    return () => { stale = true; clearTimeout(t); };
  }, [key]);
  useEffect(() => { if (found?.audio.length) select.current?.focus(); }, [!!found?.audio.length]);

  // Escape closes it wherever the keyboard focus is.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close.current(); } };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, []);

  const midi = found?.midi ?? null;
  const audio = found?.audio.find((a) => a.ref === pick);
  const go = () => { if (midi && audio) onClose(request(midi, audio)); };
  return (
    <div className="align-picker" role="group" aria-label="Align MIDI to audio" data-testid="align-picker">
      <strong>Align MIDI to audio</strong>
      {!found ? <p className="muted small">Looking at Live…</p>
        : !midi ? <p className="muted small" role="status">{found.reason}</p>
        : (
          <>
            <div className="align-row"><span className="muted">MIDI clip</span> <span>{midi.clip ? `“${midi.clip}” at beat ${beatText(midi.start)}` : `The clip at beat ${beatText(midi.start)}`} <span className="muted small">(selected in Live)</span></span></div>
            {found.audio.length ? (
              <label className="align-row"><span className="muted">Audio</span>
                <select ref={select} value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Audio track">
                  {found.audio.map((a) => <option key={a.ref} value={a.ref}>{a.name} ({a.above ? "above" : "below"})</option>)}
                </select>
              </label>
            ) : <p className="muted small" role="status">No audio track near “{midi.trackName}” plays under this clip.</p>}
          </>
        )}
      <div className="align-row">
        <button className="primary" onClick={go} disabled={!midi || !audio}>Align</button>
        <button className="link" onClick={() => onClose()}>Cancel</button>
      </div>
    </div>
  );
}
