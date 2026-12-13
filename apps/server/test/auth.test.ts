import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session.js";
import { as, call, newGuest, startTestServer, type TestServer } from "./helpers.js";

describe("guest sessions", () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startTestServer();
  });
  afterAll(async () => {
    await s.close();
  });

  it("creates a user + session, sets a hardened cookie and returns the token once", async () => {
    const r = await call(s.baseUrl, "POST", "/api/session/guest", { displayName: "Ada", avatarColour: "#2fb4f8" });
    expect(r.status).toBe(201);
    expect(r.body.identity).toMatchObject({ displayName: "Ada", kind: "guest", avatarColour: "#2FB4F8" });
    expect(r.body.avatar).toEqual({ body: "bean", hat: "none", face: "dots" });
    expect(r.body.token).toMatch(/^bps_[A-Za-z0-9_-]{43}$/);
    const cookie = r.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^bp_session=bps_/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).not.toMatch(/Secure/); // http origin in tests; https origins get Secure + __Host- prefix

    // Only the hash is stored.
    const rows = await s.db.query(`SELECT token_hash FROM sessions WHERE user_id = $1`, [r.body.identity.userId]);
    expect(rows.rows[0]!.token_hash.equals(createHash("sha256").update(r.body.token).digest())).toBe(true);
    const dump = await s.db.query(`SELECT row_to_json(s)::text AS j FROM sessions s`);
    expect(dump.rows.map((x) => x.j).join()).not.toContain(r.body.token.slice(4));
  });

  it("identity survives refresh (cookie) and works for Bearer clients", async () => {
    const g = await newGuest(s.baseUrl, "Bo");
    const viaCookie = await call(s.baseUrl, "GET", "/api/session", undefined, { cookie: g.cookie });
    expect(viaCookie.status).toBe(200);
    expect(viaCookie.body.identity.userId).toBe(g.userId);
    expect(viaCookie.body.session.via).toBe("cookie");
    const viaBearer = await as(s.baseUrl, g).get("/api/session");
    expect(viaBearer.body.session.via).toBe("bearer");
    // A second guest POST on the same device keeps the same identity and issues no new token.
    const again = await call(s.baseUrl, "POST", "/api/session/guest", { displayName: "Other" }, { cookie: g.cookie });
    expect(again.status).toBe(200);
    expect(again.body.identity.userId).toBe(g.userId);
    expect(again.body.token).toBeUndefined();
  });

  it("rejects missing, malformed and unknown tokens", async () => {
    expect((await call(s.baseUrl, "GET", "/api/session")).status).toBe(401);
    expect((await call(s.baseUrl, "GET", "/api/session", undefined, { token: "nonsense" })).status).toBe(401);
    const r = await call(s.baseUrl, "GET", "/api/session", undefined, { token: `bps_${"A".repeat(43)}` });
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: { code: "unauthenticated", message: expect.any(String) } });
  });

  it("rotates: new token works, old token is dead", async () => {
    const g = await newGuest(s.baseUrl);
    const rot = await as(s.baseUrl, g).post("/api/session/rotate");
    expect(rot.status).toBe(200);
    expect(rot.body.token).not.toBe(g.token);
    expect(rot.body.identity.userId).toBe(g.userId);
    expect((await as(s.baseUrl, g).get("/api/session")).status).toBe(401);
    expect((await call(s.baseUrl, "GET", "/api/session", undefined, { token: rot.body.token })).status).toBe(200);
  });

  it("logout revokes the session and clears the cookie; revoke-others ends other devices", async () => {
    const g = await newGuest(s.baseUrl);
    const other = await as(s.baseUrl, g).post("/api/session/rotate"); // second token for the same user
    const out = await call(s.baseUrl, "POST", "/api/session/logout", {}, { token: other.body.token });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toMatch(/bp_session=;/);
    expect((await call(s.baseUrl, "GET", "/api/session", undefined, { token: other.body.token })).status).toBe(401);

    const h = await newGuest(s.baseUrl);
    const otherDevice = await createSession(s.db, { userId: h.userId, ttlDays: 1 });
    expect((await call(s.baseUrl, "GET", "/api/session", undefined, { token: otherDevice.token })).status).toBe(200);
    const revoked = await as(s.baseUrl, h).post("/api/session/revoke-others");
    expect(revoked.body).toEqual({ revoked: 1 });
    expect((await call(s.baseUrl, "GET", "/api/session", undefined, { token: otherDevice.token })).status).toBe(401);
    expect((await as(s.baseUrl, h).get("/api/session")).status).toBe(200);
  });

  it("validates profile updates against the colour palette and avatar allow-list", async () => {
    const g = await newGuest(s.baseUrl);
    const ok = await as(s.baseUrl, g).patch("/api/me/profile", { displayName: "New Name", avatarColour: "#9866F3", avatar: { body: "orb", hat: "crown", face: "visor" } });
    expect(ok.status).toBe(200);
    expect(ok.body.identity).toMatchObject({ displayName: "New Name", avatarColour: "#9866F3" });
    expect(ok.body.avatar).toEqual({ body: "orb", hat: "crown", face: "visor" });
    const badColour = await as(s.baseUrl, g).patch("/api/me/profile", { avatarColour: "#123456" });
    expect(badColour.status).toBe(400);
    expect(badColour.body.error.code).toBe("invalidRequest");
    expect((await as(s.baseUrl, g).patch("/api/me/profile", { avatar: { body: "orb", hat: "tophat", face: "visor" } })).status).toBe(400);
    expect((await as(s.baseUrl, g).patch("/api/me/profile", { isAdmin: true })).status).toBe(400);
    expect((await as(s.baseUrl, g).patch("/api/me/profile", {})).status).toBe(400);
  });
});

