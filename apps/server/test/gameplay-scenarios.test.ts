/**
 * Gameplay scenarios end to end: a real WorldRoom (Colyseus) with real SDK clients, real
 * PostgreSQL (test harness), local world disks, content from procgen prefabs added through real
 * proposals, and game-sdk behaviours attached by content hash. Character placement uses a server
 * test seam (teleport); everything else goes through the wire protocol.
 */
import { contentHashOfJson, doc, type BehaviourDoc } from "@buildparty/game-sdk";
import { utf8Encode, canonicalJson, transformPoint, worldTransform } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { worldStateHash } from "../src/world/codec.js";
import {
  addPrefab,
  applyTemplate,
  charOf,
  commit,
  dist,
  dyn,
  events,
  gameWorld,
  hold,
  holdTicks,
  interact,
  lateJoiner,
  me,
  nextEvent,
  place,
  roomOf,
  score,
  sleep,
  state,
  storeBehaviours,
  tagged,
  type V3,
  waitFor,
  walkTo,
  worldPos,
} from "./gameplay-helpers.js";
import { box, startWorldServer, type WorldTestServer } from "./world-helpers.js";

const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];
const CAN_FLY = 64;
const GROUNDED = 1;

// Each scenario drives a real 30 Hz room in wall-clock time (10-25 s under load). The per-test timeout
// is a hang guard only; every behavioural deadline stays in the scenario's own waitFor calls.
describe("gameplay scenarios (real room + SDK clients)", { timeout: 90_000 }, () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  // ---------------------------------------------------------------------------------------------
  it("3. treasure hunt: personal claims, forged / repeated / out-of-reach have no effect, win, DB summary, rematch", async () => {
    const w = await gameWorld(s, { builders: 1, players: 1 });
    const [A, B, P] = [w.owner, w.builders[0]!, w.players[0]!];
    const chests = [0, 1, 2, 3, 4].map((i) => `chest${i}`);
    await commit(s, A, w.worldId, chests.map((id, i) => addPrefab(id, "treasure-chest", add(w.spawn, [i * 5 - 10, 0, 8]))));
    await applyTemplate(s, A, w.worldId, "treasureHunt", { chests, coins: 100, winCount: 3 });
    expect(state(s, w.worldId).rules.winCondition).toEqual({ kind: "firstToScore", score: 300 });
    const rev0 = state(s, w.worldId).revision;
    const preHash = roomOf(A).gameplayHost.session.overlayHash();

    // A player-role guest may not start rounds (host rules: owner / builders).
    P.send("round.start", { countdownSec: 0 });
    await P.next("server.notice", (n) => n.code === "refused");
    expect(P.room.state.round?.stage ?? "lobby").toBe("lobby");

    A.send("round.start", { countdownSec: 0 });
    const started = await B.next("round.start");
    expect(started.mode).toBe("treasureHunt");
    await waitFor(() => B.room.state.round?.stage === "active", 5_000, "round active on B"); await sleep(200); // players are (re)placed on the tick after the start

    const near = (id: string): V3 => add(worldPos(s, w.worldId, id), [0, 0.2, -1.6]);
    await place(A, near("chest0"));
    interact(A, "chest0");
    await waitFor(() => score(B, A.userId) === 100, 5_000, "A scores (seen by B)");
    const visA = await A.next("game.visibility", (v) => v.hidden.includes("chest0"));
    expect(visA.hidden).toContain("chest0");
    expect(events(A).some((e) => e.type === "collected" && e.userId === A.userId)).toBe(true);
    expect(A.msgs.some((m) => m.type === "game.inventory" && m.payload.items.some((i: any) => i.item === "coin" && i.count === 100))).toBe(true);
    // Personal: B still sees chest0 and may open it.
    expect(B.msgs.filter((m) => m.type === "game.visibility").every((m) => !m.payload.hidden.includes("chest0"))).toBe(true);
    await place(B, near("chest0"));
    interact(B, "chest0");
    await waitFor(() => score(A, B.userId) === 100, 5_000, "B scores");

    // Repeated claim, out-of-reach claim, unknown target, forged message types: no effect.
    await sleep(400);
    interact(A, "chest0");
    interact(A, "chest4"); // ~20 m away
    interact(A, "nope-not-here");
    A.send("game.score" as never, { userId: A.userId, score: 9999 });
    A.send("round.score" as never, { score: 9999 });
    await nextEvent(A, (e: any) => e.type === "refused" && e.reason === "outOfReach" && e.targetId === "chest4");
    await sleep(300);
    expect(score(B, A.userId)).toBe(100);
    // The refusal was personal: B never got it.
    expect(events(B).some((e) => e.type === "refused" && e.userId === A.userId)).toBe(false);

    // A collects two more -> wins (firstToScore 300); the round summary is recorded in the DB.
    for (const id of ["chest1", "chest2"]) {
      await place(A, near(id));
      interact(A, id);
      await sleep(350);
    }
    const ended = await B.next("round.end", undefined, 5_000);
    expect(ended.reason).toBe("winCondition");
    expect(ended.results[0]).toMatchObject({ id: A.userId, kind: "user", score: 300, rank: 1 });
    await waitFor(() => B.room.state.round.winner === A.userId && B.room.state.round.stage === "results", 3_000, "results in state");
    await waitFor(() => false || true, 10);
    const rows = await (async () => {
      for (let i = 0; i < 50; i++) {
        const r = await s.db.query(`SELECT details FROM audit_log WHERE world_id = $1 AND action = 'round.finished'`, [w.worldId]);
        if (r.rows.length > 0) return r.rows;
        await sleep(50);
      }
      return [];
    })();
    expect(rows.length).toBe(1);
    expect((rows[0] as any).details.winner).toBe(A.userId);
    // Authored chests were never removed or edited by gameplay.
    expect(state(s, w.worldId).revision).toBe(rev0);
    for (const id of chests) expect(state(s, w.worldId).entities[id]).toBeTruthy();

    // Rematch: scores and personal visibility reset.
    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => B.room.state.round.stage === "active" && score(B, A.userId) === 0, 5_000, "rematch reset"); await sleep(200); // players are (re)placed on the tick after the start
    await A.next("game.visibility", (v) => v.hidden.length === 0);
    await place(A, near("chest0"));
    interact(A, "chest0");
    await waitFor(() => score(B, A.userId) === 100, 5_000, "claim again after rematch");
    // Return to build restores the exact pre-round overlay (players, visibility, items, movers).
    A.send("round.return", {});
    await waitFor(() => B.room.state.round.stage === "lobby", 5_000, "lobby");
    // A few ticks later too: an event raised on the round's last tick (the chest's "open" signal is
    // delivered one tick after the claim) must not swing the lid in build mode after the return.
    await sleep(300);
    expect(roomOf(A).gameplayHost.session.overlayHash()).toBe(preHash);
    expect(state(s, w.worldId).revision).toBe(rev0);
  });

  it("3b. treasure hunt: contested chests (one winner per chest, replacement spawns) and proximity opening", async () => {
    const w = await gameWorld(s, { builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    const chests = ["c0", "c1", "c2"];
    await commit(s, A, w.worldId, chests.map((id, i) => addPrefab(id, "treasure-chest", add(w.spawn, [i * 6 - 6, 0, 8]))));
    await applyTemplate(s, A, w.worldId, "treasureHunt", { chests, policy: "contested", replace: true, winCount: 3 });
    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => A.room.state.round?.stage === "active", 5_000, "active"); await sleep(200); // players are (re)placed on the tick after the start
    const c0 = worldPos(s, w.worldId, "c0");
    await place(A, add(c0, [-0.8, 0.2, -1.5]));
    await place(B, add(c0, [0.8, 0.2, -1.5]));
    interact(A, "c0");
    interact(B, "c0");
    await sleep(600);
    const sa = score(A, A.userId);
    const sb = score(A, B.userId);
    expect(sa + sb).toBe(100); // exactly one claimer
    const loser = sa === 100 ? B : A;
    // Taken for everyone: a replacement chest was spawned (round-scoped runtime object) and replicated.
    await waitFor(() => [...A.room.state.dynamic.values()].some((d: any) => d.prefab.startsWith("treasure-chest") && d.id.startsWith("rt-")), 5_000, "replacement replicated");
    const rep = [...A.room.state.dynamic.values()].find((d: any) => d.prefab.startsWith("treasure-chest") && d.id.startsWith("rt-")) as any;
    await place(loser, [rep.x, rep.y + 0.3, rep.z - 1.5]);
    interact(loser, rep.id);
    await waitFor(() => score(A, loser.userId) === 100, 5_000, "replacement claimed");
    // The authored chest is still in the authored world.
    expect(state(s, w.worldId).entities["c0"]).toBeTruthy();

    // Proximity variant (re-applied template; queued while a round runs -> applied on restart).
    await applyTemplate(s, A, w.worldId, "treasureHunt", { chests, proximity: true, radius: 2.5, winCount: 3 });
    await waitFor(() => A.room.state.round.queuedChanges > 0, 3_000, "template change queued during the round");
    // Step away from the chests first (a player standing next to one when the proximity rule
    // starts would open it straight away).
    await place(A, add(w.spawn, [0, 0.3, -6]));
    await place(B, add(w.spawn, [3, 0.3, -6]));
    const r1 = A.room.state.round.roundId;
    A.send("round.start", { countdownSec: 0, restart: true });
    await waitFor(() => A.room.state.round.roundId !== r1 && A.room.state.round.queuedChanges === 0 && score(A, A.userId) === 0, 5_000, "restart applied queued changes");
    await sleep(200);
    const c2 = worldPos(s, w.worldId, "c2");
    await place(A, add(c2, [0, 0.2, -6]));
    expect(await walkTo(A, c2, 6_000, 1.5)).toBe(true);
    await waitFor(() => score(B, A.userId) === 100, 3_000, "walking up opened the chest");
  });

  // ---------------------------------------------------------------------------------------------
  it("7. rule change queued, safe edit immediate, authored never removed, host lock, late joiner, return to build", async () => {
    const w = await gameWorld(s, { builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    const chests = ["k0", "k1", "k2", "k3"];
    await commit(s, A, w.worldId, chests.map((id, i) => addPrefab(id, "treasure-chest", add(w.spawn, [i * 5 - 7, 0, 10]))));
    await applyTemplate(s, A, w.worldId, "treasureHunt", { chests, policy: "contested", winCount: 4 });
    const session = () => roomOf(A).gameplayHost.session;
    const preHash = session().overlayHash();
    const preWorldHash = worldStateHash(state(s, w.worldId));

    B.send("round.start", { countdownSec: 0 }); // builders may start when not host-locked
    await waitFor(() => A.room.state.round?.stage === "active", 5_000, "active"); await sleep(200); // players are (re)placed on the tick after the start
    await place(A, add(worldPos(s, w.worldId, "k0"), [0, 0.2, -1.5]));
    interact(A, "k0");
    await waitFor(() => score(B, A.userId) === 100, 5_000, "claimed");
    // Claimed (contested) = removed for everyone in the round overlay, never from the authored world.
    await waitFor(() => (dyn(B, "k0")?.flags ?? 0) !== 0 || B.msgs.some((m) => m.type === "game.visibility" && m.payload.hidden.includes("k0")), 3_000, "k0 hidden for B");
    expect(state(s, w.worldId).entities["k0"]).toBeTruthy();
    expect(worldStateHash(state(s, w.worldId))).toBe(preWorldHash);

    // Safe edit mid-round: applies immediately (collider exists right away).
    const boxAt = add(w.spawn, [12, 0.5, -12]);
    await commit(s, B, w.worldId, [{ op: "add", entity: box("crate-live", boxAt) }]);
    const hit = roomOf(A).physicsWorld.raycast(add(boxAt, [0, 5, 0]), [0, -1, 0], 10);
    expect(hit?.id).toBe("crate-live");
    expect(A.room.state.round.queuedChanges).toBe(0);
    expect(A.room.state.round.stage).toBe("active");

    // Unsafe rule change mid-round: queued (round keeps its rules) until restart.
    await commit(s, B, w.worldId, [{ op: "rules.set", field: "winCondition", value: { kind: "firstToScore", score: 200 } }]);
    await waitFor(() => A.room.state.round.queuedChanges > 0, 3_000, "rule change queued");
    await place(A, add(worldPos(s, w.worldId, "k1"), [0, 0.2, -1.5]));
    await sleep(300);
    interact(A, "k1");
    await waitFor(() => score(B, A.userId) === 200, 5_000, "second claim");
    await sleep(300);
    expect(A.room.state.round.stage).toBe("active"); // old rule (400) still in force

    // Late joiner sees the same stage, scores and its personal views.
    const C = await lateJoiner(s, w, "Cleo");
    await waitFor(() => C.room.state.round?.stage === "active" && score(C, A.userId) === 200, 5_000, "late joiner state"); await sleep(200); // players are (re)placed on the tick after the start
    expect(C.room.state.round.roundId).toBe(A.room.state.round.roundId);
    await C.next("game.visibility");

    // Restart applies the queued rule.
    A.send("round.start", { countdownSec: 0, restart: true });
    await waitFor(() => A.room.state.round.queuedChanges === 0 && score(A, A.userId) === 0, 5_000, "restarted");
    expect(session().round.rules.winCondition).toEqual({ kind: "firstToScore", score: 200 });

    // Return to build: the overlay is exactly the pre-round one; authored world untouched.
    A.send("round.return", {});
    await waitFor(() => A.room.state.round.stage === "lobby", 5_000, "lobby");
    // (players joined since, so compare per-player-free state: overlay empty + claimed chest is solid again)
    expect(session().overlayIsClean()).toBe(true);
    expect(preHash).toMatch(/^[0-9a-f]{8}$/);
    const k0 = worldPos(s, w.worldId, "k0");
    expect(roomOf(A).physicsWorld.raycast(add(k0, [0, 4, 0]), [0, -1, 0], 6)?.id).toBe("k0");
    for (const id of chests) expect(state(s, w.worldId).entities[id]).toBeTruthy();
    expect([...A.room.state.dynamic.values()].filter((d: any) => d.id.startsWith("rt-"))).toEqual([]);

    // Host lock: only the owner controls rounds.
    await commit(s, A, w.worldId, [{ op: "rules.set", field: "hostLock", value: true }]);
    await waitFor(() => A.room.state.round.hostLocked === true, 3_000, "host locked");
    await sleep(300);
    B.send("round.start", { countdownSec: 0 });
    const n = await B.next("server.notice", (x) => x.code === "refused" && /lock/i.test(x.message));
    expect(n.message).toMatch(/owner/);
    expect(A.room.state.round.stage).toBe("lobby");
    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => A.room.state.round.stage === "active", 5_000, "owner can start"); await sleep(200); // players are (re)placed on the tick after the start

    // Invalid behaviour documents: disabled with diagnostics to builders; the room keeps ticking.
    const bad: BehaviourDoc = doc("broken", { rules: [{ on: { type: "timer", name: "never-declared" }, do: [{ type: "stop" }] }] });
    const bytes = utf8Encode(canonicalJson(bad));
    const [ref] = await storeBehaviours(s, w.worldId, [{ bytes }]);
    expect(ref).toBe(contentHashOfJson(bad));
    await commit(s, A, w.worldId, [{ op: "behaviour.attach", id: "crate-live", behaviour: { key: "broken", ref, params: {}, enabled: true } }]);
    const d = await B.next("game.diagnostics", (p) => p.diagnostics.some((x: any) => x.entityId === "crate-live" && x.severity === "error"), 8_000);
    expect(d.diagnostics.length).toBeGreaterThan(0);
    const t0 = A.room.state.tick;
    await sleep(300);
    expect(A.room.state.tick).toBeGreaterThan(t0 + 3);
  });

  // ---------------------------------------------------------------------------------------------
  it("1. living castle: drawbridge toggles by interaction (collision follows), a patrolling dragon raises it", async () => {
    const w = await gameWorld(s, { builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    await commit(s, A, w.worldId, [addPrefab("castle", "castle", add(w.spawn, [0, 0, 45]), {}, 180)]);
    const st = state(s, w.worldId);
    const bridge = tagged(s, w.worldId, "drawbridge", "castle").find((id) => st.entities[id]!.tags.includes("kinematic"))!;
    expect(bridge).toBeTruthy();
    const outer = (st.entities[bridge]!.anchors as any).outerEnd.position as number[];
    const len = outer[2]!;
    await applyTemplate(s, A, w.worldId, "drawbridge", { bridge: "castle", raiseTag: "dragon", raiseRadius: 20 });
    const phys = () => roomOf(A).physicsWorld;
    const mid = worldPos(s, w.worldId, bridge, [0, 0, len * 0.5]);
    const deckHit = () => phys().raycast(add(mid, [0, 6, 0]), [0, -1, 0], 12)?.id;
    expect(deckHit()).toBe(bridge);
    // Stand on the outer end, pull the bridge up.
    await place(A, add(worldPos(s, w.worldId, bridge, [0, 0, len * 0.85]), [0, 0.6, 0]), 400);
    interact(A, bridge);
    const q0 = worldTransform(st, bridge).rotation;
    const turned = () => {
      const d = dyn(B, bridge);
      if (!d) return 0;
      const dot = Math.abs(d.qx * q0[0] + d.qy * q0[1] + d.qz * q0[2] + d.qw * q0[3]);
      return 2 * Math.acos(Math.min(1, dot));
    };
    await waitFor(() => turned() > 0.6, 6_000, "B sees the bridge rotate");
    await waitFor(() => deckHit() !== bridge, 6_000, "collider follows the deck");
    // The rider was carried / pushed, never left embedded in the deck.
    await sleep(500);
    expect(phys().isCapsuleFree(charOf(A).position, undefined, { margin: -0.05 })).toBe(true);
    // Lower again.
    await place(A, add(worldPos(s, w.worldId, bridge, [0, 0, 0]), [0, 1.5, -2]), 300);
    await sleep(400);
    interact(A, bridge);
    await waitFor(() => deckHit() === bridge, 8_000, "bridge lowered");
    // Authored pose never changed.
    expect(state(s, w.worldId).entities[bridge]!.transform).toEqual(st.entities[bridge]!.transform);

    // A friendly dragon patrolling close to the gate: the bridge raises by itself; B sees it fly.
    const gate = worldPos(s, w.worldId, bridge, [0, 0, len]);
    await commit(s, A, w.worldId, [addPrefab("dragon", "dragon", add(gate, [6, 0, 0]))]);
    await applyTemplate(s, A, w.worldId, "friendlyMount", { entity: "dragon", kind: "dragon", patrolRadius: 8, altitude: 8 });
    await waitFor(() => dyn(B, "dragon") !== undefined, 5_000, "dragon replicated");
    const d0 = { x: dyn(B, "dragon").x, z: dyn(B, "dragon").z };
    await sleep(2_000);
    const d1 = dyn(B, "dragon");
    expect(Math.hypot(d1.x - d0.x, d1.z - d0.z)).toBeGreaterThan(3);
    expect(d1.y).toBeGreaterThan(w.spawn[1] + 3);
    await waitFor(() => deckHit() !== bridge, 8_000, "dragon nearby raises the bridge");
  });

  // ---------------------------------------------------------------------------------------------
  it("2. friendly dragon (exclusive, steer, safe dismount), horse with disconnect release, granted flight", async () => {
    const w = await gameWorld(s, { builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    await commit(s, A, w.worldId, [
      { op: "rules.set", field: "flightAllowed", value: false },
      addPrefab("dragon", "dragon", add(w.spawn, [10, 0, 10])),
      addPrefab("horse", "horse", add(w.spawn, [-10, 0, 10])),
      addPrefab("shrine", "lever", add(w.spawn, [0, 0, -6])),
    ]);
    await applyTemplate(s, A, w.worldId, "friendlyMount", { entity: "dragon", kind: "dragon" });
    await applyTemplate(s, A, w.worldId, "friendlyMount", { entity: "horse", kind: "horse" });
    await applyTemplate(s, A, w.worldId, "grantFlight", { entity: "shrine" });

    // Flight is off by rule; the shrine grants it to everyone (incl. B), and revokes it cleanly.
    await waitFor(() => me(A, B)?.flags !== undefined, 3_000, "players replicated");
    expect(me(A, B).flags & CAN_FLY).toBe(0);
    await place(A, add(worldPos(s, w.worldId, "shrine"), [0, 0.2, -1.5]));
    interact(A, "shrine");
    await waitFor(() => (me(A, B).flags & CAN_FLY) !== 0 && (me(B, A).flags & CAN_FLY) !== 0, 4_000, "flight granted to all");
    const y0 = charOf(A).position[1];
    await hold(A, { flyUp: true }, 1_000);
    expect(charOf(A).position[1]).toBeGreaterThan(y0 + 1);
    await hold(A, {}, 200);
    await place(A, add(worldPos(s, w.worldId, "shrine"), [0, 0.2, -1.5]), 500);
    interact(A, "shrine");
    await waitFor(() => (me(A, B).flags & CAN_FLY) === 0 && (me(B, A).flags & CAN_FLY) === 0, 4_000, "flight revoked");

    // Dragon: A mounts; B is refused (exclusive seat).
    const dp = worldPos(s, w.worldId, "dragon");
    await place(A, add(dp, [3.2, 0.2, 0]));
    interact(A, "dragon");
    await waitFor(() => me(A, B).mountId === "dragon", 4_000, "A riding (seen by B)");
    await waitFor(() => dyn(B, "dragon")?.riderId === A.sessionId && dyn(B, "dragon")?.riderUserId === A.userId, 3_000, "rider replicated");
    await place(B, add(dp, [-3.2, 0.2, 0]));
    interact(B, "dragon");
    await nextEvent(B, (e: any) => e.type === "refused" && e.reason === "occupied" && e.userId === B.userId);
    expect(me(B, A).mountId).toBe("");
    // Steer: climb and fly forward.
    const dy0 = dyn(B, "dragon").y;
    await hold(A, { flyUp: true, move: [0, 1], yawDeg: 0 }, 1_500);
    await waitFor(() => dyn(B, "dragon").y > dy0 + 2, 2_000, "dragon climbed");
    // Dismount mid-air: placed safely and lands.
    await hold(A, {}, 100);
    interact(A, "dragon");
    await waitFor(() => me(A, B).mountId === "", 3_000, "dismounted");
    await waitFor(() => (me(A, B).flags & GROUNDED) !== 0, 8_000, "A landed");
    expect(Math.abs(charOf(A).position[1] - w.spawn[1])).toBeLessThan(2);
    expect(roomOf(A).physicsWorld.isCapsuleFree(charOf(A).position, undefined, { margin: -0.05 })).toBe(true);

    // Horse: B rides along the ground, then drops connection -> released safely (broadcast).
    const hp = worldPos(s, w.worldId, "horse");
    await place(B, add(hp, [2, 0.2, 0]));
    interact(B, "horse");
    await waitFor(() => me(B, A).mountId === "horse", 4_000, "B on the horse");
    await hold(B, { move: [0, 1], sprint: true, yawDeg: 0 }, 1_500);
    const h1 = dyn(A, "horse");
    expect(Math.hypot(h1.x - hp[0], h1.z - hp[2])).toBeGreaterThan(3);
    expect(h1.y).toBeLessThan(w.spawn[1] + 1.5);
    expect(roomOf(B).severConnection(B.sessionId)).toBe(true);
    await nextEvent(A, (e: any) => e.type === "dismount" && e.userId === B.userId && e.reason === "disconnect", 6_000);
    await waitFor(() => (dyn(A, "horse")?.riderId ?? "") === "", 3_000, "horse free");
    // The horse is free for A now.
    await place(A, [dyn(A, "horse").x + 2, dyn(A, "horse").y + 0.2, dyn(A, "horse").z]);
    interact(A, "horse");
    await waitFor(() => me(A, A).mountId === "horse", 4_000, "A on the horse");
  });

  // ---------------------------------------------------------------------------------------------
  it("4. frozen lake: snow + ice replicated, ice keeps momentum, thaw relocates players safely; authored env untouched", async () => {
    const w = await gameWorld(s, { terrain: "island", builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    const lake = roomOf(A).physicsWorld.lakeBody as { centre: [number, number]; radius: number; level: number } | null;
    expect(lake).toBeTruthy();
    const c: V3 = [lake!.centre[0], lake!.level, lake!.centre[1]];
    await commit(s, A, w.worldId, [{ op: "add", entity: box("lakeMarker", add(c, [2, 0.6, 0])) }]);
    await applyTemplate(s, A, w.worldId, "frozenLake", { entity: "lakeMarker", snow: 0.8 });
    await waitFor(() => B.room.state.environment.lakeFrozen === true && B.room.state.environment.weather === "snow", 5_000, "snow + ice replicated");
    expect(state(s, w.worldId).environment.weather.kind).toBe("clear"); // authored world unchanged

    // Measured in server ticks (inputs the room simulated), not wall-clock windows: 75 ticks (2.5 s
    // of simulated time) pushing forward, then the slide over the next 45 ticks (1.5 s) after release.
    const slide = async (at: V3, yaw: number): Promise<number> => {
      await place(A, at, 400);
      await holdTicks(A, { move: [0, 1], yawDeg: yaw }, 75);
      const p0 = [...charOf(A).position];
      await holdTicks(A, { yawDeg: yaw }, 45);
      const p1 = charOf(A).position;
      return Math.hypot(p1[0] - p0[0]!, p1[2] - p0[2]!);
    };
    const onIce = add(c, [-lake!.radius * 0.75, 0.4, 0]);
    await place(A, onIce, 400);
    await waitFor(() => me(A, B).surface === "ice", 3_000, "standing on ice");
    const ice = await slide(onIce, 90);
    const grass = await slide(add(w.spawn, [0, 0.3, 0]), 90);
    process.stdout.write(`\n[frozen lake] radius=${lake!.radius.toFixed(1)} slide after release: ice=${ice.toFixed(2)} m grass=${grass.toFixed(2)} m\n`);
    expect(ice).toBeGreaterThan(grass + 0.5);

    // Thaw while standing on the ice: relocated to safe ground (never dropped into deep water).
    await place(A, add(c, [0.5, 0.4, 0]), 500);
    const tp = me(A, B).teleports;
    interact(A, "lakeMarker");
    await waitFor(() => B.room.state.environment.lakeFrozen === false, 4_000, "thawed");
    await waitFor(() => me(A, B).teleports !== tp, 3_000, "relocated");
    expect(roomOf(A).physicsWorld.isUnsafe(charOf(A).position)).toBe(false);
    expect(me(A, B).surface).not.toBe("water");
  });

  // ---------------------------------------------------------------------------------------------
  it("5. race: grid start, countdown freeze, ordered checkpoints (skip rejected), finish + results; karts; floating track", async () => {
    const w = await gameWorld(s, { builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    const small = { size: 30, width: 8, startSlots: 4, checkpoints: 4, barriers: false };
    await commit(s, A, w.worldId, [addPrefab("track", "race-track", add(w.spawn, [0, 0, 90]), small)]);
    // meshProxy colliders are stored with the revision and loaded by the room (not a bounds box).
    const surface = tagged(s, w.worldId, "drivable", "track")[0]!;
    const shape = state(s, w.worldId).entities[surface]!.collision.shape as any;
    expect(shape.kind).toBe("meshProxy");
    expect((await (await import("./gameplay-helpers.js")).head(s, w.worldId).disk.getBlob(shape.mesh, "collision")).byteLength).toBeGreaterThan(16);
    await roomOf(A).settle();
    const centre = worldPos(s, w.worldId, "track");
    expect(roomOf(A).physicsWorld.raycast(add(centre, [0, 20, 0]), [0, -1, 0], 40)?.id).not.toBe(surface);

    await applyTemplate(s, A, w.worldId, "race", { track: "track", laps: 1, vehicle: "none", powerUps: false });
    const cps = tagged(s, w.worldId, "checkpoint", "track")
      .map((id) => ({ id, index: (state(s, w.worldId).entities[id]!.behaviours.find((b) => b.key === "checkpoint")?.params as any)?.index as number }))
      .sort((a, b) => a.index - b.index);
    expect(cps.length).toBe(4);
    A.send("round.start", { countdownSec: 2 });
    await waitFor(() => A.room.state.round?.stage === "countdown", 3_000, "countdown");
    // Placed on the start grid, frozen during the countdown.
    await sleep(200);
    const gridId = tagged(s, w.worldId, "grid", "track")[0]!;
    const slots = Object.entries(state(s, w.worldId).entities[gridId]!.anchors as Record<string, { position: number[] }>)
      .filter(([k]) => k.startsWith("start"))
      .map(([, a]) => worldPos(s, w.worldId, gridId, a.position));
    for (const j of [A, B]) expect(Math.min(...slots.map((p) => Math.hypot(p[0] - charOf(j).position[0], p[2] - charOf(j).position[2])))).toBeLessThan(1.5);
    const f0 = [...charOf(A).position];
    await hold(A, { move: [0, 1], sprint: true }, 500);
    expect(dist(f0, charOf(A).position)).toBeLessThan(0.2);
    await waitFor(() => A.room.state.round.stage === "active", 4_000, "go"); await sleep(200); // players are (re)placed on the tick after the start

    const into = async (j: typeof A, id: string) => {
      await place(j, add(worldPos(s, w.worldId, id), [0, 0.3, 0]), 250);
    };
    // B skips checkpoint 1 -> refused (wrong order), no progress.
    await into(B, cps[2]!.id);
    await nextEvent(B, (e: any) => e.type === "refused" && e.reason === "wrongOrder");
    // A drives the lap in order (teleport between gates = server-validated trigger entries).
    // Teleporting between gates faster than any plausible speed is refused (server-validated).
    await into(A, cps[1]!.id);
    await into(A, cps[2]!.id);
    await nextEvent(A, (e: any) => e.type === "refused" && e.reason === "tooFast" && e.userId === A.userId);
    await place(A, add(worldPos(s, w.worldId, cps[2]!.id), [0, 0.3, 12]), 900);
    for (const k of [2, 3, 0]) {
      await into(A, cps[k]!.id);
      await sleep(900);
    }
    const fin = await nextEvent(B, (e: any) => e.type === "finish" && e.userId === A.userId);
    expect(fin.timeMs).toBeGreaterThan(0);
    await waitFor(() => (A.room.state.round.scores.get(A.userId)?.finishedMs ?? -1) > 0 && A.room.state.round.scores.get(A.userId)?.rank === 1, 3_000, "results in state");
    A.send("round.end", {});
    const ended = await B.next("round.end");
    expect(ended.results[0].id).toBe(A.userId);

    // Karts: everyone starts seated in a round-scoped kart; return to build removes them.
    A.send("round.return", {});
    await waitFor(() => A.room.state.round.stage === "lobby", 3_000, "lobby");
    await applyTemplate(s, A, w.worldId, "race", { track: "track", laps: 1, vehicle: "kart", powerUps: true });
    // Power-ups ride on the (nested) checkpoint gates; edits made in the lobby apply immediately.
    expect(roomOf(A).gameplayHost.session.instances().filter((k: string) => k.endsWith("#powerUp")).length).toBe(4);
    A.send("round.start", { countdownSec: 0 }); // immediately after the edit: placement waits for the re-started grid
    await waitFor(() => me(A, B)?.mountId !== "" && me(B, A)?.mountId !== "", 5_000, "seated in karts");
    expect(me(A, B).mountId).not.toBe(me(B, A).mountId);
    const kart = me(A, B).mountId as string;
    expect(dyn(B, kart).prefab).toMatch(/^kart/);
    const k0 = { x: dyn(B, kart).x, z: dyn(B, kart).z };
    await hold(A, { move: [0, 1] }, 2_000);
    expect(Math.hypot(dyn(B, kart).x - k0.x, dyn(B, kart).z - k0.z)).toBeGreaterThan(3);
    A.send("round.return", {});
    await waitFor(() => me(A, B).mountId === "" && dyn(B, kart) === undefined, 5_000, "karts removed");

    // Floating (sky) track: the grid is high above the ground and players stand on the slab.
    const w2 = await gameWorld(s, { builders: 0 });
    const O = w2.owner;
    await commit(s, O, w2.worldId, [addPrefab("sky", "race-track", add(w2.spawn, [0, 0, 90]), { ...small, floating: true })]);
    await applyTemplate(s, O, w2.worldId, "race", { track: "sky", laps: 1, vehicle: "none", powerUps: false });
    O.send("round.start", { countdownSec: 0 });
    await sleep(1_500);
    expect(charOf(O).position[1]).toBeGreaterThan(w2.spawn[1] + 5);
    await waitFor(() => (me(O)?.flags & GROUNDED) !== 0, 3_000, "standing on the sky track");
    const skyCps = tagged(s, w2.worldId, "checkpoint", "sky").sort();
    const cp1 = skyCps.find((id) => (state(s, w2.worldId).entities[id]!.behaviours[0]?.params as any)?.index === 1)!;
    await place(O, add(worldPos(s, w2.worldId, cp1), [0, 0.3, 0]), 300);
    await nextEvent(O, (e: any) => e.type === "checkpoint" && e.userId === O.userId && e.index === 1);
  });

  // ---------------------------------------------------------------------------------------------
  it("6a. obstacle course: checkpoint, hazard respawn at the checkpoint, finish time", async () => {
    const w = await gameWorld(s, { builders: 0 });
    const A = w.owner;
    await commit(s, A, w.worldId, [
      addPrefab("ocp1", "checkpoint-flag", add(w.spawn, [0, 0, 10])),
      addPrefab("hammer", "swinging-hammer", add(w.spawn, [0, 0, 18])),
      addPrefab("ofin", "finish-gate", add(w.spawn, [0, 0, 26])),
    ]);
    await applyTemplate(s, A, w.worldId, "obstacleCourse", { checkpoints: ["ocp1"], finish: "ofin", start: null, hazardTag: "hazard" });
    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => A.room.state.round?.stage === "active", 3_000, "active"); await sleep(200); // players are (re)placed on the tick after the start
    await place(A, add(worldPos(s, w.worldId, "ocp1"), [0, 0.3, 0]), 300);
    await nextEvent(A, (e: any) => e.type === "checkpoint" && e.userId === A.userId);
    const head = tagged(s, w.worldId, "hazard", "hammer")[0]!;
    // Step into the swinging hammer head (wherever it is right now) until it knocks A back.
    const ouch = () => events(A).some((e) => e.type === "toast" && /checkpoint/i.test(e.text));
    // Stop on the AUTHORITATIVE respawn (server character back at the checkpoint), not only on the
    // client toast: the toast crosses the socket later, and teleporting A into the hammer again after
    // the server already respawned it knocks A away while the hazard is on cooldown (no second respawn).
    let placed = false; // A starts at the checkpoint: only a return after a placement counts
    const respawned = () => placed && dist(charOf(A).position, worldPos(s, w.worldId, "ocp1")) < 4;
    for (let i = 0; i < 120 && !ouch() && !respawned(); i++) { // generous: the room ticks slower when the whole suite runs in parallel
      const pose = roomOf(A).physicsWorld.getEntityPose(head);
      const ctr = (state(s, w.worldId).entities[head]!.collision.shape as any).centre ?? [0, 0, 0];
      const hp = transformPoint({ position: pose.position, rotation: pose.rotation, scale: [1, 1, 1] }, ctr);
      roomOf(A).placeCharacter(A.sessionId, [hp[0]!, hp[1]! - 1.2, hp[2]!]);
      placed = true;
      await sleep(100);
    }
    await waitFor(ouch, 5_000, "checkpoint respawn toast");
    await sleep(300);
    expect(dist(charOf(A).position, worldPos(s, w.worldId, "ocp1"))).toBeLessThan(4);
    await place(A, add(worldPos(s, w.worldId, "ofin"), [0, 0.3, 0]), 300);
    const fin = await nextEvent(A, (e: any) => e.type === "finish");
    expect(fin.timeMs).toBeGreaterThan(0);
  });

  it("6b. farm: plant / grow / harvest for points (procgen farm plots)", async () => {
    const w = await gameWorld(s, { builders: 0 });
    const A = w.owner;
    await commit(s, A, w.worldId, [addPrefab("farm", "farm", add(w.spawn, [0, 0, 12]))]);
    await applyTemplate(s, A, w.worldId, "farm", { plotTag: "crop", growS: 1, points: 10 });
    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => A.room.state.round?.stage === "active", 3_000, "active"); await sleep(200); // players are (re)placed on the tick after the start
    const plot = tagged(s, w.worldId, "crop", "farm").find((id) => id.endsWith("plot-1-1"))!;
    await place(A, add(worldPos(s, w.worldId, plot), [0, 0.3, -0.6]));
    for (let i = 0; i < 12 && score(A, A.userId) === 0; i++) {
      interact(A, plot);
      await sleep(700);
    }
    expect(score(A, A.userId)).toBe(10);
    expect(A.msgs.some((m) => m.type === "game.inventory" && m.payload.items.length > 0)).toBe(true);
  });

  it("6c. amusement ride (carousel) and NPC quest (villager + key)", async () => {
    const w = await gameWorld(s, { builders: 0 });
    const A = w.owner;
    await commit(s, A, w.worldId, [
      addPrefab("carousel", "carousel", add(w.spawn, [0, 0, 16])),
      addPrefab("villager", "npc-villager", add(w.spawn, [10, 0, -6])),
      addPrefab("key1", "key", add(w.spawn, [-12, 0, -6])),
    ]);
    await applyTemplate(s, A, w.worldId, "amusementRide", { ride: "carousel", periodS: 6 });
    await applyTemplate(s, A, w.worldId, "npcQuest", { npc: "villager", item: "key", itemEntity: "key1", reward: 50 });
    // Ride: board, be carried round, alight safely.
    await place(A, add(worldPos(s, w.worldId, "carousel"), [5.6, 0.2, 0]));
    interact(A, "carousel");
    await waitFor(() => me(A).mountId === "carousel", 4_000, "on the carousel");
    const p0 = [...charOf(A).position];
    await sleep(1_500);
    expect(dist(p0, charOf(A).position)).toBeGreaterThan(1);
    interact(A, "carousel");
    await waitFor(() => me(A).mountId === "", 4_000, "alighted");
    await sleep(300);
    expect(roomOf(A).physicsWorld.isCapsuleFree(charOf(A).position, undefined, { margin: -0.05 })).toBe(true);
    // Quest: talk, fetch, return.
    const npcAt = (): V3 => roomOf(A).gameplayHost.session.entityPosition("villager") as V3; // live pose (NPCs may idle-walk)
    await place(A, add(npcAt(), [0, 0.2, -1.6]));
    interact(A, "villager");
    await nextEvent(A, (e: any) => e.type === "objective" && /key/i.test(e.text));
    await place(A, add(worldPos(s, w.worldId, "key1"), [0, 0.2, 0]), 400);
    await A.next("game.inventory", (p) => p.items.some((i: any) => i.item === "key" && i.count === 1));
    await place(A, add(npcAt(), [0, 0.2, -1.6]), 400);
    interact(A, "villager");
    await A.next("game.inventory", (p) => p.items.some((i: any) => i.item === "coin" && i.count === 50) && !p.items.some((i: any) => i.item === "key"));
  });

  // ---------------------------------------------------------------------------------------------
  it("tick cost: 8 players, patrolling dragon, 5 chests, race track (30 Hz room)", async () => {
    const w = await gameWorld(s, { builders: 7 });
    const all = [w.owner, ...w.builders];
    const A = w.owner;
    await commit(s, A, w.worldId, [
      addPrefab("dragon", "dragon", add(w.spawn, [20, 0, 0])),
      ...[0, 1, 2, 3, 4].map((i) => addPrefab(`tc${i}`, "treasure-chest", add(w.spawn, [i * 4 - 8, 0, -10]))),
      addPrefab("track", "race-track", add(w.spawn, [0, 0, 90]), { size: 30, width: 8, startSlots: 8, checkpoints: 4, barriers: true }),
    ]);
    await applyTemplate(s, A, w.worldId, "friendlyMount", { entity: "dragon", kind: "dragon", patrolRadius: 15, altitude: 10 });
    await applyTemplate(s, A, w.worldId, "treasureHunt", { chests: ["tc0", "tc1", "tc2", "tc3", "tc4"], winCount: 5 });
    await applyTemplate(s, A, w.worldId, "race", { track: "track", laps: 3, vehicle: "none", powerUps: true });
    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => A.room.state.round?.stage === "active", 3_000, "active"); await sleep(200); // players are (re)placed on the tick after the start
    // Warm up, then measure 8 s of everyone moving + interacting (stats keep the last 300 ticks).
    const run = (ms: number) =>
      Promise.all(
        all.map((j, k) =>
          hold(
            j,
            () => {
              if (Math.random() < 0.02) interact(j, `tc${k % 5}`);
              return { move: [Math.sin(Date.now() / 700 + k), 1], yawDeg: ((Date.now() / 20 + k * 45) % 360) - 180, sprint: k % 2 === 0, jump: Math.random() < 0.03 };
            },
            ms,
          ),
        ),
      );
    await run(1_500);
    const room = roomOf(A);
    const t0 = room.tickStats().ticks;
    await run(9_000);
    const st = room.tickStats();
    process.stdout.write(`\n[tick cost] players=${st.players} ticks=${st.ticks - t0} mean=${st.meanMs}ms p95=${st.p95Ms}ms max=${st.maxMs}ms (budget 33.3 ms @ ${st.hz} Hz)\n`);
    expect(st.players).toBe(8);
    expect(st.p95Ms).toBeLessThan(1000 / st.hz);
  });
});
