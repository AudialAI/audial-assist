// What the agent did in Live, turn by turn, newest first. Only the latest changing turn can be undone.
import { useState } from "react";
import { playClock, playProgress } from "../../shared/playback";
import type { Card, LiveState, Turn } from "../../shared/types";
import { AGENT_NAMES } from "../../shared/types";
import { KEYS } from "../keys";
import { Icon } from "../icons/Icon";


/** While a tool plays the song: what it plays, how far along, and a warning to leave the transport alone. */
function Playing({ c, live }: { c: Card; live: LiveState }) {
  const p = playProgress(c.playRange, live);
  const what = p ? `Live is playing ${p.label}${p.secondsLeft !== null ? ` (${playClock(p.secondsLeft)} left)` : ""}.` : "Live is playing for this.";
  return (
    <div className="playing" data-testid="playing">
      <div className="warn small">{what} Don't use the transport until it's done.</div>
      <div className={`bar${p ? "" : " indeterminate"}`} role="progressbar" aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={p ? Math.round(p.fraction * 100) : undefined}>
        <span style={p ? { width: `${p.fraction * 100}%` } : undefined} />
      </div>
    </div>
  );
}

function short(s: string, n = 140): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function CardView({ c, live, playingNow }: { c: Card; live: LiveState; playingNow: boolean }) {
  const icon = c.status === "running" ? <span className="spinner" /> : <Icon name={c.status === "ok" ? "check" : "x"} size={14} />;
  return (
    <div className={`card ${c.status} ${c.kind}`} data-testid="card">
      <div className="card-head">
        <span className="icon">{icon}</span>
        <b>{c.title}</b>
        {c.ms !== undefined && <span className="muted small">{c.ms < 1000 ? `${Math.round(c.ms)} ms` : `${(c.ms / 1000).toFixed(1)} s`}</span>}
        {c.target && <button className="link" onClick={() => void window.audial.reveal(c.id)}>Show in Live</button>}
      </div>
      {c.plays && c.status === "running" && <Playing c={c} live={live} />}
      {playingNow && (
        <div className="small playing-now" data-testid="playing-now">
          <span><Icon name="play" size={12} /> Live is playing</span>
          <button className="link" onClick={() => void window.audial.liveStop()}>Stop</button>
        </div>
      )}
      {c.summary && <div className="muted small summary">{short(c.summary)}</div>}
    </div>
  );
}

export function Cards({ turns, undoableId, live }: { turns: Turn[]; undoableId: string | null; live: LiveState }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const undo = async () => {
    setBusy(true);
    const r = await window.audial.undoTurn();
    setBusy(false);
    setMsg(r.ok ? `Undone. (Live's Redo, ${KEYS.liveRedo}, brings it back.)` : r.message);
  };
  if (!turns.length) return <p className="muted small">What the assistant changes in Live shows up here.</p>;
  // The call that pressed play shows that Live is playing (and a Stop) until Live stops. Never while a tool is
  // playing the song for an export or analysis: stopping would spoil it.
  const cards = turns.flatMap((t) => t.cards);
  const exporting = cards.some((c) => c.plays && c.status === "running");
  const starter = live.playing && !exporting ? cards.find((c) => c.playingNow)?.id : undefined;
  return (
    <div className="turns">
      {msg && <div className="notice small">{msg}</div>}
      {[...turns].reverse().map((t) => {
        const shown = t.cards.filter((c) => c.kind !== "read" || c.status === "error");
        const reads = t.cards.length - shown.length;
        return (
          <div className="turn" key={t.id}>
            <div className="turn-head">
              <span className="muted small">{AGENT_NAMES[t.agent]} · {t.endedAt ? new Date(t.endedAt).toLocaleTimeString() : "working…"}</span>
              {t.undone && <span className="muted small">undone</span>}
              {t.split && <span className="muted small" title="The assistant paused long enough for Live to close its undo step">no single undo: use Live's {KEYS.liveUndo}</span>}
              {undoableId === t.id && <button className="btn-quiet" disabled={busy} onClick={() => void undo()}>Undo this turn</button>}
            </div>
            {shown.map((c) => <CardView key={c.id} c={c} live={live} playingNow={c.id === starter} />)}
            {reads > 0 && <div className="muted small">{reads} read{reads === 1 ? "" : "s"} of the set</div>}
          </div>
        );
      })}
    </div>
  );
}