describe("recovery links (durable sign-in for owners)", () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startTestServer();
  });
  afterAll(async () => {
    await s.close();
  });

  it("are for owners only", async () => {
    const g = await newGuest(s.baseUrl);
    const r = await as(s.baseUrl, g).post("/api/me/recovery-links");
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("notAnOwner");
  });

  it("restore the same identity on another device exactly once", async () => {
    const owner = await newGuest(s.baseUrl, "Owner");
    await as(s.baseUrl, owner).post("/api/worlds", { title: "Mine" });
    const link = await as(s.baseUrl, owner).post("/api/me/recovery-links");
    expect(link.status).toBe(201);
    expect(link.body.url).toBe(`${s.config.appOrigin}/recover#${link.body.token}`);
    const stored = await s.db.query(`SELECT token_hash FROM recovery_links`);
    expect(stored.rows[0]!.token_hash.equals(createHash("sha256").update(link.body.token).digest())).toBe(true);

    // "Other device": a different guest redeems → becomes the owner; their guest session ends.
    const device = await newGuest(s.baseUrl, "Phone guest");
    const redeemed = await as(s.baseUrl, device).post("/api/session/recover", { token: link.body.token });
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.identity.userId).toBe(owner.userId);
    expect(redeemed.body.identity.kind).toBe("account");
    expect((await as(s.baseUrl, device).get("/api/session")).status).toBe(401);
    const me = await call(s.baseUrl, "GET", "/api/worlds", undefined, { token: redeemed.body.token });
    expect(me.body.worlds.map((w: { title: string }) => w.title)).toEqual(["Mine"]);

    const again = await call(s.baseUrl, "POST", "/api/session/recover", { token: link.body.token });
    expect(again.status).toBe(410);
    expect(again.body.error.code).toBe("recoveryLinkUsed");
  });

  it("expire, and only the newest link is valid", async () => {
    const owner = await newGuest(s.baseUrl, "Owner2");
    await as(s.baseUrl, owner).post("/api/worlds", { title: "W" });
    const first = await as(s.baseUrl, owner).post("/api/me/recovery-links");
    const second = await as(s.baseUrl, owner).post("/api/me/recovery-links");
    expect((await call(s.baseUrl, "POST", "/api/session/recover", { token: first.body.token })).body.error.code).toBe("recoveryLinkInvalid");
    await s.db.query(`UPDATE recovery_links SET expires_at = now() - interval '1 second' WHERE used_at IS NULL AND revoked_at IS NULL`);
    const expired = await call(s.baseUrl, "POST", "/api/session/recover", { token: second.body.token });
    expect(expired.status).toBe(410);
    expect(expired.body.error.code).toBe("recoveryLinkExpired");
    expect((await call(s.baseUrl, "POST", "/api/session/recover", { token: `bpr_${"x".repeat(43)}` })).status).toBe(404);
  });
});
