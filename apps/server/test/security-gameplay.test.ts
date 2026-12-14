/**
 * Security / limits, item 1: forged gameplay results. A real WorldRoom (local mode, real SDK
 * clients, treasure-hunt template) is attacked over the wire with made-up message types, server ->
 * client message types, and the real client types with forged payloads or by roles that may not
 * use them. Every check proves the attempt is refused (strike / `server.notice` refused /
 * `game.event` refused) AND that scores, inventory, round state and the DB head revision are
 * unchanged. Gameplay is server-authoritative: only `player.input` / `player.interact` (validated
 * for reach, role, claims and cooldown by the server) can lead to a score.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addPrefab,
  applyTemplate,
  charOf,
  commit,
  type GameClient,
  gameWorld,
  interact,
  place,
  roomOf,
  score,
  sleep,
  type V3,
  waitFor,
  worldPos,
} from "./gameplay-helpers.js";
import { as, joinWorld, newGuest, startWorldServer, type WorldTestServer } from "./world-helpers.js";

const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];

describe("security: forged gameplay results (real room, server-authoritative)", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  /** Treasure hunt world: owner + 1 builder + 1 player (+ a spectator joined through a real invite). */
  async function arena() {
    const w = await gameWorld(s, { builders: 1, players: 1 });
    const chests = ["chest0", "chest1", "chest2"];
    await commit(s, w.owner, w.worldId, chests.map((id, i) => addPrefab(id, "treasure-chest", add(w.spawn, [i * 6 - 6, 0, 8]))));
    await applyTemplate(s, w.owner, w.worldId, "treasureHunt", { chests, coins: 100, winCount: 3 });
    const inv = await as(s.baseUrl, w.owner.guest).post(`/api/worlds/${w.worldId}/invites`, { role: "spectator", expiresInSec: 3600, maxUses: 1 });
    const sg = await newGuest(s.baseUrl, "Spec");
    expect((await as(s.baseUrl, sg).post("/api/invites/redeem", { token: inv.body.token })).status).toBe(200);
    const sj = await joinWorld(s, sg, w.worldId);
    await sj.next("world.snapshot", undefined, 10_000);
    const spectator: GameClient = Object.assign(sj, { guest: sg, userId: sg.userId, sessionId: sj.room.sessionId, seq: 1 });
    expect(sj.ticket.role).toBe("spectator");
    return { ...w, spectator, player: w.players[0]!, builder: w.builders[0]! };
  }

  const near = (worldId: string, id: string): V3 => add(worldPos(s, worldId, id), [0, 0.2, -1.6]);

  /** Server-side snapshot of everything a forged result could change. */
  async function snap(worldId: string, viewer: GameClient, users: string[]) {
    const room = roomOf(viewer);
    const session = room.gameplayHost.session;
    const r = room.state.round;
    const head = await s.db.query(`SELECT head_revision AS r FROM world_branches WHERE world_id = $1 AND id = 'main'`, [worldId]);
    return {
      round: { roundId: r?.roundId, stage: r?.stage, phase: r?.phase, winner: r?.winner, mode: r?.mode },
      scores: Object.fromEntries([...(r?.scores?.entries() ?? [])].map(([k, v]: [string, any]) => [k, v.score])),
      inventory: Object.fromEntries(users.map((u) => [u, JSON.stringify(session.inventoryFor(u).items)])),
      sessionRound: { phase: session.round.phase, roundId: session.round.roundId, winner: session.round.winner ?? null },
      dbHead: head.rows[0]?.r as number,
      memHead: s.world.services.registry.get(worldId, "main")!.service.head.revision as number,
    };
  }

  async function startRound(owner: GameClient, viewer: GameClient): Promise<void> {
    owner.send("round.start", { countdownSec: 0 });
    await waitFor(() => viewer.room.state.round?.stage === "active", 5_000, "round active");
    await sleep(150);
  }

  const strikes = (j: GameClient): number => roomOf(j).seats.get(j.sessionId)?.strikes.length ?? 0;
  const scoreEvents = (j: GameClient) => j.msgs.filter((m) => m.type === "game.event").flatMap((m) => m.payload.events).filter((e: any) => e.type === "score" || e.type === "finish");

  // ---------------------------------------------------------------------------------------------
  it("1.a made-up and server->client message types (score / finish / pickup / round-end / game.event / inventory / role) are struck and change nothing", async () => {
    const w = await arena();
    const P = w.player;
    await startRound(w.owner, P);
    const users = [w.owner.userId, P.userId, w.spectator.userId];
    const before = await snap(w.worldId, w.owner, users);
    expect(before.round.stage).toBe("active");
    const forged: Array<[string, unknown]> = [
      ["score.set", { userId: P.userId, score: 9999 }],
      ["score", { id: P.userId, kind: "user", delta: 9999, score: 9999 }],
      ["round.finish", { userId: P.userId, rank: 1, timeMs: 1 }],
      ["player.finish", { rank: 1 }],
      ["pickup", { targetId: "chest0", coins: 9999 }],
      ["inventory.add", { item: "gold", count: 999 }],
      ["game.event", { tick: 1, events: [{ type: "score", id: P.userId, kind: "user", delta: 9999, score: 9999 }, { type: "finish", userId: P.userId, rank: 1, timeMs: 1 }] }],
      ["game.inventory", { items: [{ id: "gold", count: 999 }] }],
      ["round.state", { phase: "results", winner: P.userId }],
      ["role.update", { role: "owner" }],
    ];
    for (const [type, payload] of forged) P.send(type, payload);
    // The room handled every message (one strike each) without kicking for < strikeLimit.
    await waitFor(() => strikes(P) >= forged.length, 5_000, "strikes recorded");
    expect(strikes(P)).toBe(forged.length);
    await sleep(400);
    const after = await snap(w.worldId, w.owner, users);
    expect(after).toEqual(before);
    expect(score(w.owner, P.userId)).toBe(0);
    expect(scoreEvents(w.owner)).toEqual([]);
    expect(roomOf(P).seats.get(P.sessionId).role).toBe("player");
    // Nothing forged was relayed to the other clients.
    for (const [type] of forged) expect(w.owner.msgs.some((m) => m.type === type && m.payload?.userId === P.userId && type !== "game.event")).toBe(false);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("1.b real round types from roles that may not control rounds (player / spectator) are refused; round state unchanged", async () => {
    const w = await arena();
    const users = [w.owner.userId, w.player.userId, w.spectator.userId];
    // Lobby: a player / spectator cannot start a round.
    const lobby = await snap(w.worldId, w.owner, users);
    for (const j of [w.player, w.spectator]) {
      j.send("round.start", { countdownSec: 0 });
      const n = await j.next("server.notice", (x) => x.code === "refused");
      expect(n.message).toMatch(/Only builders/);
    }
    await sleep(300);
    expect(await snap(w.worldId, w.owner, users)).toEqual(lobby);
    expect(lobby.round.stage).not.toBe("active");

    // Active round: they cannot end / restart / return it either.
    await startRound(w.owner, w.player);
    const active = await snap(w.worldId, w.owner, users);
    for (const j of [w.player, w.spectator]) {
      j.send("round.end", {});
      expect((await j.next("server.notice", (x) => x.code === "refused")).message).toMatch(/Only builders/);
      j.send("round.return", {});
      expect((await j.next("server.notice", (x) => x.code === "refused")).message).toMatch(/Only builders/);
      j.send("round.start", { countdownSec: 0, restart: true });
      expect((await j.next("server.notice", (x) => x.code === "refused")).message).toMatch(/Only builders/);
    }
    await sleep(300);
    expect(await snap(w.worldId, w.owner, users)).toEqual(active);
    expect(w.owner.msgs.some((m) => m.type === "round.end")).toBe(false);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("1.c real types with forged payloads (extra score / winner / position / userId fields) fail strict parsing and change nothing", async () => {
    const w = await arena();
    const P = w.player;
    await startRound(w.owner, P);
    const users = [w.owner.userId, P.userId];
    await place(P, add(w.spawn, [0, 0.5, -4]));
    const pos0 = [...charOf(P).position];
    const before = await snap(w.worldId, w.owner, users);
    const forged: Array<[string, unknown]> = [
      ["player.interact", { targetId: "chest0", action: "use", seq: 1, score: 9999 }],
      ["player.interact", { targetId: "chest0", action: "collect", seq: 2, userId: w.owner.userId }],
      ["player.input", { seq: 1, dt: 1 / 30, move: [0, 1], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false, interact: false, position: [500, 50, 500] }],
      ["player.input", { seq: 2, dt: 30, move: [0, 1], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false, interact: false }],
      ["round.end", { reason: "host", winner: P.userId }],
      ["round.start", { countdownSec: 0, restart: true, winner: P.userId }],
      ["chat.team", { text: "hi", from: w.owner.userId }],
      ["presence.point", { ray: null, hit: null, selection: [], workArea: null, userId: w.owner.userId }],
    ];
    for (const [type, payload] of forged) P.send(type, payload);
    await waitFor(() => strikes(P) >= forged.length, 5_000, "strikes recorded");
    await sleep(400);
    expect(await snap(w.worldId, w.owner, users)).toEqual(before);
    expect(Math.hypot(charOf(P).position[0] - pos0[0], charOf(P).position[2] - pos0[2])).toBeLessThan(0.5);
    expect(w.owner.msgs.some((m) => m.type === "chat.team" || m.type === "presence.point")).toBe(false);
    expect(scoreEvents(w.owner)).toEqual([]);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("1.d pickup claims: out-of-reach, unknown targets and repeated claims of a chest are refused; only one in-reach open scores, once", async () => {
    const w = await arena();
    const P = w.player;
    await startRound(w.owner, P);
    const users = [w.owner.userId, P.userId];
    // Far away from every chest.
    await place(P, add(w.spawn, [0, 0.5, -20]));
    const before = await snap(w.worldId, w.owner, users);
    interact(P, "chest0");
    const refused = await P.next("game.event", (b) => b.events.some((e: any) => e.type === "refused" && e.targetId === "chest0"));
    expect(refused.events.find((e: any) => e.type === "refused").reason).toBe("outOfReach");
    interact(P, "no-such-chest");
    interact(P, "terrain");
    await sleep(400);
    expect(await snap(w.worldId, w.owner, users)).toEqual(before);

    // A legit open in reach scores 100, exactly once; re-claims are refused.
    await place(P, near(w.worldId, "chest0"));
    interact(P, "chest0");
    await waitFor(() => score(w.owner, P.userId) === 100, 5_000, "legit open scores");
    for (let i = 0; i < 4; i++) {
      await sleep(320); // past the per-player interact cooldown
      interact(P, "chest0");
    }
    await sleep(500);
    expect(score(w.owner, P.userId)).toBe(100);
    const r = roomOf(P).state.round;
    expect(r.stage).toBe("active");
    expect(r.winner).toBe("");
    expect((await snap(w.worldId, w.owner, users)).dbHead).toBe(before.dbHead);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("1.e a spectator (observe-only role) cannot claim pickups / score by interacting, even in reach", async () => {
    const w = await arena();
    const S = w.spectator;
    await startRound(w.owner, w.player);
    const users = [w.owner.userId, w.player.userId, S.userId];
    await place(S, near(w.worldId, "chest1"));
    const before = await snap(w.worldId, w.owner, users);
    interact(S, "chest1");
    expect((await S.next("server.notice", (n) => n.code === "refused")).message).toMatch(/Spectators/);
    await sleep(320);
    interact(S, "chest1");
    await sleep(600);
    // Defence in depth: the game session itself refuses a spectator's interaction too.
    const session = roomOf(S).gameplayHost.session;
    expect(session.interact(S.userId, "chest1")).toEqual({ ok: false, reason: "notAllowed" });
    await sleep(200);
    const after = await snap(w.worldId, w.owner, users);
    expect(score(w.owner, S.userId)).toBe(0);
    expect(after).toEqual(before);
    expect(scoreEvents(w.owner)).toEqual([]);
    // The chest is still there for real players.
    await place(w.player, near(w.worldId, "chest1"));
    interact(w.player, "chest1");
    await waitFor(() => score(w.owner, w.player.userId) === 100, 5_000, "player can still open it");
  }, 60_000);
});
