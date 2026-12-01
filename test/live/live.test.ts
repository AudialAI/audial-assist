// The app's Live connection against the real Live (AUDIAL_LIVE=1). Selects track 1 and stores a set id in the
// open set's data (outside Live's undo).
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { LiveConnection } from "../../src/main/live/client";
import { doctor, findLive } from "../../src/main/live/surface";
import { withCommonBins } from "../../src/main/shellenv";

const on = process.env.AUDIAL_LIVE === "1";
const until = async (pred: () => boolean, ms = 5000) => {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 20)); }
};

describe.skipIf(!on)("real Live", () => {
  const live = new LiveConnection({ sessionFile: path.join(os.homedir(), ".audial", "live", "session.json") });
  afterAll(() => live.stop());

  test("connects, gets state with a tempo and a set id", async () => {
    live.start();
    await until(() => live.state.connected && !!live.state.set_id);
    expect(typeof live.state.tempo).toBe("number");
    expect(live.state.liveVersion).toMatch(/^12\./);
  });

  test("revealInLive selects the first track", async () => {
    await live.revealInLive({ track: 0 });
    await until(() => live.state.selected_track?.index === 0, 2000);
  });

  test("findLive and doctor see this Live", async () => {
    const apps = await findLive();
    expect(apps.some((a) => a.version === live.state.liveVersion)).toBe(true);
    const d = await doctor(withCommonBins({ PATH: process.env.PATH || "", HOME: os.homedir() }));
    expect(d?.live?.version).toBe(live.state.liveVersion);
  }, 120_000);
});
