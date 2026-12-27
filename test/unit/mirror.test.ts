import { EventEmitter } from "node:events";
import { expect, test } from "vitest";
import { LiveMirror } from "../../src/main/live/mirror";

class FakeLive extends EventEmitter {
  calls: string[] = [];
  args: Record<string, unknown>[] = [];
  answers: Record<string, unknown> = {};
  hang = false;
  async call(op: string, args: Record<string, unknown> = {}): Promise<any> {
    this.calls.push(op);
    this.args.push(args);
    if (this.hang) return new Promise(() => {});
    const a = this.answers[op];
    if (a instanceof Error) throw a;
    return a ?? {};
  }
}

test("the producer's changes since the last reply become a block for the assistant's message", async () => {
  const live = new FakeLive();
  live.answers["mirror.changes"] = { baseline: true, lines: ["Tempo 120 → 124 BPM", 'Track #9002 "Bass": muted'], read_id: 7 };
  expect(await new LiveMirror(live).changes()).toBe(
    'Since your last reply, the producer changed this in Live:\n- Tempo 120 → 124 BPM\n- Track #9002 "Bass": muted');
  // Live keeps the read as the new baseline only once the app has the lines.
  expect(live.calls).toEqual(["mirror.changes", "mirror.accept"]);
  expect(live.args).toEqual([{ mark: false }, { read_id: 7 }]);
});

test("no changes, no baseline yet, or a control surface without the mirror: nothing is added", async () => {
  const live = new FakeLive();
  live.answers["mirror.changes"] = { baseline: true, lines: [] };
  expect(await new LiveMirror(live).changes()).toBe("");
  live.answers["mirror.changes"] = { baseline: false, lines: [] };
  expect(await new LiveMirror(live).changes()).toBe("");
  live.answers["mirror.changes"] = Object.assign(new Error("unknown op mirror.changes"), { code: "BAD_OP" });
  expect(await new LiveMirror(live).changes()).toBe("");
});

test("after Live restarts (or its control surface reloads), the next message says track ids changed, once", async () => {
  const live = new FakeLive();
  live.answers["mirror.changes"] = { baseline: false, lines: [] };
  const m = new LiveMirror(live);
  live.emit("live-restarted");
  expect(await m.changes()).toMatch(/^Live restarted since your last reply, so track ids \(#n\) have changed: call get_set/);
  expect(await m.changes()).toBe("");
  m.idsChanged();
  expect(await m.changes()).toMatch(/track ids \(#n\) have changed/);
});

test("a slow read is given up after the time limit, so the message isn't held back", async () => {
  const live = new FakeLive();
  live.hang = true;
  const t = Date.now();
  expect(await new LiveMirror(live, 50).changes()).toBe("");
  expect(Date.now() - t).toBeLessThan(1000);
  expect(live.calls).toEqual(["mirror.changes"]); // never accepted: those changes come with the next message
});

test("after a reply that was stopped part-way, the list says it includes that reply's own changes", async () => {
  const live = new FakeLive();
  live.answers["mirror.changes"] = { baseline: true, lines: ["Tempo 120 → 124 BPM"], read_id: 1 };
  expect(await new LiveMirror(live).changes({ interrupted: true })).toBe(
    "Since your last reply (which was stopped part-way), this changed in Live, including what that reply itself changed:\n- Tempo 120 → 124 BPM");
});

test("mark keeps the set as it is now, and never throws", async () => {
  const live = new FakeLive();
  const m = new LiveMirror(live);
  await m.mark();
  live.answers["mirror.mark"] = new Error("Live isn't there");
  await m.mark();
  expect(live.calls).toEqual(["mirror.mark", "mirror.mark"]);
});

test("around an undo from History, Live keeps what the producer changed before it and takes the undo's result as the baseline", async () => {
  const live = new FakeLive();
  const m = new LiveMirror(live);
  await m.hold();
  await m.keep();
  expect(live.calls).toEqual(["mirror.mark", "mirror.mark"]);
  expect(live.args).toEqual([{ hold: true }, { keep: true }]);
  live.answers["mirror.mark"] = new Error("Live isn't there");
  await m.hold(); // never throws
  await m.keep();
});

test("the end of the assistant's turn goes to Live as turn_end (which keeps what the producer did meanwhile)", async () => {
  const live = new FakeLive();
  live.answers["mirror.turn_end"] = { during: [] };
  await new LiveMirror(live).turnEnd();
  live.answers["mirror.turn_end"] = new Error("Live isn't there");
  live.answers["mirror.mark"] = new Error("Live isn't there");
  await new LiveMirror(live).turnEnd(); // never throws
  expect(live.calls).toEqual(["mirror.turn_end", "mirror.turn_end", "mirror.mark"]);
});

test("a control surface without turn_end (older, or not restarted yet) still gets its baseline at turn end", async () => {
  const live = new FakeLive();
  live.answers["mirror.turn_end"] = Object.assign(new Error("unknown op 'mirror.turn_end'"), { code: "UNKNOWN_OP" });
  await new LiveMirror(live).turnEnd();
  expect(live.calls).toEqual(["mirror.turn_end", "mirror.mark"]);
});

test("edits made while the assistant worked come first, under their own heading; the read is accepted only when used", async () => {
  const live = new FakeLive();
  live.answers["mirror.changes"] = { baseline: true, lines: ["Tempo 120 → 124 BPM"], during: ['Track #9 "Kick": soloed'], read_id: 3 };
  const r = await new LiveMirror(live).read();
  expect(r.text).toBe('While you were replying, the producer also changed this in Live:\n- Track #9 "Kick": soloed\n'
    + "Since your last reply, the producer changed this in Live:\n- Tempo 120 → 124 BPM");
  expect(live.calls).toEqual(["mirror.changes"]);
  r.accept();
  r.accept(); // once
  expect(live.calls).toEqual(["mirror.changes", "mirror.accept"]);
  expect(live.args[1]).toEqual({ read_id: 3 });
});
