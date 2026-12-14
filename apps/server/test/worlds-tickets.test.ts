import { createId } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTicketReplayGuard, mintRoomTicket, roomTicketKey, verifyRoomTicket } from "../src/auth/room-ticket.js";
import { insertRelease } from "../src/db/repos/releases.js";
import { as, newGuest, startTestServer, type TestServer, worldWithRoles } from "./helpers.js";

const HASH = `sha256:${"a".repeat(64)}`;

describe("worlds", () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startTestServer();
  });
  afterAll(async () => {
    await s.close();
  });

  it("create → world + main branch + owner membership + storage disk", async () => {
    const g = await newGuest(s.baseUrl, "Maker");
    const r = await as(s.baseUrl, g).post("/api/worlds", { title: "  Castle Island ", prompt: "a castle on a hill", startEmpty: true, terrain: { kind: "island", seed: 7 } });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ worldId: expect.stringMatching(/^wld_/), branchId: "main", revision: 0, steps: [expect.objectContaining({ key: "disk", status: "done" })] });
    expect(s.storage.disks.get(r.body.worldId)).toMatchObject({ ownerId: g.userId, provider: "memory" });
    const got = await as(s.baseUrl, g).get(`/api/worlds/${r.body.worldId}`);
    expect(got.body.world).toMatchObject({ title: "Castle Island", role: "owner", startEmpty: true, createdFromPrompt: "a castle on a hill", storage: { provider: "memory" } });
    expect(got.body.branches).toEqual([{ branchId: "main", name: "Main", headRevision: 0, headRevisionId: null }]);
    const list = await as(s.baseUrl, g).get("/api/worlds");
    expect(list.body.worlds[0]).toMatchObject({ worldId: r.body.worldId, role: "owner", ownerName: "Maker", headRevision: 0, thumbnail: null, currentPlayers: 0 });
  });

  it("rejects unknown fields and bad titles with the uniform error format", async () => {
    const g = await newGuest(s.baseUrl);
    const r = await as(s.baseUrl, g).post("/api/worlds", { title: "", hack: 1 });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("invalidRequest");
    expect(r.body.error.details.length).toBeGreaterThan(0);
    expect(JSON.stringify(r.body)).not.toMatch(/at .*\.ts/);
  });

  it("storage failure creates nothing", async () => {
    const g = await newGuest(s.baseUrl);
    s.storage.failNext = true;
    const r = await as(s.baseUrl, g).post("/api/worlds", { title: "Doomed" });
    expect([r.status, r.body.error.code]).toEqual([503, "storageUnavailable"]);
    expect((await as(s.baseUrl, g).get("/api/worlds")).body.worlds).toEqual([]);
  });
});

