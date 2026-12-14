/**
 * Rooms: room-ticket auth enforcement (static onAuth), live profile updates, and the private
 * `agent.focus` hint (job creator only).
 */
import { EventEmitter } from "node:events";
import { PLAYER_COLOURS } from "@buildparty/protocol";
import { createAuthContext, matchMaker } from "@colyseus/core";
import { Client } from "@colyseus/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintRoomTicket, type ServerRoomTicketClaims } from "../src/auth/room-ticket.js";
import { bridgeAgentFocus } from "../src/rooms/agent-focus.js";
import { as, joinWorld, newGuest, sharedWorld, startWorldServer, waitFor, type WorldTestServer } from "./world-helpers.js";

const draftOptions = (worldId: string, branchId = "main") => ({ roomKey: `draft:${worldId}:${branchId}`, worldId, branchId, target: "draft", releaseId: null });

function claimsOf(ticket: string): ServerRoomTicketClaims {
  return JSON.parse(Buffer.from(ticket.split(".")[1]!, "base64url").toString("utf8")) as ServerRoomTicketClaims;
}

function freshClaims(c: ServerRoomTicketClaims): Omit<ServerRoomTicketClaims, "iat" | "exp" | "jti"> {
  const { iat: _i, exp: _e, jti: _j, ...rest } = c;
  return rest;
}

