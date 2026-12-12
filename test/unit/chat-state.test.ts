import { describe, expect, it } from "vitest";
import { applyChatEvent, emptyChat, isChatDecision, MAX_ITEMS, MAX_OUTPUT, QueueWatch, restoreDraft, toolLabel, type ChatEvent, type ChatState, type QueuedMessage } from "../../src/shared/chat";

const run = (events: ChatEvent[], s: ChatState = emptyChat()) => events.reduce(applyChatEvent, s);
const user = (id = "u1"): ChatEvent => ({ type: "user", id, at: 1, text: "hi", files: [] });

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object") { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
}

describe("chat reducer", () => {
  it("a user message then streamed text builds one exchange", () => {
    const s = run([user(), { type: "text", id: "t1", delta: "Hel" }, { type: "text", id: "t1", delta: "lo" }]);
    expect(s.items).toHaveLength(2);
    expect(s.items[1].parts).toEqual([{ kind: "text", id: "t1", text: "Hello" }]);
    expect(s.working).toBe(true);
  });

  it("turn-end closes running tools and pending questions", () => {
    const s = run([user(), { type: "tool", id: "x", name: "set_tempo" },
      { type: "permission", id: "p", title: "Allow?", detail: "", canAlways: true }, { type: "turn-end", stopped: true }]);
    const parts = s.items[1].parts;
    expect(parts.find((p) => p.kind === "tool")).toMatchObject({ status: "stopped" });
    expect(parts.find((p) => p.kind === "permission")).toMatchObject({ status: "expired" });
    expect(parts[parts.length - 1].kind).toBe("stopped");
    expect(s.working).toBe(false);
  });

  it("exited: the assistant is gone, so nothing can be sent until it starts again", () => {
    const s = run([{ type: "ready", model: "m" }, user(), { type: "turn-end", stopped: true }, { type: "exited" }]);
    expect(s).toMatchObject({ ready: false, working: false, exited: true });
    expect(emptyChat().exited).toBe(false);
    expect(run([{ type: "ready", model: "m" }], s)).toMatchObject({ ready: true, exited: false });
  });

  it("a queued message waits at the end, and becomes a message in the reply when the assistant reads it", () => {
    const q: ChatEvent = { type: "queued", id: "q1", at: 2, text: "also this", files: [], step: true, cancellable: true };
    let s = run([user(), { type: "text", id: "t1", text: "Working" }, q]);
    expect(s.queued).toEqual([{ id: "q1", at: 2, text: "also this", files: [], step: true, cancellable: true }]);
    expect(s.items).toHaveLength(2);
    s = run([{ type: "queued", id: "q1", at: 2, text: "also this", files: [], step: false, cancellable: true }], s); // the same one again: updated
    expect(s.queued).toEqual([{ id: "q1", at: 2, text: "also this", files: [], step: false, cancellable: true }]);
    s = run([{ type: "user", id: "q1", at: 2, text: "also this", files: [] }, { type: "text", id: "t2", text: "On it" }], s);
    expect(s.queued).toEqual([]);
    expect(s.items.map((i) => i.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(s.items[2]).toMatchObject({ id: "q1", text: "also this" });
    expect(s.items[3].parts).toEqual([{ kind: "text", id: "t2", text: "On it" }]);
    expect(s.working).toBe(true);
  });

  it("unqueued takes a waiting message away; exited drops them all", () => {
    const q = (id: string): ChatEvent => ({ type: "queued", id, at: 2, text: id, files: [], step: false, cancellable: true });
    let s = run([user(), q("a"), q("b"), { type: "unqueued", ids: ["a"] }]);
    expect(s.queued.map((x) => x.id)).toEqual(["b"]);
    s = run([{ type: "exited" }], s);
    expect(s.queued).toEqual([]);
  });

  it("QueueWatch: messages that leave the queue unread come back, in the order sent, whatever the window drew", () => {
    const q = (id: string): ChatEvent => ({ type: "queued", id, at: 2, text: id, files: [], step: true, cancellable: true });
    const w = new QueueWatch();
    const back = (events: ChatEvent[]) => events.flatMap((e) => w.event(e)).map((x) => x.id);
    expect(w.snapshot(emptyChat())).toEqual([]);
    // Queued and taken back between two renders: still known.
    expect(back([q("a"), q("b"), q("c"), q("b"), { type: "user", id: "b", at: 3, text: "b", files: [] }, { type: "unqueued", ids: ["a", "c"] }])).toEqual(["a", "c"]);
    expect(back([q("d"), q("e"), { type: "exited" }])).toEqual(["d", "e"]); // the assistant stopped
    // A new session: what the last one still had waiting comes back; what the new one has stays.
    back([q("f"), q("g")]);
    const next = run([user("u9"), q("g")]);
    expect(w.snapshot(next).map((x) => x.id)).toEqual(["f"]);
    expect(back([{ type: "unqueued", ids: ["g"] }])).toEqual(["g"]);
    expect(back([{ type: "unqueued", ids: ["zz"] }])).toEqual([]);
  });

  it("restoreDraft: what comes back stays one block in the box, in the order sent, however it arrives", () => {
    const m = (text: string, at: number): QueuedMessage => ({ id: text, at, text, files: [], step: true, cancellable: true });
    let r = restoreDraft("", null, [m("second", 2), m("third", 3)]);
    expect(r.draft).toBe("second\n\nthird");
    // One that comes back late (its assistant was slow to give it back) joins the block in its place.
    r = restoreDraft("", null, [m("second", 2)]);
    r = restoreDraft(r.draft, r.restored, [m("third", 3)]);
    expect(r.draft).toBe("second\n\nthird");
    r = restoreDraft("third", { msgs: [m("third", 3)], text: "third" }, [m("second", 2)]);
    expect(r.draft).toBe("second\n\nthird");
    // What's typed after the block stays after it; a box changed since starts a new block ahead of what's there.
    r = restoreDraft("first\nhello", { msgs: [m("first", 1)], text: "first" }, [m("fourth", 4)]);
    expect(r.draft).toBe("first\n\nfourth\nhello");
    r = restoreDraft("my own words", { msgs: [m("first", 1)], text: "first" }, [m("fourth", 4)]);
    expect(r.draft).toBe("fourth\nmy own words");
    expect(restoreDraft("", { msgs: [], text: "" }, [m("x", 5)]).draft).toBe("x");
  });

  it("a finished tool never goes back to running", () => {
    const s = run([user(), { type: "tool", id: "x", name: "n", status: "done" }, { type: "tool", id: "x", status: "running" }]);
    expect(s.items[1].parts[0]).toMatchObject({ status: "done" });
  });

  it("tool output and the item list are capped", () => {
    const s = run([user(), { type: "tool", id: "x", name: "n", output: "a".repeat(10000) }]);
    const tool = s.items[1].parts[0];
    expect(tool.kind === "tool" && tool.output.length).toBeLessThanOrEqual(MAX_OUTPUT + 1);
    const many = run(Array.from({ length: 400 }, (_, i) => user(`u${i}`)));
    expect(many.items.length).toBe(MAX_ITEMS);
  });

  it("the reducer doesn't mutate its input", () => {
    let s = deepFreeze(emptyChat());
    const events: ChatEvent[] = [{ type: "ready", model: "m" }, user(), { type: "text", id: "t", delta: "a" },
      { type: "thinking", id: "k", text: "b" }, { type: "tool", id: "x", name: "n" },
      { type: "permission", id: "p", title: "t", detail: "", canAlways: false }, { type: "permission-done", id: "p", status: "allowed" },
      { type: "error", text: "no" }, { type: "model", model: null }, { type: "turn-end", stopped: false }];
    for (const e of events) s = deepFreeze(applyChatEvent(s, e));
    expect(s.working).toBe(false);
  });

  it("assistant ids stay unique after the cap", () => {
    const s = run(Array.from({ length: 301 }, (_, i): ChatEvent[] => [user(`u${i}`), { type: "text", id: `t${i}`, delta: "x" }]).flat());
    const ids = s.items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("permission-done for an unknown id changes nothing", () => {
    const before = run([user(), { type: "text", id: "t", delta: "a" }]);
    expect(applyChatEvent(before, { type: "permission-done", id: "nope", status: "allowed" })).toEqual(before);
    const empty = emptyChat();
    expect(applyChatEvent(empty, { type: "permission-done", id: "nope", status: "allowed" })).toEqual(empty);
  });

  it("a finished question keeps its status", () => {
    const s = run([user(), { type: "permission", id: "p", title: "t", detail: "", canAlways: false },
      { type: "turn-end", stopped: false }, { type: "permission-done", id: "p", status: "allowed" }]);
    expect(s.items[1].parts[0]).toMatchObject({ status: "expired" });
  });

  it("toolLabel turns tool names into words", () => {
    expect(toolLabel("mcp__audial-live__set_tempo")).toBe("Set tempo");
    expect(toolLabel("audial-live_delete_tracks")).toBe("Delete tracks");
    expect(toolLabel("analyzeAudio")).toBe("Analyze audio");
  });
});

describe("isChatDecision", () => {
  it("accepts only the three answers a card offers", () => {
    for (const d of ["once", "always", "deny"]) expect(isChatDecision(d)).toBe(true);
    for (const d of ["allow", "ONCE", "", null, undefined, 1, { decision: "once" }, ["once"]]) expect(isChatDecision(d)).toBe(false);
  });
});

