import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_ORIGIN, as, call, newGuest, startTestServer, type TestServer } from "./helpers.js";

describe("HTTP security", () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startTestServer({ env: { ALLOWED_ORIGINS: "http://tools.test" } });
  });
  afterAll(async () => {
    await s.close();
  });

  it("CORS: allow-listed origins get credentialed CORS; others get nothing and preflight 403", async () => {
    const ok = await call(s.baseUrl, "OPTIONS", "/api/worlds", undefined, { origin: APP_ORIGIN, headers: { "access-control-request-method": "POST" } });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
    expect(ok.headers.get("access-control-allow-credentials")).toBe("true");
    const extra = await call(s.baseUrl, "GET", "/api/health", undefined, { origin: "http://tools.test" });
    expect(extra.headers.get("access-control-allow-origin")).toBe("http://tools.test");
    const evil = await call(s.baseUrl, "OPTIONS", "/api/worlds", undefined, { origin: "http://evil.test", headers: { "access-control-request-method": "POST" } });
    expect(evil.status).toBe(403);
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    const evilGet = await call(s.baseUrl, "GET", "/api/health", undefined, { origin: "http://evil.test" });
    expect(evilGet.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("CSRF: cookie-authenticated mutations need an allowed Origin", async () => {
    const g = await newGuest(s.baseUrl);
    const noOrigin = await call(s.baseUrl, "POST", "/api/worlds", { title: "x" }, { cookie: g.cookie, origin: null });
    expect([noOrigin.status, noOrigin.body.error.code]).toEqual([403, "csrfOriginRequired"]);
    const evil = await call(s.baseUrl, "POST", "/api/worlds", { title: "x" }, { cookie: g.cookie, origin: "http://evil.test" });
    expect([evil.status, evil.body.error.code]).toEqual([403, "originNotAllowed"]);
    const evilReferer = await call(s.baseUrl, "POST", "/api/worlds", { title: "x" }, { cookie: g.cookie, origin: null, headers: { referer: "http://evil.test/page" } });
    expect(evilReferer.status).toBe(403);
    const good = await call(s.baseUrl, "POST", "/api/worlds", { title: "x" }, { cookie: g.cookie, origin: APP_ORIGIN });
    expect(good.status).toBe(201);
    // Bearer clients (no ambient credentials) need no Origin.
    expect((await call(s.baseUrl, "POST", "/api/worlds", { title: "y" }, { token: g.token, origin: null })).status).toBe(201);
    // A disallowed Origin is refused even with a Bearer token.
    expect((await call(s.baseUrl, "POST", "/api/worlds", { title: "z" }, { token: g.token, origin: "http://evil.test" })).status).toBe(403);
    // Safe methods are not affected.
    expect((await call(s.baseUrl, "GET", "/api/worlds", undefined, { cookie: g.cookie, origin: null })).status).toBe(200);
  });

  it("bodies must be JSON and small", async () => {
    const g = await newGuest(s.baseUrl);
    const form = await call(s.baseUrl, "POST", "/api/worlds", undefined, { token: g.token, rawBody: "title=x", contentType: "application/x-www-form-urlencoded" });
    expect([form.status, form.body.error.code]).toEqual([415, "unsupportedMediaType"]);
    const text = await call(s.baseUrl, "POST", "/api/worlds", undefined, { token: g.token, rawBody: '{"title":"x"}', contentType: "text/plain" });
    expect(text.status).toBe(415);
    const big = await call(s.baseUrl, "POST", "/api/worlds", { title: "x", description: "y".repeat(40_000) }, { token: g.token });
    expect([big.status, big.body.error.code]).toEqual([413, "payloadTooLarge"]);
    const broken = await call(s.baseUrl, "POST", "/api/worlds", undefined, { token: g.token, rawBody: "{nope" });
    expect([broken.status, broken.body.error.code]).toEqual([400, "invalidJson"]);
  });

  it("uniform errors, request ids, no-store and security headers", async () => {
    const r = await call(s.baseUrl, "GET", "/api/does-not-exist");
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: { code: "notFound", message: "No such API route." } });
    expect(r.headers.get("x-request-id")).toMatch(/^req_/);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-powered-by")).toBeNull();
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).toContain("ws://app.test");
    expect(csp).not.toContain("'unsafe-eval'");
    const echoed = await call(s.baseUrl, "GET", "/api/health", undefined, { headers: { "x-request-id": "client-req-123456" } });
    expect(echoed.headers.get("x-request-id")).toBe("client-req-123456");
  });

  it("logs never contain session tokens, invite codes or tickets", async () => {
    const g = await newGuest(s.baseUrl);
    const w = await as(s.baseUrl, g).post("/api/worlds", { title: "Logged" });
    const inv = await as(s.baseUrl, g).post(`/api/worlds/${w.body.worldId}/invites`, { role: "player", expiresInSec: 600, maxUses: 1 });
    const ticket = await as(s.baseUrl, g).post(`/api/worlds/${w.body.worldId}/room-ticket`, {});
    const g2 = await newGuest(s.baseUrl);
    await as(s.baseUrl, g2).post("/api/invites/redeem", { token: inv.body.token });
    const all = s.logs.join("\n");
    expect(s.logs.length).toBeGreaterThan(5);
    for (const secret of [g.token, g2.token, inv.body.token, ticket.body.ticket, s.config.session.secret]) {
      expect(all).not.toContain(secret);
    }
    const line = JSON.parse(s.logs.find((l) => l.includes('"msg":"request"'))!);
    expect(line).toMatchObject({ level: "info", requestId: expect.stringMatching(/^req_/), method: expect.any(String), status: expect.any(Number) });
  });

  it("public config reports provenance and never secrets; health checks the database", async () => {
    const cfg = await call(s.baseUrl, "GET", "/api/config/public");
    expect(cfg.status).toBe(200);
    expect(cfg.body.provenance).toMatchObject({ storage: { provider: "local", cloud: false }, ai: { provider: "fixture", fixture: true }, assets: { provider: "procedural" } });
    expect(cfg.body.playerColours).toHaveLength(8);
    expect(JSON.stringify(cfg.body)).not.toContain(s.config.session.secret);
    const health = await call(s.baseUrl, "GET", "/api/health");
    expect(health.body).toMatchObject({ status: "ok", db: "ok" });
  });
});

