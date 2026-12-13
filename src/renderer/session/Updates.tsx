// Updates in the window: a card when one is downloaded (Restart now / Later; a restart asked for during a reply waits
// for it to end), and Settings' version line with "Check for updates".
import { useEffect, useState } from "react";
import { APP_NAME } from "../../shared/brand";
import type { UpdateStatus } from "../../shared/updates";

function useUpdateStatus(): [UpdateStatus | null, (s: UpdateStatus) => void] {
  const [s, setS] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    let live = true;
    void window.audialUpdates.status().then((x) => { if (live) setS(x); });
    const off = window.audialUpdates.onStatus(setS);
    return () => { live = false; off(); };
  }, []);
  return [s, setS];
}

/** What Settings says about updates. */
export function updateLine(s: UpdateStatus | null): string {
  if (!s) return "";
  switch (s.state) {
    case "off": return s.reason;
    case "checking": return "Checking for updates…";
    case "idle": return s.upToDate ? `${APP_NAME} is up to date.` : "";
    case "downloading": return `Downloading ${APP_NAME} ${s.version}${s.percent !== null ? ` (${s.percent}%)` : ""}…`;
    case "ready": return s.waiting ? `${APP_NAME} ${s.version} installs when the reply ends.` : `${APP_NAME} ${s.version} is ready to install.`;
    case "restarting": return `Restarting into ${APP_NAME} ${s.version}…`;
    case "error": return s.message;
  }
}

/** The card a downloaded update shows (every screen). Later hides it until the next update; it installs at quit. */
export function UpdateBanner() {
  const [s] = useUpdateStatus();
  const [hidden, setHidden] = useState<string | null>(null);
  if (!s || (s.state !== "ready" && s.state !== "restarting")) return null;
  if (s.state === "ready" && !s.waiting && hidden === s.version) return null;
  return (
    <div className={`update-banner${s.state === "ready" && s.waiting ? " waiting" : ""}`} role="status" aria-label="Update">
      {s.state === "restarting" ? <span>Restarting into {APP_NAME} {s.version}…</span>
        : s.waiting ? <span>{APP_NAME} {s.version} installs as soon as the assistant's reply ends.</span>
          : <span>{APP_NAME} {s.version} is ready. Restart to update; your chat stays.</span>}
      {s.state === "ready" && !s.waiting && <button className="btn-run" onClick={() => void window.audialUpdates.restart()}>Restart now</button>}
      {s.state === "ready" && (
        <button className="link" onClick={() => { setHidden(s.version); void window.audialUpdates.later(); }}>
          {s.waiting ? "Not now" : "Later"}
        </button>
      )}
    </div>
  );
}

/** Settings: the version, "Check for updates", and what the last check found. */
export function UpdateSettings() {
  const [s, setS] = useUpdateStatus();
  const [asked, setAsked] = useState(false);
  const busy = s?.state === "checking" || s?.state === "downloading" || s?.state === "restarting";
  const line = updateLine(s);
  return (
    <>
      <h4>Updates</h4>
      <p className="small" data-testid="app-version">{APP_NAME} {__APP_VERSION__}</p>
      {s?.state !== "off" && (
        <button className="btn-quiet" disabled={busy} onClick={async () => { setAsked(true); setS(await window.audialUpdates.check()); }}>Check for updates</button>
      )}
      {s?.state === "ready" && !s.waiting && <button className="btn-run" onClick={() => void window.audialUpdates.restart()}>Restart to update</button>}
      {line && (asked || s?.state !== "idle") && <p className="small muted" data-testid="update-status">{line}</p>}
    </>
  );
}
