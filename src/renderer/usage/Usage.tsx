// Usage data in the window: the first-run choice (two equal buttons, nothing chosen for you), the Settings section
// that changes it, and "Show what's shared": the local log of every event that was sent.
import { useEffect, useState } from "react";
import { NEVER_COLLECTED, USAGE_EVENTS, USAGE_LINE, type SentEvent, type TelemetryView, type UsageChoice } from "../../shared/telemetry";

/** The events in plain words (the same list as TELEMETRY.md), what is never sent, and where it goes. */
function Details() {
  return (
    <details className="small">
      <summary>Exactly what's sent</summary>
      <ul className="usage-events">
        {USAGE_EVENTS.map((e) => {
          const fields = Object.values(e.fields);
          return <li key={e.event}><b>{e.when}</b>{fields.length ? `: ${fields.join("; ")}` : ""} <code>{e.event}</code></li>;
        })}
      </ul>
      <p>Never sent: {NEVER_COLLECTED.join("; ")}.</p>
      <p>Events come from a random id made for this install, and go through audialmusic.ai to PostHog (US), the
        analytics service Audial's website uses. If you sign in to Audial, they're linked to your Audial account by its
        id, never your email.</p>
    </details>
  );
}

/** The first-run choice. Nothing is sent before it, and "Don't share" sends nothing at all. */
export function UsageChoiceStep({ onChosen }: { onChosen: (v: TelemetryView) => void }) {
  const [busy, setBusy] = useState(false);
  const choose = async (c: UsageChoice) => {
    setBusy(true);
    try { onChosen(await window.audial.usageChoose(c)); } finally { setBusy(false); }
  };
  return (
    <section className="step" aria-labelledby="usage-title" data-testid="usage-choice">
      <h2 id="usage-title">Share usage data?</h2>
      <p data-testid="usage-line">{USAGE_LINE}</p>
      <div className="row usage-buttons">
        <button className="btn-quiet" disabled={busy} onClick={() => void choose("share")}>Share usage data</button>
        <button className="btn-quiet" disabled={busy} onClick={() => void choose("none")}>Don't share</button>
      </div>
      <p className="muted small">Nothing is sent unless you choose Share. You can change it at any time in Settings, and
        see everything that was sent.</p>
      <Details />
    </section>
  );
}

/** The Settings section: the choice, or why this copy never sends; and the log. */
export function UsageSettings() {
  const [view, setView] = useState<TelemetryView | null>(null);
  const [showing, setShowing] = useState(false);
  useEffect(() => { void window.audial.usage().then(setView); }, []);
  if (!view) return null;
  const choose = async (c: UsageChoice) => { setView({ ...view, choice: c }); setView(await window.audial.usageChoose(c)); };
  return (
    <>
      <h4>Usage data</h4>
      {view.available ? (
        <>
          <label className="radio">
            <input type="radio" name="usage-setting" checked={view.choice === "share"} onChange={() => void choose("share")} /> Share usage data
          </label>
          <label className="radio">
            <input type="radio" name="usage-setting" checked={view.choice === "none"} onChange={() => void choose("none")} /> Don't share
          </label>
          <p className="muted small">{USAGE_LINE}</p>
          <Details />
        </>
      ) : <p className="muted small">{view.off}</p>}
      <button className="btn-quiet" onClick={() => setShowing(true)}>Show what's shared</button>
      {showing && <SharedLog installId={view.installId} onClose={() => setShowing(false)} />}
    </>
  );
}

const PLUMBING: Record<string, string> = { $lib: "sent by", $geoip_disable: "no location from the IP address",
  $ip: "IP address (a placeholder, so yours isn't kept)", $anon_distinct_id: "this install's id" };

function value(v: unknown): string {
  if (v === true) return "yes";
  if (v === false) return "no";
  if (v && typeof v === "object") return Object.entries(v).map(([k, n]) => `${k} ×${n}`).join(", ") || "none";
  return String(v);
}

/** Every event PostHog accepted from this install, newest first, as it was sent. */
export function SharedLog({ installId, onClose }: { installId: string | null; onClose: () => void }) {
  const [list, setList] = useState<SentEvent[] | null>(null);
  useEffect(() => { void window.audial.usageSent().then(setList); }, []);
  return (
    <div className="dialog shared-log" role="dialog" aria-label="What's shared">
      <h3>What's shared</h3>
      <p className="muted small">Every event sent from this computer, newest first (the last 200). This list stays on
        this computer.{installId ? <> This install's id: <code>{installId}</code></> : null}</p>
      {list === null ? null : list.length === 0 ? <p className="small">Nothing has been sent.</p> : (
        <ol className="shared-events" data-testid="shared-events">
          {[...list].reverse().map((e, i) => (
            <li key={`${e.at}-${i}`} data-testid="shared-event">
              <div><code>{e.event}</code> <span className="muted small">{new Date(e.at).toLocaleString()}</span></div>
              <ul className="small">
                {Object.entries(e.properties).map(([k, v]) => (
                  <li key={k}><span className="muted">{PLUMBING[k] ?? k}:</span> {k === "stack" ? <pre>{String(v)}</pre> : value(v)}</li>
                ))}
                <li><span className="muted">from:</span> {e.distinct_id === installId ? "this install's id" : <code>{e.distinct_id}</code>}</li>
              </ul>
            </li>
          ))}
        </ol>
      )}
      <button className="link" onClick={onClose}>Close</button>
    </div>
  );
}
