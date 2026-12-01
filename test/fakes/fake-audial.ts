// A stand-in for Audial's API: device sign-in, whoami, allowance and revoke.
import http from "node:http";
import type { AddressInfo } from "node:net";

export class FakeAudial {
  server: http.Server | null = null;
  base = "";
  pendingPolls = 0;
  outcome: "approve" | "deny" | "expire" = "approve";
  key = "aud_0123456789abcdef_" + "k".repeat(32);
  userId = "uid-123";
  subscribed = true;
  remaining: number | null = null;
  revoked: string[] = [];
  requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: any; at: number }[] = [];

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : null;
        this.requests.push({ method: req.method!, url: req.url!, headers: req.headers, body: parsed, at: Date.now() });
        const send = (status: number, obj: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
        const authed = req.headers["x-api-key"] === this.key && !this.revoked.includes(this.key);
        switch (`${req.method} ${req.url}`) {
          case "POST /api/auth/device/code":
            return send(200, { device_code: "dev-1", user_code: "ABCD-EFGH", verification_uri: `${this.base}/device`,
              verification_uri_complete: `${this.base}/device?code=ABCD-EFGH`, expires_in: 600, interval: 0 });
          case "POST /api/auth/device/token":
            if (this.pendingPolls-- > 0) return send(400, { error: "authorization_pending" });
            if (this.outcome === "deny") return send(400, { error: "access_denied" });
            if (this.outcome === "expire") return send(400, { error: "expired_token" });
            return send(200, { api_key: this.key, user_id: this.userId, email: "maya@example.com", key_name: "Audial Assist on mac" });
          case "GET /api/functions/allowance":
            if (!authed || req.headers["x-user-id"] !== this.userId) return send(401, { error: "Unauthorized" });
            return send(200, this.subscribed ? { subscribed: true, total: 2, used: 0, remaining: null }
              : { subscribed: false, total: 2, used: 2 - (this.remaining ?? 0), remaining: this.remaining ?? 0 });
          case "POST /api/auth/revoke":
            if (authed) this.revoked.push(this.key);
            return send(200, { revoked: true });
          default:
            return send(404, { error: "not found" });
        }
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server!.close(() => r()));
  }
}
