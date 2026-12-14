import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { roleCan, type ServerAction } from "../src/worlds/authorize.js";
import { as, newGuest, startTestServer, type Guest, type TestServer, worldWithRoles } from "./helpers.js";

type Who = "owner" | "builder" | "player" | "spectator" | "stranger";
const WHO: Who[] = ["owner", "builder", "player", "spectator", "stranger"];

/**
 * Every role × action on real routes. Each probe is non-destructive or re-creates its fixture.
 * Expected outcome is derived from the protocol permission matrix (`roleCan` wraps `can`).
 */
describe("permission matrix on real routes", () => {
  let s: TestServer;
  let w: Awaited<ReturnType<typeof worldWithRoles>>;
  let victim: Guest;

  beforeAll(async () => {
    s = await startTestServer();
    w = await worldWithRoles(s.baseUrl);
    victim = await newGuest(s.baseUrl, "Victim");
    const inv = await as(s.baseUrl, w.owner).post(`/api/worlds/${w.worldId}/invites`, { role: "player", expiresInSec: 3600, maxUses: 1 });
    await as(s.baseUrl, victim).post("/api/invites/redeem", { token: inv.body.token });
  });
  afterAll(async () => {
    await s.close();
  });

  const probes: Array<{ name: string; action: ServerAction; run: (g: Guest) => Promise<{ status: number }>; okStatus: number }> = [
    { name: "read world", action: "observe", okStatus: 200, run: (g) => as(s.baseUrl, g).get(`/api/worlds/${w.worldId}`) },
    { name: "list members", action: "observe", okStatus: 200, run: (g) => as(s.baseUrl, g).get(`/api/worlds/${w.worldId}/members`) },
    { name: "room ticket", action: "observe", okStatus: 200, run: (g) => as(s.baseUrl, g).post(`/api/worlds/${w.worldId}/room-ticket`, {}) },
    { name: "edit metadata (title)", action: "edit", okStatus: 200, run: (g) => as(s.baseUrl, g).patch(`/api/worlds/${w.worldId}`, { title: "Renamed" }) },
    { name: "change visibility", action: "changeVisibility", okStatus: 200, run: (g) => as(s.baseUrl, g).patch(`/api/worlds/${w.worldId}`, { visibility: "private" }) },
    {
      name: "create invite",
      action: "manageInvites",
      okStatus: 201,
      run: (g) => as(s.baseUrl, g).post(`/api/worlds/${w.worldId}/invites`, { role: "spectator", expiresInSec: 600, maxUses: 1 }),
    },
    { name: "list invites", action: "manageInvites", okStatus: 200, run: (g) => as(s.baseUrl, g).get(`/api/worlds/${w.worldId}/invites`) },
    {
      name: "change a role",
      action: "manageRoles",
      okStatus: 200,
      run: (g) => as(s.baseUrl, g).patch(`/api/worlds/${w.worldId}/members/${victim.userId}`, { role: "player" }),
    },
  ];

  for (const probe of probes) {
    for (const who of WHO) {
      const allowed = who !== "stranger" && roleCan(who, probe.action);
      it(`${who} ${allowed ? "can" : "cannot"} ${probe.name}`, async () => {
        const r = await probe.run(w[who]);
        if (allowed) expect(r.status).toBe(probe.okStatus);
        // Strangers learn nothing about a private world: 404, not 403.
        else expect(r.status).toBe(who === "stranger" ? 404 : 403);
      });
    }
  }

  it("non-owners cannot delete, transfer or remove members; the owner can", async () => {
    for (const who of ["builder", "player", "spectator"] as const) {
      expect((await as(s.baseUrl, w[who]).del(`/api/worlds/${w.worldId}`)).status).toBe(403);
      expect((await as(s.baseUrl, w[who]).post(`/api/worlds/${w.worldId}/transfer-ownership`, { userId: w[who].userId })).status).toBe(403);
      expect((await as(s.baseUrl, w[who]).del(`/api/worlds/${w.worldId}/members/${victim.userId}`)).status).toBe(403);
    }
    expect((await as(s.baseUrl, w.stranger).del(`/api/worlds/${w.worldId}`)).status).toBe(404);
    expect((await as(s.baseUrl, w.owner).del(`/api/worlds/${w.worldId}/members/${victim.userId}`)).status).toBe(204);
    expect((await as(s.baseUrl, victim).get(`/api/worlds/${w.worldId}`)).status).toBe(404);
  });

  it("the owner's role cannot be changed or removed; ownership transfer demotes the old owner", async () => {
    const t = await worldWithRoles(s.baseUrl);
    expect((await as(s.baseUrl, t.owner).patch(`/api/worlds/${t.worldId}/members/${t.owner.userId}`, { role: "player" })).status).toBe(409);
    expect((await as(s.baseUrl, t.owner).del(`/api/worlds/${t.worldId}/members/${t.owner.userId}`)).status).toBe(409);
    expect((await as(s.baseUrl, t.owner).post(`/api/worlds/${t.worldId}/transfer-ownership`, { userId: t.stranger.userId })).status).toBe(404);
    const tr = await as(s.baseUrl, t.owner).post(`/api/worlds/${t.worldId}/transfer-ownership`, { userId: t.builder.userId });
    expect(tr.status).toBe(200);
    const members = (await as(s.baseUrl, t.builder).get(`/api/worlds/${t.worldId}/members`)).body.members as Array<{ userId: string; role: string }>;
    expect(members.find((m) => m.userId === t.builder.userId)?.role).toBe("owner");
    expect(members.find((m) => m.userId === t.owner.userId)?.role).toBe("builder");
    expect(members.filter((m) => m.role === "owner").length).toBe(1);
    // The old owner lost owner-only powers.
    expect((await as(s.baseUrl, t.owner).post(`/api/worlds/${t.worldId}/invites`, { role: "player", expiresInSec: 600, maxUses: 1 })).status).toBe(403);
    expect((await as(s.baseUrl, t.builder).del(`/api/worlds/${t.worldId}`)).status).toBe(204);
    expect((await as(s.baseUrl, t.builder).get(`/api/worlds/${t.worldId}`)).status).toBe(404);
  });

  it("restoring a past revision is owner-only (restoreOwnerOnly); builders keep save/visit", async () => {
    expect(roleCan("owner", "restoreRevision")).toBe(true);
    for (const role of ["builder", "player", "spectator"] as const) expect(roleCan(role, "restoreRevision")).toBe(false);
    // Builders can still edit (and therefore save / fork) and observe (visit history).
    expect(roleCan("builder", "edit")).toBe(true);
    expect(roleCan("builder", "observe")).toBe(true);
    const path = `/api/worlds/${w.worldId}/branches/main/revisions/1/restore`;
    for (const who of ["builder", "player", "spectator"] as const) {
      const r = await as(s.baseUrl, w[who]).post(path, {});
      expect(r.status, who).toBe(403);
      expect(r.body.error.code, who).toBe("restoreOwnerOnly");
    }
    expect((await as(s.baseUrl, w.stranger).post(path, {})).status).toBe(404);
    // The owner passes authorization (this API-only server keeps no history, hence revisionNotFound).
    const own = await as(s.baseUrl, w.owner).post(path, {});
    expect(own.status).toBe(404);
    expect(own.body.error.code).toBe("revisionNotFound");
    // Builders can still read history.
    expect((await as(s.baseUrl, w.builder).get(`/api/worlds/${w.worldId}/branches/main/revisions`)).status).toBe(200);
  });

  it("members can leave; owners cannot", async () => {
    const t = await worldWithRoles(s.baseUrl);
    expect((await as(s.baseUrl, t.player).post(`/api/worlds/${t.worldId}/leave`)).status).toBe(204);
    expect((await as(s.baseUrl, t.player).get(`/api/worlds/${t.worldId}`)).status).toBe(404);
    expect((await as(s.baseUrl, t.owner).post(`/api/worlds/${t.worldId}/leave`)).status).toBe(409);
  });

  it("link-visible worlds let signed-in strangers spectate only", async () => {
    const t = await worldWithRoles(s.baseUrl);
    await as(s.baseUrl, t.owner).patch(`/api/worlds/${t.worldId}`, { visibility: "link" });
    const read = await as(s.baseUrl, t.stranger).get(`/api/worlds/${t.worldId}`);
    expect(read.status).toBe(200);
    expect(read.body.world.role).toBe("spectator");
    expect(read.body.world.createdFromPrompt).toBeUndefined();
    const ticket = await as(s.baseUrl, t.stranger).post(`/api/worlds/${t.worldId}/room-ticket`, {});
    expect(ticket.body.role).toBe("spectator");
    expect((await as(s.baseUrl, t.stranger).patch(`/api/worlds/${t.worldId}`, { title: "x" })).status).toBe(403);
  });

  it("unauthenticated callers get 401 on every world route", async () => {
    expect((await as(s.baseUrl, null).get(`/api/worlds/${w.worldId}`)).status).toBe(401);
    expect((await as(s.baseUrl, null).post(`/api/worlds`, { title: "x" })).status).toBe(401);
  });
});