describe("rate limits", () => {
  it("per-IP limit returns 429 with Retry-After", async () => {
    const s = await startTestServer({ rateLimits: { perIp: { capacity: 5, refillPerSec: 0.01 } } });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) statuses.push((await call(s.baseUrl, "GET", "/api/health")).status);
      expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
      expect(statuses.slice(5)).toEqual([429, 429]);
      const r = await call(s.baseUrl, "GET", "/api/health");
      expect(r.headers.get("retry-after")).toMatch(/^\d+$/);
      expect(r.body.error.code).toBe("rateLimited");
    } finally {
      await s.close();
    }
  });

  it("per-user limit applies across IP-independent requests", async () => {
    const s = await startTestServer({ rateLimits: { perUser: { capacity: 3, refillPerSec: 0.01 } } });
    try {
      const g = await newGuest(s.baseUrl);
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await as(s.baseUrl, g).get("/api/session")).status);
      expect(statuses).toEqual([200, 200, 200, 429, 429]);
      // Another user is unaffected.
      const h = await newGuest(s.baseUrl);
      expect((await as(s.baseUrl, h).get("/api/session")).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it("guest creation is limited per IP", async () => {
    const s = await startTestServer({ rateLimits: { guestCreate: { capacity: 2, refillPerSec: 0.001 } } });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) statuses.push((await call(s.baseUrl, "POST", "/api/session/guest", { displayName: "x" })).status);
      expect(statuses).toEqual([201, 201, 429]);
    } finally {
      await s.close();
    }
  });
});
