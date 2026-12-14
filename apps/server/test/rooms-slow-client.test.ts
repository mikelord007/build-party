/**
 * Slow clients and mount replication through a real WorldRoom with real SDK clients:
 *  - a rider whose inputs arrive only every 300-400 ms (one input per frame, frame time clamped to
 *    the validator's max dt) still lands a flying dragon: the room holds the last input through the
 *    gap (flight controls are never synthesised / flipped) and never spends the budget a queued
 *    input is waiting for on gap steps;
 *  - mounts replicate pitch / roll / speed and the grounded / airborne flags; an idle riderless
 *    mount has a synced `dynamic` entry from the start.
 */
import { DYNAMIC_FLAGS } from "@buildparty/simulation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addPrefab, applyTemplate, commit, dyn, gameWorld, hold, interact, me, place, roomOf, sleep, state, type V3, waitFor, worldPos } from "./gameplay-helpers.js";
import { startWorldServer, type WorldTestServer } from "./world-helpers.js";

const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];

describe("rooms: slow clients keep control of their mount; mount state is replicated", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  it("a rider whose inputs arrive at 300-400 ms gaps lands a flying dragon; pitch / speed / grounded replicate", async () => {
    const w = await gameWorld(s, { builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    await commit(s, A, w.worldId, [addPrefab("dragon", "dragon", add(w.spawn, [8, 0, 8]))]);
    await applyTemplate(s, A, w.worldId, "friendlyMount", { entity: "dragon", kind: "dragon" });

    // Idle, riderless: replicated anyway, grounded, level, still.
    await waitFor(() => dyn(B, "dragon") !== undefined, 10_000, "idle riderless dragon replicated");
    const d0 = dyn(B, "dragon");
    expect(d0.kind).toBe("mount");
    expect(d0.flags & DYNAMIC_FLAGS.grounded).toBe(DYNAMIC_FLAGS.grounded);
    expect(d0.flags & DYNAMIC_FLAGS.airborne).toBe(0);
    expect(d0.riderUserId).toBe("");
    expect(Math.abs(d0.pitch)).toBeLessThan(1);
    expect(Math.abs(d0.speed)).toBeLessThan(0.5);

    // Mount, take off and climb at the normal input rate.
    const dp = worldPos(s, w.worldId, "dragon");
    await place(A, add(dp, [3.2, 0.2, 0]));
    interact(A, "dragon");
    await waitFor(() => me(A, B)?.mountId === "dragon", 10_000, "A riding (seen by B)");
    const phys = () => roomOf(A).physicsWorld;
    const dragonIds = Object.keys(state(s, w.worldId).entities).filter((id) => id === "dragon" || id.startsWith("dragon-"));
    const altitude = () => {
      const d = dyn(A, "dragon");
      const hit = phys().raycast([d.x, d.y + 0.5, d.z], [0, -1, 0], 400, { excludeIds: dragonIds });
      return hit ? d.y - hit.point[1] : d.y - w.spawn[1];
    };
    let climbing = { pitch: 0, speed: 0 };
    await hold(A, () => ({ flyUp: true, move: [0, 1], yawDeg: 0 }), 2_500, () => {
      const d = dyn(B, "dragon");
      if (d && (d.flags & DYNAMIC_FLAGS.airborne) !== 0 && d.pitch > climbing.pitch) climbing = { pitch: d.pitch, speed: d.speed };
      return altitude() > 7;
    });
    await waitFor(() => altitude() > 5, 10_000, "dragon airborne");
    const air = dyn(B, "dragon");
    expect(air.flags & DYNAMIC_FLAGS.airborne).toBe(DYNAMIC_FLAGS.airborne);
    expect(air.flags & DYNAMIC_FLAGS.grounded).toBe(0);
    expect(air.flags & DYNAMIC_FLAGS.ridden).toBe(DYNAMIC_FLAGS.ridden);
    // Climbing replicated: nose up, flying forward.
    expect(climbing.pitch).toBeGreaterThan(5);
    expect(climbing.speed).toBeGreaterThan(3);

    // Slow client: one input per 300-400 ms (frame time clamped to the validator's max dt), the
    // analog descend axis held at -1, no throttle. Before the fix the gap steps levelled the dragon
    // off (neutral input) and starved the queued input of budget, so it could never land.
    let seq = 100_000;
    const gaps = [300, 380, 340, 400, 320, 360];
    const landed = () => {
      const d = dyn(B, "dragon");
      return d !== undefined && (d.flags & DYNAMIC_FLAGS.grounded) !== 0 && (d.flags & DYNAMIC_FLAGS.airborne) === 0;
    };
    const t0 = Date.now();
    for (let i = 0; !landed() && Date.now() - t0 < 25_000; i++) {
      A.send("player.input", { seq: seq++, dt: 0.06, move: [0, 0], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false, interact: false, flyVertical: -1 });
      await sleep(gaps[i % gaps.length]!);
    }
    expect(landed()).toBe(true);
    // The slow client's own inputs were simulated (not starved by gap steps).
    expect(Number(me(A, A).lastSeq)).toBeGreaterThanOrEqual(100_000);
    const down = dyn(B, "dragon");
    expect(down.riderUserId).toBe(A.userId);
    expect(altitude()).toBeLessThan(2);
    await waitFor(() => Math.abs(dyn(B, "dragon").speed) < 0.5 && Math.abs(dyn(B, "dragon").pitch) < 2, 5_000, "landed dragon at rest, level");
    // Still on the ground a while later (held inputs never re-launch it).
    await sleep(800);
    expect(landed()).toBe(true);
  }, 120_000);
});
