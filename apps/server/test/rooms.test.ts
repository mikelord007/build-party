import { DEFAULT_CHARACTER_PARAMS } from "@buildparty/simulation";
import { Client } from "@colyseus/sdk";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { as, box, joinWorld, newGuest, opId, proposal, sharedWorld, startWorldServer, waitFor, type WorldTestServer } from "./world-helpers.js";

const input = (seq: number, move: [number, number] = [0, 1], extra: Record<string, unknown> = {}) => ({
  seq,
  dt: 1 / 30,
  move,
  yawDeg: 0,
  jump: false,
  sprint: false,
  flyUp: false,
  flyDown: false,
  interact: false,
  ...extra,
});

describe("rooms: join, movement, authority", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  });
  afterAll(async () => {
    await s?.stop();
  });

  it("world creation publishes revision 1 (starter island) and /matchmake is not exposed", async () => {
    const g = await newGuest(s.baseUrl, "Maker");
    const r = await as(s.baseUrl, g).post("/api/worlds", { title: "Starter" });
    expect(r.status).toBe(201);
    expect(r.body.revision).toBe(1);
    const mm = await fetch(`${s.baseUrl}/matchmake/joinOrCreate/world`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(mm.status).toBe(404);
    const opt = await fetch(`${s.baseUrl}/api/me`, { method: "OPTIONS", headers: { origin: "http://evil.test", "access-control-request-method": "GET" } });
    expect(opt.headers.get("access-control-allow-origin")).not.toBe("http://evil.test");
  });

  it("two clients who redeemed one invite share THE room and see each other move (inputs only)", async () => {
    const { worldId, owner, guests } = await sharedWorld(s.baseUrl, "builder", 1);
    const [a, b] = await Promise.all([joinWorld(s, owner, worldId), joinWorld(s, guests[0]!, worldId)]);
    expect(a.room.roomId).toBe(b.room.roomId);
    const snapA = await a.next("world.snapshot");
    expect(snapA.revision).toBe(1);
    expect(snapA.state.entities.spawn_main).toBeDefined();
    await b.next("world.snapshot");
    await waitFor(() => a.room.state.players?.size === 2 && b.room.state.players?.size === 2, 5_000, "both players in state");
    const aOnB = () => b.room.state.players.get(a.room.sessionId);
    await waitFor(() => aOnB()?.flags !== undefined && (aOnB().flags & 1) === 1, 5_000, "A grounded");
    const start = { x: aOnB().x, z: aOnB().z };
    for (let i = 1; i <= 30; i++) {
      a.send("player.input", input(i));
      await new Promise((r) => setTimeout(r, 33));
    }
    await waitFor(() => Math.hypot(aOnB().x - start.x, aOnB().z - start.z) > 1.5, 5_000, "B sees A move");
    expect(aOnB().lastSeq).toBeGreaterThan(0);
    // Forged position / score messages are not part of the protocol: ignored, nothing moves.
    const before = { x: aOnB().x, z: aOnB().z };
    a.send("player.position", { x: 999, y: 50, z: 999 });
    a.send("score.set", { score: 1_000_000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(Math.hypot(aOnB().x - before.x, aOnB().z - before.z)).toBeLessThan(1.5);
    expect(aOnB().x).toBeLessThan(500);
    await Promise.all([a.room.leave(), b.room.leave()]);
  });

  it("speed-hack inputs (more simulated time than real time) are not simulated", async () => {
    const { worldId, owner } = await sharedWorld(s.baseUrl, "builder", 0);
    const a = await joinWorld(s, owner, worldId);
    const me = () => a.room.state.players?.get(a.room.sessionId);
    await waitFor(() => me()?.flags !== undefined && (me().flags & 1) === 1, 5_000, "grounded");
    const start = { x: me().x, z: me().z };
    // 80 inputs claiming 2.67 s of walking, sent at once.
    for (let i = 1; i <= 80; i++) a.send("player.input", input(i));
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 400));
    const elapsed = (Date.now() - t0) / 1000;
    const moved = Math.hypot(me().x - start.x, me().z - start.z);
    expect(moved).toBeLessThanOrEqual(DEFAULT_CHARACTER_PARAMS.walkSpeed * (elapsed + 0.25 + 0.2));
    await new Promise((r) => setTimeout(r, 1_500));
    expect(me().lastSeq).toBeLessThan(40); // inputs beyond the queue were rejected, never simulated
    const total = Math.hypot(me().x - start.x, me().z - start.z);
    expect(total).toBeLessThan(DEFAULT_CHARACTER_PARAMS.walkSpeed * 1.5);
    await a.room.leave();
  });

  it("a burst of player.input (a stalled socket flushing seconds of backlog) is dropped, never kicked", async () => {
    const { worldId, owner } = await sharedWorld(s.baseUrl, "builder", 0);
    const a = await joinWorld(s, owner, worldId);
    await a.next("world.snapshot");
    const me = () => a.room.state.players?.get(a.room.sessionId);
    await waitFor(() => me()?.flags !== undefined, 5_000, "seated");
    let closedCode: number | null = null;
    void a.closed.then((c: number) => (closedCode = c));
    // 10 s of 30 Hz frames arriving at once: far beyond the bucket (and the old 20-strike kick).
    for (let i = 1; i <= 300; i++) a.send("player.input", input(i));
    await new Promise((r) => setTimeout(r, 800));
    expect(closedCode).toBeNull();
    // Still seated and still simulated: new frames are accepted.
    for (let i = 301; i <= 330; i++) {
      a.send("player.input", input(i));
      await new Promise((r) => setTimeout(r, 33));
    }
    await waitFor(() => (me()?.lastSeq ?? 0) > 300, 5_000, "fresh inputs simulated after the burst");
    expect(closedCode).toBeNull();
    await a.room.leave();
  });

  it("malformed / oversized messages are rejected; flooding is rate limited then kicked with no reconnection window", async () => {
    const { worldId, owner } = await sharedWorld(s.baseUrl, "builder", 0);
    const a = await joinWorld(s, owner, worldId);
    await a.next("world.snapshot");
    a.send("edit.propose", { operationId: "op_bad1", changes: "nope" });
    expect((await a.next("edit.rejected", (x) => x.operationId === "op_bad1")).code).toBe("invalid");
    const huge = proposal(worldId, 1, [{ op: "add", entity: { ...box("big", [0, 10, 0]), name: "x" } }], { label: "y".repeat(300_000) });
    a.send("edit.propose", { ...huge, operationId: "op_big1" });
    const tooBig = await a.next("edit.rejected", (x) => x.operationId === "op_big1");
    expect(tooBig.message).toMatch(/too large/);
    for (let i = 0; i < 40; i++) a.send("chat.team", { text: `spam ${i}` });
    expect((await a.next("server.notice", (x) => x.code === "rateLimited")).code).toBe("rateLimited");
    const kicked = await a.next("server.notice", (x) => x.code === "kicked");
    expect(kicked.message).toMatch(/Too many/);
    expect(await a.closed).toBe(4002);
    await expect(new Client(s.wsUrl).reconnect(a.room.reconnectionToken)).rejects.toThrow();
  });

  it("reconnect within grace keeps seat and character; after grace a fresh join", async () => {
    const { matchMaker } = await import("@colyseus/core");
    const { worldId, owner, guests } = await sharedWorld(s.baseUrl, "builder", 1);
    const a = await joinWorld(s, owner, worldId);
    const b = await joinWorld(s, guests[0]!, worldId);
    await b.next("world.snapshot");
    const server = matchMaker.getLocalRoomById(b.room.roomId) as unknown as { severConnection(sid: string): boolean; rt: { config: { reconnectGraceSec: number } } };
    // Under load, detecting a severed socket, the SDK's reconnect and the REST round trip can each
    // take seconds: waits poll with a generous deadline, and steps 1-2 (which test reconnecting
    // INSIDE the window, not its length) run with a long grace. Step 3 restores the server's 3 s
    // grace and asserts the seat is released after it.
    const grace = server.rt.config.reconnectGraceSec;
    const LONG = 20_000;
    server.rt.config.reconnectGraceSec = 60;
    onTestFinished(() => {
      server.rt.config.reconnectGraceSec = grace;
    });
    const bOnA = () => a.room.state.players?.get(b.room.sessionId);
    await waitFor(() => bOnA() !== undefined, LONG, "B visible");
    for (let i = 1; i <= 20; i++) {
      b.send("player.input", input(i));
      await new Promise((r) => setTimeout(r, 33));
    }
    await new Promise((r) => setTimeout(r, 300));
    const pos = { x: bOnA().x, z: bOnA().z };
    const sid = b.room.sessionId;
    // 1) Network blip: the SDK reconnects on its own over the WebSocket (no HTTP needed).
    let reconnected = false;
    b.room.onReconnect(() => (reconnected = true));
    expect(server.severConnection(sid)).toBe(true);
    await waitFor(() => reconnected, LONG, "SDK auto-reconnect");
    expect(b.room.sessionId).toBe(sid);
    await waitFor(() => a.room.state.players.get(sid)?.connected === true, LONG, "B connected again");
    expect(Math.hypot(a.room.state.players.get(sid).x - pos.x, a.room.state.players.get(sid).z - pos.z)).toBeLessThan(0.5);
    expect(a.room.state.players.size).toBe(2);
    // 2) Manual reconnection through REST inside the grace window (same seat, own user only).
    b.room.reconnection.enabled = false;
    const token = b.room.reconnectionToken;
    server.severConnection(sid);
    await waitFor(() => a.room.state.players.get(sid)?.connected === false, LONG, "B marked disconnected");
    const stranger = await as(s.baseUrl, owner).post("/api/rooms/reconnect", { reconnectionToken: token });
    expect(stranger.status).toBe(404);
    const rr = await as(s.baseUrl, guests[0]!).post("/api/rooms/reconnect", { reconnectionToken: token });
    expect(rr.status).toBe(200);
    const b2 = await new Client(s.wsUrl).consumeSeatReservation(rr.body.reservation);
    expect(b2.sessionId).toBe(sid);
    await waitFor(() => a.room.state.players.get(sid)?.connected === true, LONG, "B back via REST");
    // 3) Stay away past the 3 s grace: the seat is released; a new ticket gives a fresh seat.
    server.rt.config.reconnectGraceSec = grace;
    expect(grace).toBe(3);
    b2.reconnection.enabled = false;
    const token2 = b2.reconnectionToken;
    const severedAt = Date.now();
    server.severConnection(sid);
    await waitFor(() => a.room.state.players.get(sid) === undefined, LONG, "seat released after grace");
    expect(Date.now() - severedAt).toBeGreaterThanOrEqual(2_500); // kept through the grace window
    expect((await as(s.baseUrl, guests[0]!).post("/api/rooms/reconnect", { reconnectionToken: token2 })).status).toBe(404);
    const b3 = await joinWorld(s, guests[0]!, worldId);
    expect(b3.room.sessionId).not.toBe(sid);
    await b3.next("world.snapshot");
    await Promise.all([a.room.leave(), b3.room.leave()]);
  }, 120_000);

  it("concurrent ticket requests converge on one room; tick stats are recorded", async () => {
    const { worldId, owner, guests } = await sharedWorld(s.baseUrl, "builder", 3);
    const people = [owner, ...guests, owner];
    const joined = await Promise.all(people.map((g) => joinWorld(s, g, worldId)));
    expect(new Set(joined.map((j) => j.room.roomId)).size).toBe(1);
    await new Promise((r) => setTimeout(r, 500));
    const info = s.world.services.rooms!.rooms(worldId);
    expect(info).toHaveLength(1);
    expect(info[0]!.tick.ticks).toBeGreaterThan(5);
    expect(info[0]!.tick.hz).toBe(30);
    expect(info[0]!.tick.maxMs).toBeGreaterThanOrEqual(info[0]!.tick.p95Ms);
    expect(info[0]!.tick.p95Ms).toBeGreaterThanOrEqual(0);
    const behind = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/behind`);
    expect(behind.status).toBe(200);
    expect(behind.body.provenance.storage).toBe("local");
    expect(behind.body.rooms[0].tick.ticks).toBeGreaterThan(0);
    expect(behind.body.lease.heldByThisProcess.fencingToken).toBeGreaterThan(0);
    expect(behind.body.storageOperations.length).toBeGreaterThan(0);
    expect(behind.body.activeBuilders.length).toBeGreaterThan(0);
    await Promise.all(joined.map((j) => j.room.leave()));
  });
});
