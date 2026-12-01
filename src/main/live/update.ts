// Keeping Live's Audial control surface as new as the app's: a newer app can need ops an older one lacks (the set
// mirror, track ids). The version Live is running now (dev.stats) is compared with the bundled package's; only an
// older one is replaced (a developer's newer build is left alone). The app runs this before the assistant starts, so
// the reload never lands in the middle of a reply; the control surface keeps its track ids across the reload.
import path from "node:path";

export type SurfaceUpdate = "current" | "unknown" | "updated" | "install-failed" | "restart-live";

export interface SurfaceUpdateDeps {
  /** The bundled audial-live version, or null when unknown. */
  bundled: string | null;
  /** Install the bundled control surface into Live's User Library (audial-live's CLI also reloads it if Live runs). */
  install(): Promise<{ ok: boolean; output: string }>;
  call(op: string, args?: object, timeoutMs?: number): Promise<any>;
  sleep?(ms: number): Promise<void>;
}

/** "audial_live-0.1.2-py3-none-any.whl" → "0.1.2". */
export function bundledVersion(wheel: string): string | null {
  return path.basename(wheel).match(/^audial_live-(\d+(?:\.\d+)*)-/)?.[1] ?? null;
}

/** True when version a is older than b ("0.1.9" < "0.1.10"). */
export function older(a: string, b: string): boolean {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** `waitMs`: how long to wait for Live to run the new version. */
export async function updateSurface(d: SurfaceUpdateDeps, waitMs = 5000): Promise<SurfaceUpdate> {
  const running = async (): Promise<string | null> => {
    try {
      const v = (await d.call("dev.stats", {}, 5000))?.script_version;
      return typeof v === "string" ? v : null;
    } catch {
      return null;
    }
  };
  const now = await running();
  if (!d.bundled || !now || !/^\d+(\.\d+)*$/.test(now)) return "unknown";
  if (!older(now, d.bundled)) return "current";
  const r = await d.install().catch(() => ({ ok: false, output: "" }));
  if (!r.ok) return "install-failed";
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const waitFor = async (ms: number) => {
    for (let waited = 0; ; waited += 250) {
      if ((await running()) === d.bundled) return true;
      if (waited >= ms) return false;
      await sleep(250);
    }
  };
  if (await waitFor(1000)) return "updated"; // the CLI found Live running and reloaded it
  try {
    await d.call("dev.reload", {}, 10_000);
  } catch {
    return "restart-live"; // Live loads the new one when it next starts
  }
  return (await waitFor(waitMs)) ? "updated" : "restart-live";
}
