import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, newGuest, startTestServer, type Guest, type TestServer } from "./helpers.js";

describe("invites", () => {
  let s: TestServer;
  let owner: Guest;
  let worldId: string;
  const invite = async (body: Record<string, unknown>) => as(s.baseUrl, owner).post(`/api/worlds/${worldId}/invites`, { expiresInSec: 3600, maxUses: 5, ...body });
  const roleOf = async (userId: string) =>
    (await s.db.query(`SELECT role FROM memberships WHERE world_id = $1 AND user_id = $2`, [worldId, userId])).rows[0]?.role ?? null;

  beforeAll(async () => {
    s = await startTestServer();
    owner = await newGuest(s.baseUrl, "Owner");
    worldId = (await as(s.baseUrl, owner).post("/api/worlds", { title: "Invite World" })).body.worldId;
  });
  afterAll(async () => {
    await s.close();
  });

  it("create returns the code once (in a URL fragment) and stores only its hash", async () => {
    const r = await invite({ role: "builder" });
    expect(r.status).toBe(201);
    expect(r.body.token).toMatch(/^bpi_[A-Za-z0-9_-]{43}$/);
    expect(r.body.url).toBe(`${s.config.appOrigin}/join#${r.body.token}`);
    expect(r.body.invite).toMatchObject({ worldId, role: "builder", uses: 0, maxUses: 5, revoked: false, createdBy: owner.userId });
    const row = await s.db.query(`SELECT code_hash, row_to_json(i)::text AS j FROM invites i WHERE id = $1`, [r.body.invite.inviteId]);
    expect(row.rows[0]!.code_hash.equals(createHash("sha256").update(r.body.token).digest())).toBe(true);
    expect(row.rows[0]!.j).not.toContain(r.body.token.slice(4));
    const list = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/invites`);
    expect(JSON.stringify(list.body)).not.toContain(r.body.token);
  });

  it("cannot invite an owner, and validates lifetime/max uses", async () => {
    expect((await invite({ role: "owner" })).status).toBe(400);
    expect((await invite({ role: "player", expiresInSec: 10 })).status).toBe(400);
    expect((await invite({ role: "player", maxUses: 0 })).status).toBe(400);
  });

  it("redeem grants membership; inspect shows the card without consuming", async () => {
    const r = await invite({ role: "player" });
    const g = await newGuest(s.baseUrl, "Pat");
    const card = await as(s.baseUrl, g).post("/api/invites/inspect", { token: r.body.token });
    expect(card.body).toMatchObject({ worldId, worldTitle: "Invite World", ownerName: "Owner", role: "player" });
    const red = await as(s.baseUrl, g).post("/api/invites/redeem", { token: r.body.token });
    expect(red.status).toBe(200);
    expect(red.body).toEqual({ worldId, role: "player" });
    expect(await roleOf(g.userId)).toBe("player");
    const after = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/invites`)).body.invites.find((i: { inviteId: string }) => i.inviteId === r.body.invite.inviteId);
    expect(after.uses).toBe(1);
  });

  it("never downgrades an existing higher role (and does not consume a use)", async () => {
    const b = await invite({ role: "builder" });
    const g = await newGuest(s.baseUrl);
    await as(s.baseUrl, g).post("/api/invites/redeem", { token: b.body.token });
    const spect = await invite({ role: "spectator" });
    const red = await as(s.baseUrl, g).post("/api/invites/redeem", { token: spect.body.token });
    expect(red.body).toEqual({ worldId, role: "builder" });
    expect(await roleOf(g.userId)).toBe("builder");
    const ownerRedeem = await as(s.baseUrl, owner).post("/api/invites/redeem", { token: spect.body.token });
    expect(ownerRedeem.body.role).toBe("owner");
    const row = await s.db.query(`SELECT uses FROM invites WHERE id = $1`, [spect.body.invite.inviteId]);
    expect(row.rows[0]!.uses).toBe(0);
  });

  it("upgrades a lower role", async () => {
    const sp = await invite({ role: "spectator" });
    const bu = await invite({ role: "builder" });
    const g = await newGuest(s.baseUrl);
    await as(s.baseUrl, g).post("/api/invites/redeem", { token: sp.body.token });
    await as(s.baseUrl, g).post("/api/invites/redeem", { token: bu.body.token });
    expect(await roleOf(g.userId)).toBe("builder");
  });

  it("expired, revoked, used-up and unknown codes fail precisely", async () => {
    const exp = await invite({ role: "player" });
    await s.db.query(`UPDATE invites SET expires_at = now() - interval '1 second' WHERE id = $1`, [exp.body.invite.inviteId]);
    const g = await newGuest(s.baseUrl);
    const e1 = await as(s.baseUrl, g).post("/api/invites/redeem", { token: exp.body.token });
    expect([e1.status, e1.body.error.code]).toEqual([410, "inviteExpired"]);

    const rev = await invite({ role: "player" });
    const rv = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/invites/${rev.body.invite.inviteId}/revoke`);
    expect(rv.body.invite.revoked).toBe(true);
    const e2 = await as(s.baseUrl, g).post("/api/invites/redeem", { token: rev.body.token });
    expect([e2.status, e2.body.error.code]).toEqual([410, "inviteRevoked"]);

    const one = await invite({ role: "player", maxUses: 1 });
    expect((await as(s.baseUrl, g).post("/api/invites/redeem", { token: one.body.token })).status).toBe(200);
    const g2 = await newGuest(s.baseUrl);
    const e3 = await as(s.baseUrl, g2).post("/api/invites/redeem", { token: one.body.token });
    expect([e3.status, e3.body.error.code]).toEqual([410, "inviteUsedUp"]);

    const e4 = await as(s.baseUrl, g2).post("/api/invites/redeem", { token: `bpi_${"Z".repeat(43)}` });
    expect([e4.status, e4.body.error.code]).toEqual([404, "inviteNotFound"]);
    expect(await roleOf(g2.userId)).toBeNull();
  });

  it("concurrent redemptions never exceed max uses", async () => {
    const two = await invite({ role: "player", maxUses: 2 });
    const guests = await Promise.all(Array.from({ length: 6 }, (_, i) => newGuest(s.baseUrl, `Racer ${i}`)));
    const results = await Promise.all(guests.map((g) => as(s.baseUrl, g).post("/api/invites/redeem", { token: two.body.token })));
    expect(results.filter((r) => r.status === 200).length).toBe(2);
    expect(results.filter((r) => r.status === 410).length).toBe(4);
  });

  it("redemption is rate limited", async () => {
    const limited = await startTestServer({ rateLimits: { inviteRedeem: { capacity: 3, refillPerSec: 0.001 } } });
    try {
      const g = await newGuest(limited.baseUrl);
      const codes = [];
      for (let i = 0; i < 4; i++) codes.push(await as(limited.baseUrl, g).post("/api/invites/redeem", { token: `bpi_${"Q".repeat(43)}` }));
      expect(codes.map((r) => r.status)).toEqual([404, 404, 404, 429]);
      expect(codes[3]!.headers.get("retry-after")).toMatch(/^\d+$/);
      expect(codes[3]!.body.error.code).toBe("rateLimited");
    } finally {
      await limited.close();
    }
  });
});
