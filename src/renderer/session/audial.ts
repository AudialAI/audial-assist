import type { AudialStatus } from "../../shared/types";

export function audialLine(s: AudialStatus): string {
  if (!s.signedIn) return "Not signed in to Audial";
  const who = s.email ? `Signed in as ${s.email}` : "Signed in";
  if (s.subscribed) return `${who} · Audial plan active ✓`;
  if (s.subscribed === false) return `${who} · No Audial plan: ${s.remaining ?? 0} free run${s.remaining === 1 ? "" : "s"} left`;
  return who;
}
