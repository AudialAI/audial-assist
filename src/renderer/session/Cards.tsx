// What the agent did, reply by reply, newest first: a card for each Live tool call, then the reply's other actions in
// History (its own commands and file edits, Audial's results). Each is an action in the set's history, the one undo
// system: its Undo takes back that action alone, and Undo this turn takes back every action of the reply, newest
// first, stopping at the first that changed since. A split turn (part of it undone, or one of its actions changed
// since or removed for good) is undone the rest of the way one action at a time, where each says what changed first.
import { useState } from "react";
import { playClock, playProgress } from "../../shared/playback";
import type { Card, LiveState, Turn, UndoEntry } from "../../shared/types";
import { AGENT_NAMES } from "../../shared/types";
import { turnActions, turnRecords } from "../../shared/undo";
import { Icon } from "../icons/Icon";
import { UndoControl } from "./History";

/** Undo this turn stopped at an action that changed since (`title`: its name in History). */
const turnStopped = (title?: string) => `Undo this turn stopped at ${title ? `"${title}", which` : "an action that"} changed since. ` +
  "Undo what's left one action at a time: each shows what changed first.";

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

function CardView({ c, live, playingNow, history, turns }: { c: Card; live: LiveState; playingNow: boolean; history: UndoEntry[]; turns: Turn[] }) {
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
      {c.undoId && <UndoControl id={c.undoId} entries={history} turns={turns} />}
    </div>
  );
}

export function Cards({ turns, live, history }: { turns: Turn[]; live: LiveState; history: UndoEntry[] }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const undo = async (id: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await window.audial.undoTurn(id);
      setMsg(r.ok ? "Undone. Each action's Redo brings it back." : "conflicts" in r ? turnStopped(r.stoppedAt) : r.message);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  // A reply that ran no Live tool and changed nothing has no turn to show.
  const shownTurns = [...turns].reverse().filter((t) => t.cards.length > 0 || turnRecords(t, history).length > 0);
  if (!shownTurns.length) return <p className="muted small">What the assistant changes shows up here, reply by reply.</p>;
  // The call that pressed play shows that Live is playing (and a Stop) until Live stops. Never while a tool is
  // playing the song for an export or analysis: stopping would spoil it.
  const cards = turns.flatMap((t) => t.cards);
  const exporting = cards.some((c) => c.plays && c.status === "running");
  const starter = live.playing && !exporting ? cards.find((c) => c.playingNow)?.id : undefined;
  return (
    <div className="turns">
      {msg && <div className="notice small">{msg}</div>}
      {shownTurns.map((t) => {
        const shown = t.cards.filter((c) => c.kind !== "read" || c.status === "error");
        const reads = t.cards.length - shown.length;
        const a = turnActions(t, history);
        const left = a.left.length;
        const removed = a.total - a.undone - left; // removed for good: can't be undone any more
        // The reply's actions that aren't a card's, oldest first like the cards.
        const ids = new Set(t.cards.map((c) => c.undoId));
        const others = turnRecords(t, history).filter((e) => !ids.has(e.id) && e.files + e.live > 0).reverse();
        return (
          <div className="turn" key={t.id}>
            <div className="turn-head">
              <span className="muted small">{AGENT_NAMES[t.agent]} · {t.endedAt ? new Date(t.endedAt).toLocaleTimeString() : "working…"}</span>
              {left === 0 && a.undone > 0 && <span className="muted small">{removed ? "undone, apart from what you removed for good" : "undone"}</span>}
              {left > 0 && left < a.total && <span className="muted small">{a.undone ? "Partly undone. " : ""}Undo the rest one action at a time.</span>}
              {t.endedAt !== undefined && left > 0 && left === a.total && (
                <button className="btn-quiet" disabled={busy} onClick={() => void undo(t.id)}>Undo this turn</button>
              )}
            </div>
            {shown.map((c) => <CardView key={c.id} c={c} live={live} playingNow={c.id === starter} history={history} turns={turns} />)}
            {others.map((e) => (
              <div className="card ok write" key={e.id} data-testid="turn-action">
                <div className="card-head">
                  <span className="icon"><Icon name="check" size={14} /></span>
                  <b>{e.title}</b>
                </div>
                <UndoControl id={e.id} entries={history} turns={turns} />
              </div>
            ))}
            {reads > 0 && <div className="muted small">{reads} read{reads === 1 ? "" : "s"} of the set</div>}
          </div>
        );
      })}
    </div>
  );
}
