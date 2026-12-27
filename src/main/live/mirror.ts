// The app's side of the set mirror. The control surface keeps a read of the set: the app marks it at the end of every
// turn (and when an assistant starts, and around each undo from History), and each new message asks what changed
// since. Those are the producer's own edits by hand, since the assistant's changes (and the undos) are in the mark, so
// the assistant starts from what they did.
export const CHANGES_HEADER = "Since your last reply, the producer changed this in Live:";
export const DURING_HEADER = "While you were replying, the producer also changed this in Live:";
export const INTERRUPTED_HEADER = "Since your last reply (which was stopped part-way), this changed in Live, including what that reply itself changed:";
export const IDS_CHANGED = "Live restarted since your last reply, so track ids (#n) have changed: call get_set before using one.";

interface MirrorLive {
  call(op: string, args?: object, timeoutMs?: number): Promise<any>;
  on(event: "live-restarted", cb: () => void): unknown;
}

export class LiveMirror {
  private idsStale = false;

  /** `limitMs`: how long a message waits for the read before it goes without it. */
  constructor(private live: MirrorLive, private limitMs = 2500) {
    live.on("live-restarted", () => this.idsChanged());
  }

  /** Live restarted, or its control surface reloaded: every #id the assistant has seen is gone. */
  idsChanged(): void {
    this.idsStale = true;
  }

  /** Keep the set as it is now as the baseline, with nothing left to be said (a new chat). Never throws. */
  async mark(): Promise<void> {
    try {
      await this.live.call("mirror.mark", {}, 30_000);
    } catch { /* the next message's read sets a baseline */ }
  }

  /** Before an undo from History changes the set: Live keeps what changed since the baseline (the producer's) for the
   * next message, and takes the set as it is now as the baseline. Never throws (an older control surface takes it as
   * a plain mark). */
  async hold(): Promise<void> {
    try {
      await this.live.call("mirror.mark", { hold: true }, 30_000);
    } catch { /* the next message's read sets a baseline */ }
  }

  /** After it: the set as the undo left it is the baseline (what it put back isn't the producer's edit), and what Live
   * kept to be said stays. Never throws. */
  async keep(): Promise<void> {
    try {
      await this.live.call("mirror.mark", { keep: true }, 30_000);
    } catch { /* the next message's read sets a baseline */ }
  }

  /** The assistant's turn ended: Live keeps what the producer changed meanwhile, then takes the set as the baseline. */
  async turnEnd(): Promise<void> {
    try {
      await this.live.call("mirror.turn_end", {}, 30_000);
    } catch {
      // A control surface without turn_end (older, or not restarted after an update): a plain mark, or the next
      // message would report the assistant's whole turn as the producer's.
      await this.mark();
    }
  }

  /**
   * The text that goes with the next message: what changed since the baseline, or "" (nothing, or no answer in time).
   * Live keeps its new read as the baseline only once the lines are here (mirror.accept): a read given up on leaves
   * the baseline, so those changes come with the next message instead of being lost. `interrupted`: the last reply
   * was stopped part-way and its turn closed only now, so the list also holds what that reply changed.
   */
  async changes(opts: { interrupted?: boolean } = {}): Promise<string> {
    const r = await this.read(opts);
    r.accept();
    return r.text;
  }

  /**
   * Like changes(), but Live keeps its baseline (and the "while you were replying" lines, and the ids note) until
   * accept() is called: a message the producer stops before it goes leaves all of it for the next one.
   */
  async read(opts: { interrupted?: boolean } = {}): Promise<{ text: string; accept: () => void }> {
    const stale = this.idsStale;
    let lines: string[] = [];
    let during: string[] = [];
    let readId: number | null = null;
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((l): l is string => typeof l === "string") : []);
    try {
      const r = await within(this.live.call("mirror.changes", { mark: false }, this.limitMs + 1000), this.limitMs);
      if (r && typeof r.read_id === "number") readId = r.read_id;
      if (r?.baseline) lines = strings(r.lines);
      if (r) during = strings(r.during);
    } catch { /* an older control surface, or Live gone: the message goes without it */ }
    const out: string[] = [];
    if (stale) out.push(IDS_CHANGED);
    if (during.length) out.push([DURING_HEADER, ...during.map((l) => `- ${l}`)].join("\n"));
    if (lines.length) out.push([opts.interrupted ? INTERRUPTED_HEADER : CHANGES_HEADER, ...lines.map((l) => `- ${l}`)].join("\n"));
    let done = false;
    const accept = () => {
      if (done) return;
      done = true;
      if (stale) this.idsStale = false;
      if (readId !== null) void this.live.call("mirror.accept", { read_id: readId }, 30_000).catch(() => {});
    };
    return { text: out.join("\n"), accept };
  }
}

function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}
