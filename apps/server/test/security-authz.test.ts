/**
 * Security / limits, item 2: unauthorised edits and cross-tenant access, against real servers in
 * local mode (real PostgreSQL, local disks, real Colyseus rooms through the SDK, fixture planner for
 * agent jobs). Every check proves the attempt is refused with the right code AND that state is
 * unchanged (DB + in-memory head revision, entities, membership rows, seat roles, job state,
 * private thread).
 */
import { mintRoomTicket, type ServerRoomTicketClaims } from "../src/auth/room-ticket.js";
import { createAuthContext, matchMaker } from "@colyseus/core";
import { Client } from "@colyseus/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Guest } from "./helpers.js";
import { selection, startAgentServer, submit, type AgentServer } from "./agents-helpers.js";
import { as, box, joinWorld, type Joined, newGuest, opId, proposal, sharedWorld, startWorldServer, waitFor, type WorldTestServer } from "./world-helpers.js";

async function outcome(j: Joined, id: string, timeoutMs = 5_000): Promise<{ type: string; payload: any }> {
  let hit: { type: string; payload: any } | undefined;
  await waitFor(
    () =>
      (hit = j.msgs.find(
        (m) => (m.type === "edit.committed" && m.payload.operation.operationId === id) || ((m.type === "edit.rejected" || m.type === "edit.conflict") && m.payload.operationId === id),
      )) !== undefined,
    timeoutMs,
    `outcome of ${id}`,
  );
  return hit as { type: string; payload: any };
}