describe("rooms: auth, live profiles, private agent focus", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  });
  afterAll(async () => {
    await s?.stop();
  });

  it("room tickets are enforced by the static onAuth: forged, tampered, expired, wrong-world and replayed tickets are rejected; a valid one joins", async () => {
    const { Room } = await import("@colyseus/core");
    const { WorldRoom } = await import("../src/rooms/world-room.js");
    // The supported (static) hook is the only one defined: no "instance level onAuth ignored" warning.
    expect((WorldRoom as unknown as { prototype: { onAuth: unknown } }).prototype.onAuth).toBe((Room as unknown as { prototype: { onAuth: unknown } }).prototype.onAuth);
    expect((WorldRoom as unknown as { onAuth: unknown }).onAuth).not.toBe((Room as unknown as { onAuth: unknown }).onAuth);

    const a = await sharedWorld(s.baseUrl, "builder", 0);
    const b = await sharedWorld(s.baseUrl, "builder", 0);
    const first = await joinWorld(s, a.owner, a.worldId); // creates the room through the REST endpoint
    await first.next("world.snapshot");
    const key = s.world.app.ctx.ticketKey;
    const base = freshClaims(claimsOf(first.ticket.ticket));
    const reserve = (ticket: string, worldId = a.worldId) => matchMaker.joinOrCreate("world", draftOptions(worldId), createAuthContext({ headers: {}, token: ticket } as never));

    // Replay of the ticket the REST endpoint already used.
    await expect(reserve(first.ticket.ticket)).rejects.toMatchObject({ code: 4401 });
    // Tampered payload (claims to be someone else) with the original signature.
    const valid = mintRoomTicket(key, base, { ttlSec: 60 }).ticket;
    const [v, payload, sig] = valid.split(".");
    const forgedClaims = { ...JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")), sub: "usr_attacker", role: "owner" };
    const tampered = `${v}.${Buffer.from(JSON.stringify(forgedClaims)).toString("base64url")}.${sig}`;
    await expect(reserve(tampered)).rejects.toMatchObject({ code: 4401 });
    // Signed with another key.
    await expect(reserve(mintRoomTicket(Buffer.alloc(32, 7), base, { ttlSec: 60 }).ticket)).rejects.toMatchObject({ code: 4401 });
    // Garbage / missing.
    await expect(reserve("not-a-ticket")).rejects.toMatchObject({ code: 4401 });
    await expect(reserve(undefined as unknown as string)).rejects.toMatchObject({ code: 4401 });
    // Expired (minted 10 minutes ago with a 60 s lifetime).
    await expect(reserve(mintRoomTicket(key, base, { ttlSec: 60, nowMs: Date.now() - 600_000 }).ticket)).rejects.toMatchObject({ code: 4401 });
    // Valid signature, but for another world than the room it is presented to.
    const forB = mintRoomTicket(key, { ...base, worldId: b.worldId }, { ttlSec: 60 }).ticket;
    await expect(reserve(forB, a.worldId)).rejects.toMatchObject({ code: 4401 });
    // Valid ticket, mismatched matchmaking key (another branch's room).
    await expect(matchMaker.joinOrCreate("world", { ...draftOptions(a.worldId), roomKey: `draft:${b.worldId}:main` }, createAuthContext({ headers: {}, token: mintRoomTicket(key, base, { ttlSec: 60 }).ticket } as never))).rejects.toMatchObject({ code: 4403 });
    // A seat reserved WITHOUT an auth context (Colyseus skips onAuth then) never becomes a player.
    const unauth = await matchMaker.joinOrCreate("world", draftOptions(a.worldId));
    await expect(new Client(s.wsUrl).consumeSeatReservation(unauth)).rejects.toThrow();

    // A valid, fresh ticket joins the same room, with identity from the ticket (another person).
    const other = await newGuest(s.baseUrl, "Cara");
    // (The room re-checks access at join: the ticket's subject must be a member of the private world.)
    const inv = await as(s.baseUrl, a.owner).post(`/api/worlds/${a.worldId}/invites`, { role: "player", expiresInSec: 3600, maxUses: 1 });
    expect((await as(s.baseUrl, other).post("/api/invites/redeem", { token: inv.body.token })).status).toBe(200);
    const ok = await reserve(mintRoomTicket(key, { ...base, sub: other.userId, displayName: "Cara", role: "player" }, { ttlSec: 60 }).ticket);
    const room = await new Client(s.wsUrl).consumeSeatReservation(ok);
    expect(room.roomId).toBe(first.room.roomId);
    await waitFor(() => first.room.state.players?.get(room.sessionId)?.userId === other.userId, 5_000, "valid ticket seated");
    expect(first.room.state.players.get(room.sessionId)).toMatchObject({ name: "Cara", role: "player" });
    expect(first.room.state.players.size).toBe(2);
    await Promise.all([room.leave(), first.room.leave()]);
  });

  it("a profile change is pushed live to everyone in the room (synced player + player.profile)", async () => {
    const { worldId, owner, guests } = await sharedWorld(s.baseUrl, "builder", 1);
    const a = await joinWorld(s, owner, worldId);
    const b = await joinWorld(s, guests[0]!, worldId);
    await Promise.all([a.next("world.snapshot"), b.next("world.snapshot")]);
    const aOnB = () => b.room.state.players?.get(a.room.sessionId);
    await waitFor(() => aOnB()?.name === "Ana", 5_000, "A visible to B");
    const colour = PLAYER_COLOURS[4];
    const r = await as(s.baseUrl, owner).patch("/api/me/profile", { displayName: "Zed", avatarColour: colour, avatar: { body: "orb", hat: "crown", face: "wide" } });
    expect(r.status).toBe(200);
    const msg = await b.next("player.profile");
    expect(msg).toEqual({ userId: owner.userId, displayName: "Zed", avatarColour: colour, avatar: { body: "orb", hat: "crown", face: "wide" } });
    expect((await a.next("player.profile")).userId).toBe(owner.userId);
    await waitFor(() => aOnB()?.name === "Zed", 5_000, "B's synced copy of A renamed");
    expect(aOnB()).toMatchObject({ name: "Zed", colour, body: "orb", hat: "crown", face: "wide" });
    // A user who is not in the room changes nothing there.
    const outsider = await newGuest(s.baseUrl, "Out");
    await as(s.baseUrl, outsider).patch("/api/me/profile", { displayName: "Outsider" });
    await new Promise((res) => setTimeout(res, 200));
    expect(b.msgs.filter((m) => m.type === "player.profile")).toHaveLength(1);
    await Promise.all([a.room.leave(), b.room.leave()]);
  });

  it("agent.focus goes only to the job creator's connections in the room for the job's world + branch", async () => {
    const { worldId, owner, guests } = await sharedWorld(s.baseUrl, "builder", 1);
    const a = await joinWorld(s, owner, worldId);
    const b = await joinWorld(s, guests[0]!, worldId);
    await Promise.all([a.next("world.snapshot"), b.next("world.snapshot")]);
    // Through the orchestrator hub bridge (as the server wires it).
    const hub = new EventEmitter();
    const off = bridgeAgentFocus(hub, s.world.services.bus);
    // A hint for the owner's job on another branch of this world never reaches the main draft room.
    hub.emit("event", { id: 0, jobId: "job_feature", creatorId: owner.userId, worldId, branchId: "feature", kind: "focus", payload: { stepId: "tower", entityIds: [], bounds: null }, at: new Date().toISOString() });
    hub.emit("event", { id: 1, jobId: "job_focus1", creatorId: owner.userId, worldId, branchId: "main", kind: "focus", payload: { stepId: "castle", entityIds: ["ent_a", "ent_b"], bounds: { min: [0, 0, 0], max: [4, 6, 4] } }, at: new Date().toISOString() });
    hub.emit("event", { id: 2, jobId: "job_focus1", creatorId: owner.userId, worldId, branchId: "main", kind: "step", payload: { stepId: "castle" }, at: new Date().toISOString() });
    const f = await a.next("agent.focus");
    expect(f).toMatchObject({ jobId: "job_focus1", stepId: "castle", entityIds: ["ent_a", "ent_b"], bounds: { min: [0, 0, 0], max: [4, 6, 4] } });
    expect(typeof f.at).toBe("number");
    // Direct bus use; another world's hint never arrives here.
    s.world.services.bus.agentFocus({ worldId: "wld_other", creatorId: owner.userId, focus: { jobId: "job_x", stepId: null, entityIds: [], bounds: null, at: Date.now() } });
    s.world.services.bus.agentFocus({ worldId, branchId: "feature", creatorId: owner.userId, focus: { jobId: "job_y", stepId: null, entityIds: [], bounds: null, at: Date.now() } });
    s.world.services.bus.agentFocus({ worldId, branchId: "main", creatorId: guests[0]!.userId, focus: { jobId: "job_b", stepId: null, entityIds: ["ent_c"], bounds: null, at: Date.now() } });
    expect((await b.next("agent.focus")).jobId).toBe("job_b");
    await new Promise((res) => setTimeout(res, 300));
    expect(a.msgs.filter((m) => m.type === "agent.focus").map((m) => m.payload.jobId)).toEqual(["job_focus1"]);
    expect(b.msgs.filter((m) => m.type === "agent.focus").map((m) => m.payload.jobId)).toEqual(["job_b"]);
    off();
    await Promise.all([a.room.leave(), b.room.leave()]);
  });
});