describe("room tickets", () => {
  let s: TestServer;
  let key: Buffer;
  beforeAll(async () => {
    s = await startTestServer();
    key = roomTicketKey(s.config.session.secret);
  });
  afterAll(async () => {
    await s.close();
  });

  it("API-minted tickets verify with the expected claims", async () => {
    const w = await worldWithRoles(s.baseUrl);
    const r = await as(s.baseUrl, w.builder).post(`/api/worlds/${w.worldId}/room-ticket`, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ worldId: w.worldId, branchId: "main", role: "builder", target: { kind: "draft" } });
    const v = verifyRoomTicket(r.body.ticket, key, { worldId: w.worldId, branchId: "main", releaseId: null });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.claims).toMatchObject({ sub: w.builder.userId, worldId: w.worldId, role: "builder", displayName: "builder" });
    expect(v.claims.exp - v.claims.iat).toBe(s.config.roomTicketTtlSec);
    expect(v.claims.sid).toMatch(/^ses_/);
    // Unknown branch → 404; a ticket is never minted for a world you cannot see.
    expect((await as(s.baseUrl, w.builder).post(`/api/worlds/${w.worldId}/room-ticket`, { branchId: "nope" })).status).toBe(404);
    expect((await as(s.baseUrl, w.stranger).post(`/api/worlds/${w.worldId}/room-ticket`, {})).status).toBe(404);
  });

  const base = {
    sub: "usr_a",
    displayName: "A",
    worldId: "wld_a",
    branchId: "main",
    role: "builder" as const,
    sid: "ses_a",
    target: { kind: "draft" as const },
    avatarColour: "#F04C12",
    avatar: { body: "bean", hat: "none", face: "dots" },
  };

  it("rejects tampering, wrong key, expiry, wrong world/branch/target and garbage", () => {
    const now = 1_800_000_000_000;
    const { ticket } = mintRoomTicket(key, base, { ttlSec: 60, nowMs: now });
    expect(verifyRoomTicket(ticket, key, { worldId: "wld_a", branchId: "main", nowMs: now }).ok).toBe(true);

    const [p, payload, sig] = ticket.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), role: "owner" })).toString("base64url");
    expect(verifyRoomTicket(`${p}.${forged}.${sig}`, key, { nowMs: now })).toEqual({ ok: false, reason: "badSignature" });
    const flipped = sig!.slice(0, -2) + (sig!.endsWith("AA") ? "BB" : "AA");
    expect(verifyRoomTicket(`${p}.${payload}.${flipped}`, key, { nowMs: now })).toEqual({ ok: false, reason: "badSignature" });
    expect(verifyRoomTicket(ticket, roomTicketKey("another-secret".padEnd(40, "y")), { nowMs: now })).toEqual({ ok: false, reason: "badSignature" });
    expect(verifyRoomTicket(ticket, key, { nowMs: now + 61_000 })).toEqual({ ok: false, reason: "expired" });
    expect(verifyRoomTicket(ticket, key, { worldId: "wld_b", nowMs: now })).toEqual({ ok: false, reason: "wrongWorld" });
    expect(verifyRoomTicket(ticket, key, { branchId: "alt", nowMs: now })).toEqual({ ok: false, reason: "wrongBranch" });
    expect(verifyRoomTicket(ticket, key, { releaseId: "rel_x", nowMs: now })).toEqual({ ok: false, reason: "wrongTarget" });
    expect(verifyRoomTicket("v1.x", key).ok).toBe(false);
    expect(verifyRoomTicket(42, key).ok).toBe(false);
    expect(verifyRoomTicket("x".repeat(5000), key)).toEqual({ ok: false, reason: "malformed" });
  });

  it("replay guard accepts a ticket id once", () => {
    const guard = createTicketReplayGuard(() => 1_000_000);
    expect(guard.consume("tkt_1", 2000)).toBe(true);
    expect(guard.consume("tkt_1", 2000)).toBe(false);
  });

  it("a published-game play link grants no access to the original world", async () => {
    const w = await worldWithRoles(s.baseUrl);
    await s.db.query(`INSERT INTO revisions (world_id, branch_id, number, id, manifest_hash) VALUES ($1, 'main', 1, $2, $3)`, [w.worldId, `rev_${w.worldId}`, HASH]);
    const pub = await insertRelease(s.db, {
      id: createId("release"),
      worldId: w.worldId,
      branchId: "main",
      revision: 1,
      revisionId: `rev_${w.worldId}`,
      visibility: "link",
      remix: "none",
      scrubbedManifestHash: HASH,
      title: "The Game",
      publishedBy: w.owner.userId,
    });
    const priv = await insertRelease(s.db, { ...pub, id: createId("release"), visibility: "private", scrubbedManifestHash: HASH, publishedBy: w.owner.userId, title: "Secret" });

    const t = await as(s.baseUrl, w.stranger).post(`/api/releases/${pub.id}/room-ticket`, {});
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({ role: "player", target: { kind: "release", releaseId: pub.id } });
    const v = verifyRoomTicket(t.body.ticket, key, { releaseId: pub.id });
    expect(v.ok).toBe(true);
    // The release ticket cannot open the draft room …
    expect(verifyRoomTicket(t.body.ticket, key, { worldId: w.worldId, branchId: "main", releaseId: null })).toEqual({ ok: false, reason: "wrongTarget" });
    // … and the stranger still has no world access.
    expect((await as(s.baseUrl, w.stranger).get(`/api/worlds/${w.worldId}`)).status).toBe(404);
    expect((await as(s.baseUrl, w.stranger).post(`/api/worlds/${w.worldId}/room-ticket`, {})).status).toBe(404);
    // Private releases are for members only.
    expect((await as(s.baseUrl, w.stranger).post(`/api/releases/${priv.id}/room-ticket`, {})).status).toBe(404);
    expect((await as(s.baseUrl, w.spectator).post(`/api/releases/${priv.id}/room-ticket`, {})).status).toBe(200);
  });
});
