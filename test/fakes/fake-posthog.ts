// A stand-in for PostHog behind audialmusic.ai's /a7r proxy: it records every batch the app sends. The tests point
// the app at it with AUDIAL_TELEMETRY_HOST, so nothing ever reaches the real PostHog.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface PostedEvent { uuid: string; event: string; distinct_id: string; timestamp: string; properties: Record<string, any> }

export class FakePostHog {
  server: http.Server | null = null;
  base = "";
  /** Every request, as it arrived (the raw body too: the tests search it for anything that mustn't be there). */
  requests: { method: string; url: string; raw: string; body: any }[] = [];
  /** The status to answer with (200: accepted). */
  status = 200;

  get host(): string { return `${this.base}/a7r`; }
  get events(): PostedEvent[] {
    return this.requests.filter((r) => r.url === "/a7r/batch" && this.okAt(r)).flatMap((r) => r.body?.batch ?? []);
  }
  private answered = new Map<object, number>();
  private okAt(r: object): boolean { return this.answered.get(r) === 200; }
  names(): string[] { return this.events.map((e) => e.event); }
  raw(): string { return this.requests.map((r) => r.raw).join("\n"); }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        let body: any = null;
        try { body = JSON.parse(raw); } catch { /* recorded raw */ }
        const r = { method: req.method!, url: req.url!, raw, body };
        this.requests.push(r);
        this.answered.set(r, this.status);
        res.writeHead(this.status, { "content-type": "application/json" });
        res.end(this.status === 200 ? '{"status":"Ok"}' : '{"error":"no"}');
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server!.close(() => r()));
  }
}
