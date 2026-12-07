import { useCallback, useEffect, useState } from "react";
import { APP_NAME, LEGACY } from "../shared/brand";
import type { TelemetryView } from "../shared/telemetry";
import type { Settings, StartupGate } from "../shared/types";
import { Onboarding } from "./onboarding/Onboarding";
import { SessionView } from "./session/SessionView";
import { UpdateBanner } from "./session/Updates";
import { UsageChoiceStep } from "./usage/Usage";

/** Every screen, with the card a downloaded update shows above it. */
export function App() {
  return <><Screen /><UpdateBanner /></>;
}

function Screen() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [failed, setFailed] = useState<{ message: string; log: string } | null>(null);
  const [gate, setGate] = useState<StartupGate>(null);
  const [usage, setUsage] = useState<TelemetryView | null>(null);
  const load = useCallback(() => {
    void window.audial.startupError().then((e) => {
      if (e) setFailed(e);
      else void Promise.all([window.audial.usage(), window.audial.getSettings()]).then(([u, s]) => { setUsage(u); setSettings(s); });
    });
  }, []);
  const settle = useCallback((g: StartupGate) => { setGate(g); if (!g) load(); }, [load]);
  useEffect(() => { void window.audial.startupGate().then(settle); }, [settle]);
  if (gate) return <Gate gate={gate} settle={settle} />;
  if (failed) return <StartupError e={failed} />;
  if (!settings) return null;
  const askUsage = !!usage?.available && usage.choice === null;
  if (!settings.onboarded) return <Onboarding askUsage={askUsage} onUsage={setUsage} onDone={() => void window.audial.getSettings().then(setSettings)} />;
  // Asked once: an install from before usage sharing existed is asked here, before the session.
  if (askUsage) return <div className="onboarding"><UsageChoiceStep onChosen={setUsage} /></div>;
  return <SessionView settings={settings} />;
}

function StartupError({ e }: { e: { message: string; log: string } }) {
  return (
    <div className="onboarding">
      <div className="step" role="alert">
        <h2>{APP_NAME} couldn't start</h2>
        <p className="bad">{e.message}</p>
        <p className="muted small">The details are in {e.log}. Reinstalling the app usually fixes a damaged install.</p>
        <div className="row" style={{ justifyContent: "flex-start" }}>
          <button className="btn-run" onClick={() => void window.audial.relaunch()}>Try again</button>
          <button className="btn-quiet" onClick={() => void window.audial.quit()}>Quit</button>
        </div>
      </div>
    </div>
  );
}

/** What holds the start: the earlier app still running (checked again every 2 s, so quitting it is enough), or a
 * carry-over of its data that failed. */
function Gate({ gate, settle }: { gate: NonNullable<StartupGate>; settle: (g: StartupGate) => void }) {
  const [busy, setBusy] = useState(false);
  const go = useCallback(async (without: boolean) => {
    setBusy(true);
    try { settle(await (without ? window.audial.continueStart() : window.audial.retryStart())); } finally { setBusy(false); }
  }, [settle]);
  useEffect(() => {
    if (gate.kind !== "legacy-running") return;
    const t = setInterval(() => void window.audial.retryStart().then(settle), 2000);
    return () => clearInterval(t);
  }, [gate.kind, settle]);
  if (gate.kind === "legacy-running") {
    return (
      <div className="onboarding">
        <section className="step" role="alert">
          <h2>Quit {LEGACY.name} to continue</h2>
          <p>{LEGACY.name}, this app's earlier version, is still running: look for its icon in the menu bar. The two
            can't work on your sets at the same time.</p>
          <p>Quit it from that icon (<b>Quit {LEGACY.name}</b>). {APP_NAME} then carries on by itself, and brings over
            your settings and chats.</p>
          <div className="row" style={{ justifyContent: "flex-start" }}>
            <button className="btn-run" disabled={busy} onClick={() => void go(false)}>Try again</button>
            <button className="btn-quiet" onClick={() => void window.audial.quit()}>Quit</button>
          </div>
        </section>
      </div>
    );
  }
  return (
    <div className="onboarding">
      <section className="step" role="alert">
        <h2>Couldn't bring over everything from {LEGACY.name}</h2>
        <p className="bad">{gate.error}</p>
        <p>Nothing was lost: {LEGACY.name}'s own folders are untouched. Try again, or continue for now: {APP_NAME} tries
          again the next time it starts, and never replaces what it already has.</p>
        <div className="row" style={{ justifyContent: "flex-start" }}>
          <button className="btn-run" disabled={busy} onClick={() => void go(false)}>Try again</button>
          <button className="btn-quiet" disabled={busy} onClick={() => void go(true)}>Continue for now</button>
        </div>
      </section>
    </div>
  );
}
