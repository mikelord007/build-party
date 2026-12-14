/**
 * Browser reconnect flow (apps/web/src/net/room.ts, e2e two-friends "reconnect inside the grace
 * window keeps the same seat"): the CLIENT closes its own socket (code 4010, browser offline event,
 * SDK auto-reconnect disabled), the world changes meanwhile, then the client asks
 * `POST /api/rooms/reconnect` with `room.reconnectionToken` and consumes the returned reservation.
 * It must get the SAME seat (sessionId, character, gameplay player) and catch up on missed edits.
 */
import { Client } from "@colyseus/sdk";
import { matchMaker } from "@colyseus/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, box, joinWorld, proposal, sharedWorld, startWorldServer, waitFor, type WorldTestServer } from "./world-helpers.js";

describe("rooms: browser-style reconnect keeps the seat", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer({ rooms: { reconnectGraceSec: 20 } });
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  it("client-initiated close (4010) then REST reconnect within grace -> same sessionId, same character, catches up", async () => {
    const { worldId, owner, guests } = await sharedWorld(s.baseUrl, "builder", 1);
    const a = await joinWorld(s, owner, worldId);
    const b = await joinWorld(s, guests[0]!, worldId);
    await Promise.all([a.next("world.snapshot"), b.next("world.snapshot")]);
    const sid = b.room.sessionId;
    const room = matchMaker.getLocalRoomById(b.room.roomId) as any;
    await waitFor(() => a.room.state.players?.get(sid) !== undefined, 5_000, "B visible");
    const char0 = { ...room.characterOf(sid) };
    // Exactly what the web client does: auto-reconnect off, close its socket on `offline`.
    b.room.reconnection.enabled = false;
    const token = b.room.reconnectionToken;
    (b.room as any).connection.close(4010, "offline");
    await waitFor(() => a.room.state.players.get(sid)?.connected === false, 10_000, "B marked away");
    // The world changes while B is away.
    a.send("edit.propose", proposal(worldId, 1, [{ op: "add", entity: box("while-away", [3, 10, 3]) }]));
    await a.next("edit.committed");
    await new Promise((r) => setTimeout(r, 2000));
    const rr = await as(s.baseUrl, guests[0]!).post("/api/rooms/reconnect", { reconnectionToken: token });
    expect(rr.status, JSON.stringify(rr.body)).toBe(200);
    const b2 = await new Client(s.wsUrl).consumeSeatReservation(rr.body.reservation);
    const msgs: Array<{ type: string; payload: any }> = [];
    b2.onMessage("*", (type: string | number, payload: any) => msgs.push({ type: String(type), payload }));
    expect(b2.sessionId).toBe(sid);
    await waitFor(() => a.room.state.players.get(sid)?.connected === true, 10_000, "B back");
    expect(a.room.state.players.size).toBe(2);
    expect([...a.room.state.players.values()].filter((p: any) => p.userId === guests[0]!.userId)).toHaveLength(1);
    const c = room.characterOf(sid);
    expect(Math.hypot(c.position[0] - char0.position[0], c.position[2] - char0.position[2])).toBeLessThan(0.5);
    const headRev = s.world.services.registry.get(worldId, "main")!.service.head.revision;
    await waitFor(() => msgs.some((m) => (m.type === "edit.committed" && m.payload.operation.revision === headRev) || m.type === "world.snapshot"), 10_000, "catch-up");
    expect(room.seats.get(sid).sentRevision).toBe(headRev);
    await Promise.all([a.room.leave(), b2.leave()]);
  }, 60_000);

  it("a second reconnect cycle on an already-reconnected seat, and a silent drop (no close frame, server ping timeout), both keep the seat", async () => {
    const { worldId, owner, guests } = await sharedWorld(s.baseUrl, "builder", 1);
    const a = await joinWorld(s, owner, worldId);
    let b: any = (await joinWorld(s, guests[0]!, worldId)).room;
    await a.next("world.snapshot");
    const sid: string = b.sessionId;
    await waitFor(() => a.room.state.players?.get(sid) !== undefined, 5_000, "B visible");
    const back = async (): Promise<any> => {
      await waitFor(() => a.room.state.players.get(sid)?.connected === false, 20_000, "B marked away");
      const rr = await as(s.baseUrl, guests[0]!).post("/api/rooms/reconnect", { reconnectionToken: b.reconnectionToken });
      expect(rr.status, JSON.stringify(rr.body)).toBe(200);
      const nb = await new Client(s.wsUrl).consumeSeatReservation(rr.body.reservation);
      expect(nb.sessionId).toBe(sid);
      await waitFor(() => a.room.state.players.get(sid)?.connected === true, 10_000, "B back");
      expect(a.room.state.players.size).toBe(2);
      return nb;
    };
    for (let cycle = 0; cycle < 2; cycle++) {
      b.reconnection.enabled = false;
      b.connection.close(4010, "offline");
      b = await back();
    }
    // Silent drop (no close frame): the server stops seeing pongs, its ping check times out and
    // terminates the socket (what an offline browser whose close frame never arrives looks like).
    b.reconnection.enabled = false;
    const room = matchMaker.getLocalRoomById(b.roomId) as any;
    room.seats.get(sid).client.ref.removeAllListeners("pong");
    b = await back();
    await Promise.all([a.room.leave(), b.leave()]);
  }, 90_000);
});
