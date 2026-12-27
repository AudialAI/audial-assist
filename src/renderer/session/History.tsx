// The set's history: each action the assistant took, newest first, to undo on its own, even after a restart (kept 30
// days). An undo is recorded as an action too, so Redo undoes the undo.
import { useEffect, useState } from "react";
import type { Conflict, KeptItems, Turn, UndoEntry } from "../../shared/types";
import { inProgress } from "../../shared/undo";

function when(at: number): string {
  const d = new Date(at);
  const today = d.toDateString() === new Date().toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** The undo that Redo undoes on an undone action's row: its latest, unless that was removed for good. */
const redoOf = (id: string, all: UndoEntry[]) => all.find((x) => x.undoOf === id && !x.undone && !x.purged);

/** An undo that went through shows on the action it undid (Undone, Redo); one that stopped partway is listed itself. */
function listed(e: UndoEntry, all: UndoEntry[]): boolean {
  const target = e.undoOf ? all.find((x) => x.id === e.undoOf) : undefined;
  if (!target) return true;
  if (target.undone && redoOf(target.id, all)?.id === e.id) return false; // on its action's row
  return (e.pending || !!e.problem) && e.files + e.live > 0;
}

/** Undo for one action, or Undone and Redo once it is. When something changed since, it says what and asks first.
 * `turns`: the cards, to tell an unfinished record whose call is still running. */
export function UndoControl({ id, entries, turns }: { id: string; entries: UndoEntry[]; turns: Turn[] }) {
  const [ask, setAsk] = useState<{ target: string; conflicts: Conflict[] } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const e = entries.find((x) => x.id === id);
  const redo = e?.undone ? redoOf(id, entries) : undefined;
  // Something Undo anyway can't override (Assist can't put it back): it isn't offered.
  const forceable = !!ask && ask.conflicts.every((c) => c.forceable !== false);
  const run = async (target: string, force = false) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await window.audial.undoAction(target, force);
      setAsk(!r.ok && "conflicts" in r ? { target, conflicts: r.conflicts } : null);
      if (!r.ok && "message" in r) setMsg(r.message);
    } catch (err) {
      setAsk(null);
      setMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="undo">
      <div className="undo-row">
        {e?.undone ? <>
          <span className="muted small">Undone</span>
          {redo && redo.files + redo.live > 0 && <button className="link" disabled={busy} onClick={() => void run(redo.id)}>Redo</button>}
        </> : e && inProgress(e, turns) ? <span className="muted small">In progress…</span>
          : e?.purged ? null
          : <button className="link" disabled={busy || !!ask} onClick={() => void run(id)}>Undo</button>}
      </div>
      {ask && (
        <div className="undo-conflict small">
          <b>{forceable ? "Changed since then:" : "Part of this can't be undone:"}</b>
          <ul>{ask.conflicts.map((c) => <li key={`${c.what}\n${c.why}`}>{c.what}: {c.why}</li>)}</ul>
          <div className="undo-row">
            {forceable && <button className="btn-quiet" disabled={busy} onClick={() => void run(ask.target, true)}>Undo anyway</button>}
            <button className="link" disabled={busy} onClick={() => setAsk(null)}>{forceable ? "Cancel" : "Close"}</button>
          </div>
          {forceable && <span className="muted">Undo anyway can be undone too.</span>}
        </div>
      )}
      {e?.undone && redo?.problem && <div className="muted small">{redo.problem}</div>}
      {msg && <div className="warn small">{msg}</div>}
    </div>
  );
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What Assist keeps in the set instead of deleting it, so those deletes can be undone: muted tracks and switched-off
 * devices. Removing them for good is a real delete (Live's Undo still has it), and the actions that kept them can't be
 * undone after. Read again whenever the history changes or Live connects (`refresh`). */
function Kept({ refresh }: { refresh: unknown }) {
  const [kept, setKept] = useState<KeptItems | null>(null);
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    void window.audial.undoKept().then((k) => { if (on) setKept(k); }, () => { if (on) setKept(null); });
    return () => { on = false; };
  }, [refresh]);
  const tracks = kept?.tracks.length ?? 0;
  const devices = kept?.devices.length ?? 0;
  if (!tracks && !devices && !msg) return null;
  const remove = async () => {
    if (!kept) return;
    setBusy(true);
    try {
      const r = await window.audial.undoPurgeKept([...kept.tracks, ...kept.devices]);
      setMsg(!r.ok ? r.message : r.failed.length ? r.failed.join(" ") : null);
      setKept(await window.audial.undoKept());
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setAsk(false);
      setBusy(false);
    }
  };
  return (
    <div className="kept small" data-testid="kept">
      {(tracks > 0 || devices > 0) && <div className="undo-row">
        <span className="muted">Kept for undo: {count(tracks, "track")}, {count(devices, "device")} (muted or switched off).</span>
        <button className="link" disabled={busy || ask} onClick={() => { setMsg(null); setAsk(true); }}>Remove for good…</button>
      </div>}
      {ask && (
        <div className="undo-conflict">
          <span>Remove them from the set? Live's Undo (⌘Z) still works right after, but Assist can no longer undo the actions that kept them.</span>
          <div className="undo-row">
            <button className="btn-quiet" disabled={busy} onClick={() => void remove()}>Remove for good</button>
            <button className="link" disabled={busy} onClick={() => setAsk(false)}>Cancel</button>
          </div>
        </div>
      )}
      {msg && <div className="warn">{msg}</div>}
    </div>
  );
}

/** `live`: "connected:<set id>" or "disconnected", so what's kept is read again when that changes. */
export function History({ entries, turns, live }: { entries: UndoEntry[]; turns: Turn[]; live?: string }) {
  const shown = entries.filter((e) => listed(e, entries));
  const kept = <Kept refresh={`${live ?? ""}\n${entries.map((e) => `${e.id}:${e.undone}:${e.purged}`).join(",")}`} />;
  if (!shown.length) return <>{kept}<p className="muted small">Each change the assistant makes is kept here for 30 days, to undo on its own.</p></>;
  return (
    <div className="history" data-testid="history">
      {kept}
      {shown.map((e) => (
        <div className="card" key={e.id}>
          <div className="card-head">
            <b>{e.title}</b>
            <span className="muted small">{when(e.at)}</span>
          </div>
          {e.pending && !e.undone && !inProgress(e, turns) && <div className="warn small">Interrupted: this may be half done. Undo puts back what it changed.</div>}
          {e.problem && <div className="warn small">{e.problem}</div>}
          {!!e.irreversible?.length && <div className="muted small">Undo can't take back: {e.irreversible.join(", ")}</div>}
          <UndoControl id={e.id} entries={entries} turns={turns} />
        </div>
      ))}
    </div>
  );
}
