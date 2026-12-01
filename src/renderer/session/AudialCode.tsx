// While a browser sign-in to Audial waits: the code the approval page asks you to check, and a way back to the page.
import { useEffect, useState } from "react";
import type { AudialPending } from "../../shared/types";

export function AudialCode() {
  const [p, setP] = useState<AudialPending | null>(null);
  useEffect(() => {
    let heard = false; // an update that arrives first is newer than the one asked for
    const off = window.audial.onAudialPending((next) => { heard = true; setP(next); });
    void window.audial.audialPending().then((now) => { if (!heard) setP(now); });
    return off;
  }, []);
  if (!p) return null;
  return (
    <div className="audial-code" data-testid="audial-code" role="status">
      {p.code ? (
        <>
          <p className="small">Check that your browser shows the same code, then click <b>Approve</b> there:</p>
          <p className="code">{p.code}</p>
        </>
      ) : <p className="small">Approve the sign-in in your browser.</p>}
      <button className="link" onClick={() => void window.audial.audialSignIn()}>Open the page again</button>
    </div>
  );
}