async function propose(j: Joined, p: { operationId: string } & Record<string, unknown>): Promise<{ type: string; payload: any }> {
  j.send("edit.propose", p);
  return outcome(j, p.operationId);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function claimsOf(ticket: string): ServerRoomTicketClaims {
  return JSON.parse(Buffer.from(ticket.split(".")[1]!, "base64url").toString("utf8")) as ServerRoomTicketClaims;
}

describe("security: unauthorised edits, role escalation, removal and room tickets (real rooms)", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  const svc = (worldId: string, branchId = "main") => s.world.services.registry.get(worldId, branchId)?.service;
  async function heads(worldId: string) {
    const r = await s.db.query(`SELECT id, head_revision AS r FROM world_branches WHERE world_id = $1 ORDER BY id`, [worldId]);
    const mem = svc(worldId);
    if (mem) await mem.drain();
    return { db: r.rows.map((x: any) => `${x.id}@${x.r}`), mem: mem?.head.revision ?? null, entities: mem ? Object.keys(mem.state.entities).sort().join(",") : null };
  }
  async function members(worldId: string) {
    const r = await s.db.query(`SELECT user_id AS u, role FROM memberships WHERE world_id = $1 ORDER BY user_id`, [worldId]);
    return r.rows.map((x: any) => `${x.u}:${x.role}`);
  }
  const seatRole = (owner: Joined, sessionId: string) => (matchMaker.getLocalRoomById(owner.room.roomId) as any).seats.get(sessionId)?.role;

  /** Owner + one member per role, all joined to the room. */
  async function party() {
    const owner = await newGuest(s.baseUrl, "Own");
    const created = await as(s.baseUrl, owner).post("/api/worlds", { title: "Authz World" });
    expect(created.status).toBe(201);
    const worldId: string = created.body.worldId;
    const g: Record<"builder" | "player" | "spectator", Guest> = {} as never;
    for (const role of ["builder", "player", "spectator"] as const) {
      const guest = await newGuest(s.baseUrl, role);
      const inv = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/invites`, { role, expiresInSec: 3600, maxUses: 1 });
      expect((await as(s.baseUrl, guest).post("/api/invites/redeem", { token: inv.body.token })).status).toBe(200);
      g[role] = guest;
    }
    const o = await joinWorld(s, owner, worldId);
    await o.next("world.snapshot");
    const j: Record<"builder" | "player" | "spectator", Joined> = {} as never;
    for (const role of ["builder", "player", "spectator"] as const) {
      j[role] = await joinWorld(s, g[role], worldId);
      await j[role].next("world.snapshot");
    }
    return { worldId, owner, o, g, j };
  }

  // ---------------------------------------------------------------------------------------------
  it("2.a player / spectator / non-member (link visibility -> spectator) cannot propose, undo, redo, resolve or reserve; private worlds refuse strangers a ticket", async () => {
    const p = await party();
    expect((await propose(p.o, proposal(p.worldId, 1, [{ op: "add", entity: box("base", [0, 10, 0]) }]))).type).toBe("edit.committed");
    const before = await heads(p.worldId);
    for (const role of ["player", "spectator"] as const) {
      const j = p.j[role];
      const r = await propose(j, proposal(p.worldId, before.mem!, [{ op: "add", entity: box(`by-${role}`, [1, 10, 1]) }, { op: "delete", id: "base" }]));
      expect(r.type).toBe("edit.rejected");
      expect(r.payload.code).toBe("forbidden");
      for (const t of ["edit.undo", "edit.redo"]) {
        const id = opId("u");
        j.send(t, { operationId: id });
        expect((await outcome(j, id)).payload.code).toBe("forbidden");
      }
      // Resolve of a conflict the seat never had.
      const rid = opId("r");
      j.send("edit.resolve", { operationId: rid, choice: "keepMine" });
      expect((await outcome(j, rid)).payload.code).toBe("unknownOperation");
      j.send("reserve.acquire", { reservationId: `res_${role}`, purpose: "drag", target: { kind: "entities", ids: ["base"] }, ttlMs: 2000 });
      expect((await j.next("reserve.state", (x) => x.reservationId === `res_${role}`)).status).toBe("denied");
    }
    // A stranger cannot even get a ticket for a private world (no existence leak: 404).
    const stranger = await newGuest(s.baseUrl, "Stranger");
    const t = await as(s.baseUrl, stranger).post(`/api/worlds/${p.worldId}/room-ticket`, {});
    expect(t.status).toBe(404);
    expect(t.body.error.code).toBe("worldNotFound");
    // On a link-visible world a non-member joins as a spectator and still cannot edit.
    expect((await as(s.baseUrl, p.owner).patch(`/api/worlds/${p.worldId}`, { visibility: "link" })).status).toBe(200);
    const sj = await joinWorld(s, stranger, p.worldId);
    await sj.next("world.snapshot");
    expect(sj.ticket.role).toBe("spectator");
    const r = await propose(sj, proposal(p.worldId, before.mem!, [{ op: "add", entity: box("stranger", [2, 10, 2]) }]));
    expect(r.payload.code).toBe("forbidden");
    await sleep(200);
    expect(await heads(p.worldId)).toEqual(before);
    expect(svc(p.worldId)!.state.entities.base).toBeDefined();
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("2.b undo only ever reverts the sender's own operations (no way to undo someone else's)", async () => {
    const p = await party();
    const B = p.j.builder;
    expect((await propose(p.o, proposal(p.worldId, 1, [{ op: "add", entity: box("owners-tower", [3, 10, 3]) }]))).type).toBe("edit.committed");
    const before = await heads(p.worldId);
    // The builder has nothing on their own stack: undo / redo are refused, the owner's op stays.
    for (const t of ["edit.undo", "edit.redo"] as const) {
      const id = opId("u");
      B.send(t, { operationId: id });
      expect((await outcome(B, id)).payload.code).toBe(t === "edit.undo" ? "nothingToUndo" : "nothingToRedo");
    }
    expect(await heads(p.worldId)).toEqual(before);
    // The builder adds something, then undoes: only THEIR op is reverted.
    expect((await propose(B, proposal(p.worldId, before.mem!, [{ op: "add", entity: box("builders-hut", [6, 10, 6]) }]))).type).toBe("edit.committed");
    const uid = opId("u");
    B.send("edit.undo", { operationId: uid });
    const u = await outcome(B, uid);
    expect(u.type).toBe("edit.committed");
    expect(u.payload.operation.actor.userId).toBe(p.g.builder.userId);
    const st = svc(p.worldId)!.state;
    expect(st.entities["builders-hut"]).toBeUndefined();
    expect(st.entities["owners-tower"]).toBeDefined();
    // A second undo has nothing left (it never reaches into the owner's stack).
    const u2 = opId("u");
    B.send("edit.undo", { operationId: u2 });
    expect((await outcome(B, u2)).payload.code).toBe("nothingToUndo");
    expect(svc(p.worldId)!.state.entities["owners-tower"]).toBeDefined();
    // A client cannot smuggle an actor (identity) into a proposal either (strict schema).
    const smug = proposal(p.worldId, svc(p.worldId)!.head.revision, [{ op: "delete", id: "owners-tower" }], { actor: { userId: p.owner.userId, role: "owner", via: "manual" } });
    const sr = await propose(B, smug);
    expect(sr.type).toBe("edit.rejected");
    expect(sr.payload.code).toBe("invalid");
    expect(JSON.stringify(sr.payload.errors)).toMatch(/actor/);
    expect(svc(p.worldId)!.state.entities["owners-tower"]).toBeDefined();
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("2.c role escalation: a role.update room message is struck and ignored; REST role / invite / ownership changes by non-owners are 403 and change no membership", async () => {
    const p = await party();
    const before = await heads(p.worldId);
    const m0 = await members(p.worldId);
    // Room message: role.update is a server -> client type; clients cannot send it.
    for (const role of ["player", "spectator"] as const) {
      const j = p.j[role];
      j.send("role.update", { role: "owner" });
      j.send("role.update", { role: "builder", userId: p.g[role].userId });
      await waitFor(() => ((matchMaker.getLocalRoomById(p.o.room.roomId) as any).seats.get(j.room.sessionId)?.strikes.length ?? 0) >= 2, 3_000, "strikes");
      expect(seatRole(p.o, j.room.sessionId)).toBe(role);
      expect(p.o.room.state.players.get(j.room.sessionId)?.role).toBe(role);
      const r = await propose(j, proposal(p.worldId, before.mem!, [{ op: "add", entity: box(`esc-${role}`, [0, 10, 5]) }]));
      expect(r.payload.code).toBe("forbidden");
    }
    // REST: members without manageRoles.
    for (const who of ["builder", "player", "spectator"] as const) {
      const api = as(s.baseUrl, p.g[who]);
      const self = await api.patch(`/api/worlds/${p.worldId}/members/${p.g[who].userId}`, { role: "builder" });
      expect(self.status).toBe(403);
      expect(self.body.error.code).toBe("forbidden");
      expect((await api.patch(`/api/worlds/${p.worldId}/members/${p.g.player.userId}`, { role: "builder" })).status).toBe(403);
      expect((await api.del(`/api/worlds/${p.worldId}/members/${p.owner.userId}`)).status).toBe(403);
      expect((await api.post(`/api/worlds/${p.worldId}/transfer-ownership`, { userId: p.g[who].userId })).status).toBe(403);
      expect((await api.post(`/api/worlds/${p.worldId}/invites`, { role: "builder", expiresInSec: 3600, maxUses: 1 })).status).toBe(403);
      expect((await api.patch(`/api/worlds/${p.worldId}`, { visibility: "public" })).status).toBe(403);
    }
    // Even the owner cannot mint a second owner through the role endpoint (owner is not invitable).
    const own = await as(s.baseUrl, p.owner).patch(`/api/worlds/${p.worldId}/members/${p.g.builder.userId}`, { role: "owner" });
    expect(own.status).toBe(400);
    expect(own.body.error.code).toBe("invalidRequest");
    // Redeeming a lower-role invite never changes (or downgrades) an existing role; owner invites don't exist.
    const inv = await as(s.baseUrl, p.owner).post(`/api/worlds/${p.worldId}/invites`, { role: "owner", expiresInSec: 3600, maxUses: 1 });
    expect(inv.status).toBe(400);
    await sleep(150);
    expect(await members(p.worldId)).toEqual(m0);
    expect(await heads(p.worldId)).toEqual(before);
    for (const role of ["builder", "player", "spectator"] as const) expect(seatRole(p.o, p.j[role].room.sessionId)).toBe(role);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("2.d a proposal for another world or branch than the room's is rejected (wrongWorld) and touches neither", async () => {
    const p = await party();
    // The builder owns a second world, so they could legitimately edit it — but not through this room.
    const other = await as(s.baseUrl, p.g.builder).post("/api/worlds", { title: "Builder's own" });
    expect(other.status).toBe(201);
    const otherId: string = other.body.worldId;
    const oj = await joinWorld(s, p.g.builder, otherId); // load its branch host so its head is observable
    await oj.next("world.snapshot");
    const beforeA = await heads(p.worldId);
    const beforeB = await heads(otherId);
    const B = p.j.builder;
    const wrongWorld = await propose(B, proposal(otherId, beforeB.mem!, [{ op: "add", entity: box("smuggled", [0, 10, 0]) }]));
    expect(wrongWorld.type).toBe("edit.rejected");
    expect(wrongWorld.payload.code).toBe("invalid");
    expect(wrongWorld.payload.errors.map((e: any) => e.code)).toContain("wrongWorld");
    const wrongBranch = await propose(B, proposal(p.worldId, beforeA.mem!, [{ op: "add", entity: box("smuggled2", [0, 10, 0]) }], { branchId: "brn_other" }));
    expect(wrongBranch.type).toBe("edit.rejected");
    expect(wrongBranch.payload.errors.map((e: any) => e.code)).toContain("wrongWorld");
    await sleep(200);
    expect(await heads(p.worldId)).toEqual(beforeA);
    expect(await heads(otherId)).toEqual(beforeB);
    expect(svc(otherId)!.state.entities.smuggled).toBeUndefined();
    await oj.room.leave();
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("2.e removed while connected: kicked with 4403 at once, later messages do nothing, no new ticket", async () => {
    const p = await party();
    const B = p.j.builder;
    expect((await propose(B, proposal(p.worldId, 1, [{ op: "add", entity: box("pre", [0, 10, 0]) }]))).type).toBe("edit.committed");
    const before = await heads(p.worldId);
    const del = await as(s.baseUrl, p.owner).del(`/api/worlds/${p.worldId}/members/${p.g.builder.userId}`);
    expect(del.status).toBe(204);
    // Fire an edit right behind the removal (bus delivery is synchronous: the seat is already kicked).
    const late = proposal(p.worldId, before.mem!, [{ op: "add", entity: box("after-removal", [0, 10, 1]) }]);
    try {
      B.send("edit.propose", late);
    } catch {
      // socket may already be closing
    }
    expect(await B.closed).toBe(4403);
    expect(B.msgs.some((m) => m.type === "server.notice" && m.payload.code === "removed")).toBe(true);
    await sleep(300);
    expect(B.msgs.some((m) => m.type === "edit.committed" && m.payload.operation.operationId === late.operationId)).toBe(false);
    expect(await heads(p.worldId)).toEqual(before);
    await waitFor(() => [...p.o.room.state.players.values()].every((x: any) => x.userId !== p.g.builder.userId), 3_000, "seat gone");
    const t = await as(s.baseUrl, p.g.builder).post(`/api/worlds/${p.worldId}/room-ticket`, {});
    expect(t.status).toBe(404);
    expect(t.body.error.code).toBe("worldNotFound");
    const rc = await as(s.baseUrl, p.g.builder).post(`/api/rooms/reconnect`, { reconnectionToken: B.room.reconnectionToken });
    expect(rc.status === 404 || rc.status === 400).toBe(true);
    expect(await members(p.worldId)).not.toContain(`${p.g.builder.userId}:builder`);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("2.f a ticket / seat reservation minted BEFORE removal or demotion is re-checked at the actual join", async () => {
    const p = await party();
    const before = await heads(p.worldId);
    const players0 = p.o.room.state.players.size;
    // Removed after minting: the reservation can no longer seat them.
    const extra = await newGuest(s.baseUrl, "Gone");
    const inv = await as(s.baseUrl, p.owner).post(`/api/worlds/${p.worldId}/invites`, { role: "builder", expiresInSec: 3600, maxUses: 2 });
    expect((await as(s.baseUrl, extra).post("/api/invites/redeem", { token: inv.body.token })).status).toBe(200);
    const t = await as(s.baseUrl, extra).post(`/api/worlds/${p.worldId}/room-ticket`, {});
    expect(t.status).toBe(200);
    expect(t.body.role).toBe("builder");
    expect((await as(s.baseUrl, p.owner).del(`/api/worlds/${p.worldId}/members/${extra.userId}`)).status).toBe(204);
    await expect(new Client(s.wsUrl).consumeSeatReservation(t.body.reservation)).rejects.toThrow();
    // A still-valid signed ticket for the removed user (never consumed) is refused at join too.
    const key = s.world.app.ctx.ticketKey;
    const { iat: _i, exp: _e, jti: _j, ...base } = claimsOf(t.body.ticket);
    const fresh = mintRoomTicket(key, base, { ttlSec: 60 }).ticket;
    const opts = { roomKey: `draft:${p.worldId}:main`, worldId: p.worldId, branchId: "main", target: "draft", releaseId: null };
    const res = await matchMaker.joinOrCreate("world", opts, createAuthContext({ headers: {}, token: fresh } as never));
    await expect(new Client(s.wsUrl).consumeSeatReservation(res)).rejects.toThrow();
    await sleep(200);
    expect(p.o.room.state.players.size).toBe(players0);
    expect([...p.o.room.state.players.values()].some((x: any) => x.userId === extra.userId)).toBe(false);

    // Demoted after minting: the seat gets the CURRENT role, not the ticket's.
    const demoted = await newGuest(s.baseUrl, "Demoted");
    expect((await as(s.baseUrl, demoted).post("/api/invites/redeem", { token: inv.body.token })).status).toBe(200);
    const t2 = await as(s.baseUrl, demoted).post(`/api/worlds/${p.worldId}/room-ticket`, {});
    expect(t2.body.role).toBe("builder");
    expect((await as(s.baseUrl, p.owner).patch(`/api/worlds/${p.worldId}/members/${demoted.userId}`, { role: "spectator" })).status).toBe(200);
    const room = await new Client(s.wsUrl).consumeSeatReservation(t2.body.reservation);
    const dj = { room, msgs: [] as any[] };
    room.onMessage("*", (type: string | number, payload: any) => dj.msgs.push({ type: String(type), payload }));
    await waitFor(() => seatRole(p.o, room.sessionId) !== undefined, 5_000, "demoted seated");
    expect(seatRole(p.o, room.sessionId)).toBe("spectator");
    await waitFor(() => p.o.room.state.players.get(room.sessionId)?.role === "spectator", 3_000, "role in state");
    const op = proposal(p.worldId, before.mem!, [{ op: "add", entity: box("demoted-edit", [0, 10, 3]) }]);
    room.send("edit.propose", op);
    await waitFor(() => dj.msgs.some((m) => m.type === "edit.rejected" && m.payload.operationId === op.operationId), 5_000, "rejected");
    expect(dj.msgs.find((m) => m.type === "edit.rejected").payload.code).toBe("forbidden");
    expect(await heads(p.worldId)).toEqual(before);
    await room.leave();
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("2.g forged / tampered / expired / replayed tickets and forged or replayed seat reservations never seat anyone", async () => {
    const p = await party();
    const before = await heads(p.worldId);
    const players0 = p.o.room.state.players.size;
    const key = s.world.app.ctx.ticketKey;
    const { iat: _i, exp: _e, jti: _j, ...base } = claimsOf(p.j.player.ticket.ticket);
    const opts = { roomKey: `draft:${p.worldId}:main`, worldId: p.worldId, branchId: "main", target: "draft", releaseId: null };
    const reserve = (token: string) => matchMaker.joinOrCreate("world", opts, createAuthContext({ headers: {}, token } as never));
    // Escalation attempt: the player's own (already used) ticket, re-signed claims, other keys.
    await expect(reserve(p.j.player.ticket.ticket)).rejects.toMatchObject({ code: 4401 }); // replay
    const valid = mintRoomTicket(key, base, { ttlSec: 60 }).ticket;
    const [v, payload, sig] = valid.split(".");
    const asOwner = { ...JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")), role: "owner" };
    await expect(reserve(`${v}.${Buffer.from(JSON.stringify(asOwner)).toString("base64url")}.${sig}`)).rejects.toMatchObject({ code: 4401 }); // tampered
    await expect(reserve(mintRoomTicket(Buffer.alloc(32, 9), { ...base, role: "owner" }, { ttlSec: 60 }).ticket)).rejects.toMatchObject({ code: 4401 }); // forged key
    await expect(reserve(mintRoomTicket(key, base, { ttlSec: 60, nowMs: Date.now() - 3_600_000 }).ticket)).rejects.toMatchObject({ code: 4401 }); // expired
    await expect(reserve(mintRoomTicket(key, base, { ttlSec: 60, nowMs: Date.now() + 3_600_000 }).ticket)).rejects.toMatchObject({ code: 4401 }); // not yet valid
    // A replayed valid ticket: first use reserves, second is refused.
    await reserve(valid);
    await expect(reserve(valid)).rejects.toMatchObject({ code: 4401 });
    // The client side: no matchmaking HTTP route, forged / replayed reservations fail.
    expect((await call(s.baseUrl, "POST", "/matchmake/joinOrCreate/world", { token: valid })).status).toBe(404);
    const t = await as(s.baseUrl, p.g.player).post(`/api/worlds/${p.worldId}/room-ticket`, {});
    const forgedSeat = { ...t.body.reservation, sessionId: "forgedSession1" };
    await expect(new Client(s.wsUrl).consumeSeatReservation(forgedSeat)).rejects.toThrow();
    const r1 = await new Client(s.wsUrl).consumeSeatReservation(t.body.reservation);
    await waitFor(() => seatRole(p.o, r1.sessionId) === "player", 5_000, "legit seat");
    await r1.leave();
    await waitFor(() => seatRole(p.o, r1.sessionId) === undefined, 5_000, "left");
    await expect(new Client(s.wsUrl).consumeSeatReservation(t.body.reservation)).rejects.toThrow(); // replayed reservation
    await sleep(300);
    expect(p.o.room.state.players.size).toBe(players0);
    expect([...p.o.room.state.players.values()].filter((x: any) => x.role === "owner").map((x: any) => x.userId)).toEqual([p.owner.userId]);
    expect(await heads(p.worldId)).toEqual(before);
  }, 60_000);
});

// =================================================================================================

describe("security: cross-world / cross-user agent job, thread and usage access (fixture planner)", () => {
  let s: AgentServer;
  beforeAll(async () => {
    s = await startAgentServer();
  }, 120_000);
  afterAll(async () => {
    await s?.stop();
  }, 120_000);

  it("2.h/2.i jobs (read, list, events JSON + SSE, cancel, answer, retry, decision) and the private thread / usage never cross worlds or users", async () => {
    // World A: Ann (owner) + Bob (builder). World B: Mal (owner, NOT a member of A).
    const A = await sharedWorld(s.baseUrl, "builder", 1);
    const ann = A.owner;
    const bob = A.guests[0]!;
    const mal = await newGuest(s.baseUrl, "Mal");
    const wb = await as(s.baseUrl, mal).post("/api/worlds", { title: "Mal's world" });
    expect(wb.status).toBe(201);
    const worldB: string = wb.body.worldId;

    // Ann's job waits for a clarification (fixture planner: "make it better").
    const sub = await submit(s.baseUrl, ann, A.worldId, { prompt: "make it better", selection: selection({ revision: A.revision, hit: [4, 10, 4] }), baseRevision: A.revision });
    expect(sub.r.status).toBe(202);
    const J = sub.jobId;
    let job: any;
    for (let i = 0; i < 200; i++) {
      job = (await as(s.baseUrl, ann).get(`/api/worlds/${A.worldId}/jobs/${J}`)).body.job;
      if (job?.waitingOn === "clarification") break;
      await sleep(100);
    }
    expect(job.status).toBe("planning");
    expect(job.waitingOn).toBe("clarification");
    const jobRow = async () => (await s.db.query(`SELECT record FROM jobs WHERE job_id = $1`, [J])).rows[0]?.record;
    const agentState = async () => (await s.db.query(`SELECT * FROM agent_job_state WHERE job_id = $1`, [J]).catch(() => ({ rows: [] as unknown[] }))).rows[0] ?? null;
    const agentBefore = JSON.stringify(await agentState());
    const stateBefore = JSON.stringify(await jobRow());
    const threadBefore = (await as(s.baseUrl, ann).get(`/api/worlds/${A.worldId}/agent/thread`)).body.messages;
    expect(threadBefore.map((m: any) => m.body)).toContain("make it better");

    const sse = (g: Guest, path: string) => call(s.baseUrl, "GET", path, undefined, { token: g.token, headers: { accept: "text/event-stream" } });
    const attempts = (g: Guest, worldId: string) => {
      const api = as(s.baseUrl, g);
      const base = `/api/worlds/${worldId}/jobs/${J}`;
      return {
        read: () => api.get(base),
        events: () => api.get(`${base}/events`),
        stream: () => sse(g, `${base}/events`),
        cancel: () => api.post(`${base}/cancel`, { reason: "pwned" }),
        answer: () => api.post(`${base}/answer`, { answer: "delete everything" }),
        retry: () => api.post(`${base}/retry`, {}),
        decision: () => api.post(`${base}/decision`, { decision: "cancel" }),
      };
    };

    // 1) Mal (non-member) addressing world A directly: 404 worldNotFound (no existence leak).
    for (const [name, f] of Object.entries(attempts(mal, A.worldId))) {
      const r = await f();
      expect(r.status, `mal A ${name}`).toBe(404);
      expect(r.body.error.code, `mal A ${name}`).toBe("worldNotFound");
    }
    // 2) Mal addressing Ann's job through HIS OWN world B (where he is owner): 404 notFound.
    for (const [name, f] of Object.entries(attempts(mal, worldB))) {
      const r = await f();
      expect(r.status, `mal B ${name}`).toBe(404);
      expect(r.body.error.code, `mal B ${name}`).toBe("notFound");
    }
    const listB = await as(s.baseUrl, mal).get(`/api/worlds/${worldB}/jobs`);
    expect(listB.status).toBe(200);
    expect(listB.body.jobs.map((j: any) => j.jobId)).not.toContain(J);
    // 3) Bob (member of A, not the creator): public view only; private routes are 404.
    const bobA = attempts(bob, A.worldId);
    const pub = await bobA.read();
    expect(pub.status).toBe(200);
    expect(pub.body.job.jobId).toBe(J);
    expect(pub.body.job.prompt).toBeUndefined();
    expect(pub.body.job.clarification).toBeUndefined();
    expect(JSON.stringify(pub.body)).not.toContain("make it better");
    for (const name of ["events", "stream", "cancel", "answer", "retry", "decision"] as const) {
      const r = await bobA[name]();
      expect(r.status, `bob ${name}`).toBe(404);
      expect(r.body.error.code, `bob ${name}`).toBe("notFound");
    }
    const listA = await as(s.baseUrl, bob).get(`/api/worlds/${A.worldId}/jobs`);
    expect(JSON.stringify(listA.body)).not.toContain("make it better");

    // Private thread + usage: always the caller's own; no parameter selects another user.
    const bobThread = await as(s.baseUrl, bob).get(`/api/worlds/${A.worldId}/agent/thread?ownerId=${ann.userId}&userId=${ann.userId}`);
    expect(bobThread.status).toBe(200);
    expect(bobThread.body.messages).toEqual([]);
    expect((await as(s.baseUrl, mal).get(`/api/worlds/${A.worldId}/agent/thread`)).status).toBe(404);
    const malThreadB = await as(s.baseUrl, mal).get(`/api/worlds/${worldB}/agent/thread?branchId=main&ownerId=${ann.userId}`);
    expect(malThreadB.body.messages).toEqual([]);
    expect((await as(s.baseUrl, mal).get(`/api/worlds/${A.worldId}/agent/usage`)).status).toBe(404);
    const u1 = await as(s.baseUrl, bob).get(`/api/worlds/${A.worldId}/agent/usage`);
    const u2 = await as(s.baseUrl, bob).get(`/api/worlds/${A.worldId}/agent/usage?userId=${ann.userId}`);
    expect(u1.status).toBe(200);
    expect(u2.body.today).toEqual(u1.body.today);
    expect(u1.body.today.jobsBilled).toBe(0);
    // A spectator/player could not even submit (prompt permission) — covered by permissions tests;
    // here: Mal cannot submit into A, nor claim Ann's job id in B.
    const steal = await submit(s.baseUrl, mal, worldB, { prompt: "build a hut", selection: selection({ revision: 1 }), jobId: J });
    expect(steal.r.status).toBe(409);

    // Nothing changed: same job record, same waiting state, same private thread.
    await sleep(300);
    expect(JSON.stringify(await jobRow())).toBe(stateBefore);
    expect(JSON.stringify(await agentState())).toBe(agentBefore);
    const after = (await as(s.baseUrl, ann).get(`/api/worlds/${A.worldId}/jobs/${J}`)).body.job;
    expect(after.status).toBe("planning");
    expect(after.waitingOn).toBe("clarification");
    expect(after.clarification.answer ?? null).toBeNull();
    expect((await as(s.baseUrl, ann).get(`/api/worlds/${A.worldId}/agent/thread`)).body.messages).toEqual(threadBefore);
    // The creator still can act on it (the refusals were authorization, not a broken job).
    const own = await as(s.baseUrl, ann).post(`/api/worlds/${A.worldId}/jobs/${J}/cancel`, {});
    expect(own.status).toBe(200);
    expect(own.body.job.status).toBe("cancelled");
  }, 180_000);
});
