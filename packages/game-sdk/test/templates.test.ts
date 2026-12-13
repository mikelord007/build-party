import { describe, expect, it } from "vitest";
import { createWorldState, DEFAULT_ENVIRONMENT, DEFAULT_TERRAIN, type WorldState } from "@buildparty/protocol";
import { applyExpansion, expandTemplate, expansionAssets, type HeadlessGame, type TemplateId } from "../src/index.js";
import { dist, ent, game, inst, world } from "./helpers.js";

function expand(id: TemplateId, params: Record<string, unknown>, st: WorldState) {
  const r = expandTemplate(id, params, st);
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
  return { state: applyExpansion(st, r.expansion), docs: expansionAssets(r.expansion).map((a) => a.doc), x: r.expansion };
}

async function templated(id: TemplateId, params: Record<string, unknown>, st: WorldState, o: { seed?: number; flat?: boolean } = {}) {
  const e = expand(id, params, st);
  const g = await game(e.state, e.docs, o);
  return { g, ...e };
}

function start(g: HeadlessGame) {
  const r = g.session.startRound(null, { countdownSec: 0 });
  expect(r.ok).toBe(true);
  g.run(1);
}

const score = (g: HeadlessGame, id: string) => g.session.round.scoreOf(id);

describe("templates (headless)", () => {
  it("rejects unknown entities with typed diagnostics", () => {
    const r = expandTemplate("drawbridge", { bridge: "nope" }, world([]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.diagnostics[0]?.code).toBe("unknownEntity");
  });

  it("drawbridge: interaction toggles, collision follows the deck; proximity raise for a tagged creature", async () => {
    const castle = ent("castle", { collision: "none" });
    const deck = ent("castle-drawbridge", { parent: "castle", position: [0, 2, 0], half: [1.5, 0.15, 3], centre: [0, -0.15, 3], tags: ["drawbridge", "kinematic"], kinematic: true, anchors: { hinge: { position: [0, 0, 0] }, outerEnd: { position: [0, 0, 6] } } as never });
    const dragon = ent("dragon", { position: [0, 0, 120], tags: ["dragon"] });
    const st = world([castle, deck, dragon]);
    const { g, state } = await templated("drawbridge", { bridge: "castle", raiseTag: "dragon", raiseRadius: 20 }, st);
    g.addPlayer("u1", { position: [0, 2.05, 2] });
    g.run(10);
    const down = () => g.physics.raycast([0, 10, 5], [0, -1, 0], 20);
    expect(down()?.id).toBe("castle-drawbridge");
    expect(g.char("u1").position[1]).toBeGreaterThan(1.8);
    expect(g.interact("u1", "castle-drawbridge").ok).toBe(true);
    g.run(100);
    // Raised: the deck no longer spans the moat line at z = 5; the outer end is high up.
    expect(down()?.id).not.toBe("castle-drawbridge");
    const pose = g.physics.getEntityPose("castle-drawbridge");
    expect(Math.abs(pose?.rotation[0] ?? 0)).toBeGreaterThan(0.5);
    // The player was carried / pushed, never embedded in the deck, never under the ground.
    const c = g.char("u1");
    expect(g.physics.isCapsuleFree(c.position, undefined, { margin: -0.02 })).toBe(true);
    expect(c.position[1]).toBeGreaterThan(-0.1);
    // Lower again.
    g.run(20);
    g.session.interact("u1", "castle-drawbridge");
    g.run(100);
    expect(down()?.id).toBe("castle-drawbridge");
    // Dragon approaches -> raises; flies away -> lowers.
    const near = { ...state, entities: { ...state.entities, dragon: { ...state.entities["dragon"]!, transform: { ...state.entities["dragon"]!.transform, position: [0, 6, 12] as [number, number, number] } } } };
    g.setState(near);
    g.run(100);
    expect(down()?.id).not.toBe("castle-drawbridge");
    g.setState(state);
    g.run(100);
    expect(down()?.id).toBe("castle-drawbridge");
  });

  it("patrolCircle + friendlyMount (dragon): orbit, exclusive rider, steer + altitude, safe dismount, disconnect release", async () => {
    const st = world([ent("dragon", { position: [0, 0, 0], half: [1, 1, 2], tags: ["dragon"], anchors: { saddle: { position: [0, 2.2, 0] } } as never })]);
    const e1 = expand("friendlyMount", { entity: "dragon", kind: "dragon", patrolRadius: 15, altitude: 10 }, st);
    const g = await game(e1.state, e1.docs);
    g.run(90);
    const a0 = g.session.actorState("dragon");
    expect(a0?.mode.kind).toBe("orbit");
    const p0 = g.session.entityPosition("dragon") as number[];
    expect(p0[1]).toBeGreaterThan(3);
    // Players near its current position; mount via interaction (server-side seat exclusivity).
    g.addPlayer("u1", { position: [p0[0] as number, 0, (p0[2] as number) + 2] });
    g.addPlayer("u2", { position: [(p0[0] as number) + 2, 0, p0[2] as number] });
    g.run(2);
    expect(g.session.interact("u1", "dragon").ok).toBe(true);
    g.run(2);
    expect(g.session.player("u1")?.mountedOn).toBe("dragon");
    g.session.interact("u2", "dragon");
    g.run(2);
    expect(g.session.player("u2")?.mountedOn ?? null).toBeNull();
    expect(g.events.some((ev) => ev.type === "refused" && ev.userId === "u2" && ev.reason === "occupied")).toBe(true);
    // Steer: climb and fly forward.
    const y0 = g.char("u1").position[1];
    g.run(60, () => g.setInput("u1", { move: [0, 1], flyUp: true, yawDeg: 0 }));
    const y1 = g.char("u1").position[1];
    expect(y1).toBeGreaterThan(y0 + 1);
    const s0 = [...g.char("u1").position];
    g.run(30, () => g.setInput("u1", { move: [0.5, 1], yawDeg: 0 }));
    expect(dist(s0, g.char("u1").position)).toBeGreaterThan(3);
    // Dismount mid-air: placed safely (never stranded inside geometry), falls to ground and lands.
    g.setInput("u1", {});
    g.session.interact("u1", "dragon");
    g.run(2);
    expect(g.session.player("u1")?.mountedOn ?? null).toBeNull();
    expect(g.until(() => g.char("u1").grounded, 400)).toBe(true);
    expect(g.char("u1").position[1]).toBeGreaterThan(-0.1);
    // u2 mounts, then disconnects -> released.
    const dp = g.session.entityPosition("dragon") as number[];
    g.chars.set("u2", { ...g.char("u2"), position: [dp[0] as number, Math.max(0, (dp[1] as number) - 1), (dp[2] as number) + 1] });
    expect(g.session.interact("u2", "dragon").ok).toBe(true);
    g.run(2);
    expect(g.session.player("u2")?.mountedOn).toBe("dragon");
    g.disconnect("u2");
    g.run(2);
    expect(g.session.actorState("dragon")?.riders.every((r) => r === null)).toBe(true);
    expect(g.events.some((ev) => ev.type === "dismount" && ev.userId === "u2" && ev.reason === "disconnect")).toBe(true);
    // The dragon resumes its patrol.
    g.run(30);
    expect(g.session.actorState("dragon")?.mode.kind).toBe("orbit");
  });

  it("friendlyMount (horse): ride along the ground and get off", async () => {
    const st = world([ent("horse", { position: [0, 0, 3], half: [0.5, 0.8, 1.2], anchors: { saddle: { position: [0, 1.4, 0] } } as never })]);
    const { g } = await templated("friendlyMount", { entity: "horse", kind: "horse" }, st);
    g.addPlayer("u1", { position: [0, 0, 0] });
    g.run(5);
    expect(g.interact("u1", "horse").ok).toBe(true);
    g.run(2);
    expect(g.session.player("u1")?.mountedOn).toBe("horse");
    g.run(60, () => g.setInput("u1", { move: [0, 1], sprint: true }));
    const hp = g.session.entityPosition("horse") as number[];
    expect(dist(hp, [0, 0, 3])).toBeGreaterThan(5);
    expect(hp[1]).toBeLessThan(1);
    g.setInput("u1", {});
    g.run(10);
    g.interact("u1", "horse");
    g.run(30);
    expect(g.session.player("u1")?.mountedOn ?? null).toBeNull();
    expect(g.char("u1").grounded).toBe(true);
  });

  it("grantFlight: everyone can fly, late joiners too, and revocation is clean", async () => {
    const st = world([ent("shrine", { position: [0, 0, 2] })], { flightAllowed: false });
    const { g } = await templated("grantFlight", { entity: "shrine" }, st);
    g.addPlayer("u1", { position: [0, 0, 0] });
    g.run(2);
    expect(g.session.canFly("u1", false)).toBe(false);
    g.session.interact("u1", "shrine");
    g.run(2);
    expect(g.session.canFly("u1", false)).toBe(true);
    g.addPlayer("u2", { position: [3, 0, 0] });
    g.run(2);
    expect(g.session.canFly("u2", false)).toBe(true);
    g.run(30, () => g.setInput("u1", { flyUp: true }));
    expect(g.char("u1").position[1]).toBeGreaterThan(1);
    g.session.interact("u2", "shrine");
    g.run(2);
    expect(g.session.canFly("u1", false)).toBe(false);
    expect(g.session.canFly("u2", false)).toBe(false);
    g.setInput("u1", {});
    expect(g.until(() => g.char("u1").grounded, 300)).toBe(true);
    expect(g.session.overlayIsClean()).toBe(true);
  });

  const chestWorld = (n = 5) =>
    world(
      Array.from({ length: n }, (_, i) => [
        ent(`chest${i}`, { position: [i * 4, 0, 6], half: [0.5, 0.4, 0.4], tags: ["treasure-chest"], prefab: "treasure-chest" }),
        ent(`chest${i}-lid`, { parent: `chest${i}`, position: [0, 0.8, 0], half: [0.5, 0.1, 0.4], tags: ["lid", "hinged"], collision: "none" }),
      ]).flat(),
    );

  it("treasureHunt (personal): +coins once per player per chest per round, first to K wins, rematch resets, authored chests kept", async () => {
    const st = chestWorld();
    const { g, state } = await templated("treasureHunt", { coins: 100, winCount: 5 }, st);
    expect(state.rules.winCondition).toEqual({ kind: "firstToScore", score: 500 });
    g.addPlayer("u1", { position: [0, 0, 3] });
    g.addPlayer("u2", { position: [2, 0, 3] });
    g.run(2);
    const hash0 = g.session.overlayHash();
    start(g);
    g.session.interact("u1", "chest0");
    g.run(2);
    expect(score(g, "u1")).toBe(100);
    expect(g.session.inventoryFor("u1").items).toEqual([{ item: "coin", count: 100 }]);
    expect(g.session.visibilityFor("u1").hidden).toContain("chest0");
    expect(g.session.visibilityFor("u2").hidden).not.toContain("chest0");
    // Same chest again: no effect (forged / repeated claim).
    g.run(10);
    g.session.interact("u1", "chest0");
    g.run(2);
    expect(score(g, "u1")).toBe(100);
    // Personal: u2 may still open chest0.
    g.session.interact("u2", "chest0");
    g.run(2);
    expect(score(g, "u2")).toBe(100);
    for (let i = 1; i < 5; i++) {
      g.session.interact("u1", `chest${i}`);
      g.run(10);
    }
    expect(score(g, "u1")).toBe(500);
    expect(g.session.round.phase).toBe("results");
    expect(g.session.round.winner).toBe("u1");
    // Authored chests still exist in the world state; only the overlay hid them.
    for (let i = 0; i < 5; i++) expect(g.state.entities[`chest${i}`]).toBeTruthy();
    // Rematch resets.
    start(g);
    expect(score(g, "u1")).toBe(0);
    expect(g.session.visibilityFor("u1").hidden).toEqual([]);
    g.session.interact("u1", "chest0");
    g.run(2);
    expect(score(g, "u1")).toBe(100);
    // Return to build restores the authored overlay exactly.
    g.session.returnToBuild(null);
    g.run(2);
    expect(g.session.overlayIsClean()).toBe(true);
    expect(g.session.overlayHash()).toBe(hash0);
  });

  it("treasureHunt (contested + replacements): first claimer takes it, a replacement spawns", async () => {
    const { g } = await templated("treasureHunt", { policy: "contested", replace: true, winCount: 3 }, chestWorld(3));
    g.addPlayer("u1", { position: [0, 0, 3] });
    g.addPlayer("u2", { position: [2, 0, 3] });
    start(g);
    g.session.interact("u1", "chest0");
    g.run(2);
    // Taken (removed for everyone this round): a forged / late interact has no effect.
    expect(g.session.interact("u2", "chest0").ok).toBe(false);
    g.run(2);
    expect(score(g, "u1")).toBe(100);
    expect(score(g, "u2")).toBe(0);
    expect(g.session.visibilityFor("u2").hidden).toContain("chest0");
    const spawned = g.session.tagged("treasure-chest").filter((id) => id.startsWith("rt-"));
    expect(spawned.length).toBe(1);
    g.session.interact("u2", spawned[0] as string);
    g.run(2);
    expect(score(g, "u2")).toBe(100);
  });

  it("treasureHunt: deterministic tie-break when time runs out (earliest score tick, then join order)", async () => {
    const { g } = await templated("treasureHunt", { winCount: 5, durationSec: 2 }, chestWorld());
    g.addPlayer("u2", { position: [0, 0, 3] });
    g.addPlayer("u1", { position: [2, 0, 3] });
    start(g);
    g.session.interact("u1", "chest0");
    g.session.interact("u2", "chest1");
    g.run(2);
    g.run(80);
    expect(g.session.round.phase).toBe("results");
    // Same score, same tick -> stable join order (u2 joined first).
    expect(g.session.round.winner).toBe("u2");
    const ranking = g.session.roundSummary().scores.filter((s) => s.kind === "user").map((s) => s.id);
    expect(ranking).toEqual(["u2", "u1"]);
  });

  it("treasureHunt (proximity): walking up opens the chest during a round", async () => {
    const { g } = await templated("treasureHunt", { proximity: true, radius: 2.5, winCount: 2 }, chestWorld(2));
    g.addPlayer("u1", { position: [0, 0, 0] });
    start(g);
    expect(g.until(() => score(g, "u1") === 100, 200, () => g.steerTowards("u1", [0, 0, 6]))).toBe(true);
  });

  it("frozenLake: snow + ice, slides further than grass, thaw relocates safely, reversible", async () => {
    const st = createWorldState({ worldId: "wld_lake", terrain: DEFAULT_TERRAIN, environment: DEFAULT_ENVIRONMENT, entities: [ent("lakeMarker", { position: [0, -20, 0], collision: "none" })] });
    const { g } = await templated("frozenLake", { entity: "lakeMarker", snow: 0.8 }, st, { flat: false });
    g.run(3);
    expect(g.physics.isFrozen).toBe(true);
    expect(g.physics.effectiveEnvironment.weather.kind).toBe("snow");
    const lake = g.physics.lakeBody as NonNullable<typeof g.physics.lakeBody>;
    const slide = (at: [number, number, number]) => {
      g.addPlayer("s", { position: at });
      g.run(20);
      g.run(90, () => g.setInput("s", { move: [0, 1], yawDeg: 90 }));
      const p0 = [...g.char("s").position];
      g.setInput("s", {});
      g.run(45);
      const d = Math.hypot(g.char("s").position[0] - (p0[0] as number), g.char("s").position[2] - (p0[2] as number));
      g.session.removePlayer("s");
      g.chars.delete("s");
      return d;
    };
    const iceSlide = slide([lake.centre[0] - lake.radius * 0.4, lake.level + 0.3, lake.centre[1]]);
    const sp = g.physics.safeSpawn();
    const grassSlide = slide([sp[0], sp[1] + 0.2, sp[2]]);
    expect(iceSlide).toBeGreaterThan(grassSlide + 0.5);
    // A player standing on the ice when it thaws is relocated to safe ground.
    g.addPlayer("u1", { position: [lake.centre[0], lake.level + 0.3, lake.centre[1]] });
    g.run(20);
    expect(g.char("u1").surface).toBe("ice");
    g.session.interact("u1", "lakeMarker");
    g.run(3);
    expect(g.physics.isFrozen).toBe(false);
    const c = g.char("u1");
    expect(g.physics.isUnsafe(c.position)).toBe(false);
    expect(g.physics.isCapsuleFree(c.position)).toBe(true);
    // Reversible.
    g.run(40);
    g.session.interact("u1", "lakeMarker");
    g.run(3);
    expect(g.physics.isFrozen).toBe(true);
  });

  const raceTrack = () =>
    world([
      ent("trk", { collision: "none", tags: ["race-track"] }),
      ent("trk-grid", { parent: "trk", position: [0, 0, -6], collision: "none", tags: ["start", "grid", "spawn"], anchors: { start1: { position: [-2, 0, 0] }, start2: { position: [2, 0, 0] }, start3: { position: [-2, 0, -3] }, start4: { position: [2, 0, -3] } } as never }),
      ent("trk-cp0", { parent: "trk", position: [0, 0, 0], half: [6, 2, 0.5], mode: "trigger", tags: ["checkpoint", "finish"], behaviours: [inst("checkpoint", "checkpoint", { index: 0, total: 3, lap: true })] }),
      ent("trk-cp1", { parent: "trk", position: [0, 0, 30], half: [6, 2, 0.5], mode: "trigger", tags: ["checkpoint"], behaviours: [inst("checkpoint", "checkpoint", { index: 1, total: 3 })] }),
      ent("trk-cp2", { parent: "trk", position: [30, 0, 15], yaw: 90, half: [6, 2, 0.5], mode: "trigger", tags: ["checkpoint"], behaviours: [inst("checkpoint", "checkpoint", { index: 2, total: 3 })] }),
    ]);

  function driveLoop(g: HeadlessGame, id: string, path: [number, number, number][], maxTicks = 2400): boolean {
    let k = 0;
    return g.until(
      () => k >= path.length,
      maxTicks,
      () => {
        const t = path[k] as [number, number, number];
        if (Math.hypot(g.char(id).position[0] - t[0], g.char(id).position[2] - t[2]) < 2) k++;
        g.steerTowards(id, path[Math.min(k, path.length - 1)] as number[], true);
      },
    );
  }

  it("race (walking): countdown, ordered checkpoints (skips rejected), laps, finish order, results", async () => {
    const { g, state } = await templated("race", { track: "trk", laps: 2, vehicle: "none", powerUps: false }, raceTrack());
    expect(state.rules.laps).toBe(2);
    g.addPlayer("u1", { position: [0, 0, -8] });
    g.addPlayer("u2", { position: [3, 0, -8] });
    g.run(2);
    expect(g.session.startRound(null, { countdownSec: 1 }).ok).toBe(true);
    g.run(5, () => g.setInput("u1", { move: [0, 1], sprint: true }));
    expect(g.session.round.phase).toBe("countdown");
    // Frozen during the countdown.
    const frozenAt = [...g.char("u1").position];
    g.run(5, () => g.setInput("u1", { move: [0, 1], sprint: true }));
    expect(dist(frozenAt, g.char("u1").position)).toBeLessThan(0.05);
    g.until(() => g.session.round.phase === "active", 60);
    // u2 skips checkpoint 1: goes straight to checkpoint 2 -> rejected (wrong order).
    expect(driveLoop(g, "u2", [[0, 0, 2], [20, 0, 2], [30, 0, 15]])).toBe(true);
    g.run(3);
    expect(g.events.some((e) => e.type === "refused" && e.userId === "u2" && e.reason === "wrongOrder")).toBe(true);
    const loop: [number, number, number][] = [[0, 0, 3], [0, 0, 31], [15, 0, 28], [31, 0, 15], [15, 0, 2], [0, 0, -1]];
    expect(driveLoop(g, "u1", [...loop, [0, 0, 3], ...loop.slice(1)])).toBe(true);
    g.run(5);
    const fin = g.events.filter((e) => e.type === "finish");
    expect(fin.map((e) => (e as { userId: string }).userId)).toEqual(["u1"]);
    const cps = g.events.filter((e) => e.type === "checkpoint" && e.userId === "u1").map((e) => (e as { index: number; lap: number }).index);
    expect(cps.slice(0, 3)).toEqual([1, 2, 0]);
    // firstToFinish: the round ends when everyone finished (or time runs out); u1 leads the ranking.
    expect(g.session.round.phase).toBe("active");
    expect(g.session.roundSummary().scores[0]?.id).toBe("u1");
    expect(g.session.endRound(null).ok).toBe(true);
    expect(g.session.round.phase).toBe("results");
    expect(g.session.round.winner).toBe("u1");
  });

  it("race (karts + power-ups): players start in karts on the grid and power-ups apply effects", async () => {
    const { g } = await templated("race", { track: "trk", laps: 1, vehicle: "kart", powerUps: true }, raceTrack());
    g.addPlayer("u1", { position: [0, 0, -10] });
    g.addPlayer("u2", { position: [3, 0, -10] });
    g.run(2);
    start(g);
    const k1 = g.session.player("u1")?.mountedOn;
    expect(k1).toBeTruthy();
    expect(g.session.player("u2")?.mountedOn).toBeTruthy();
    expect(k1).not.toBe(g.session.player("u2")?.mountedOn);
    // Drive the kart forward through the start line and checkpoint 1 (steer with move[0]).
    const ok = g.until(
      () => g.events.some((e) => e.type === "checkpoint" && e.userId === "u1" && e.index === 1),
      900,
      () => {
        const c = g.char("u1");
        const target = c.position[2] < 25 ? [0, 0, 32] : [0, 0, 32];
        const want = (Math.atan2((target[0] as number) - c.position[0], (target[2] as number) - c.position[2]) * 180) / Math.PI;
        const yaw = g.session.actorState(k1 as string)?.mount?.yaw ?? 0;
        let err = want - yaw;
        while (err > 180) err -= 360;
        while (err < -180) err += 360;
        // move[0] = steer right (yaw decreases: protocol yaw 0 = +Z, 90 = +X).
        g.setInput("u1", { move: [Math.max(-1, Math.min(1, -err / 30)), 1] });
      },
    );
    expect(ok).toBe(true);
    expect(g.events.some((e) => e.type === "effect" && e.userId === "u1")).toBe(true);
    // Return to build removes the round's karts.
    g.session.returnToBuild(null);
    g.run(2);
    expect(g.session.player("u1")?.mountedOn ?? null).toBeNull();
    expect(g.session.overlayIsClean()).toBe(true);
  });

  it("race: power-ups find gates nested under the track surface; a round started right after an edit uses the new grid", async () => {
    const nested = world([
      ent("trk", { collision: "none", tags: ["race-track"] }),
      ent("trk-surface", { parent: "trk", collision: "none", tags: ["track"] }),
      ent("trk-grid", { parent: "trk", position: [0, 0, -6], collision: "none", tags: ["start", "grid"], anchors: { start1: { position: [-2, 0, 0] }, start2: { position: [2, 0, 0] } } as never }),
      ent("trk-cp0", { parent: "trk-surface", position: [0, 0, 0], half: [6, 2, 0.5], mode: "trigger", tags: ["checkpoint", "finish"], behaviours: [inst("checkpoint", "checkpoint", { index: 0, total: 2, lap: true })] }),
      ent("trk-cp1", { parent: "trk-surface", position: [0, 0, 30], half: [6, 2, 0.5], mode: "trigger", tags: ["checkpoint"], behaviours: [inst("checkpoint", "checkpoint", { index: 1, total: 2 })] }),
    ]);
    const walk = expand("race", { track: "trk", laps: 1, vehicle: "none", powerUps: false }, nested);
    const karts = expand("race", { track: "trk", laps: 1, vehicle: "kart", powerUps: true }, nested);
    expect(karts.x.behaviours.filter((b) => b.key === "powerUp").map((b) => b.entityId)).toEqual(["trk-cp0", "trk-cp1"]);
    const g = await game(walk.state, [...walk.docs, ...karts.docs]);
    g.addPlayer("u1", { position: [0, 0, -10] });
    g.run(2);
    // Edit (grid now spawns karts) and start in the same tick: placement waits for the re-started grid.
    g.setState(karts.state);
    expect(g.session.startRound(null, { countdownSec: 0 }).ok).toBe(true);
    g.run(2);
    expect(g.session.player("u1")?.mountedOn).toMatch(/^rt-/);
  });

  it("obstacleCourse: checkpoints, hazard + fall respawn at the last checkpoint, finish time", async () => {
    const st = world([
      ent("start", { position: [0, 0, 0], collision: "none" }),
      ent("cp1", { position: [0, 0, 10], half: [4, 2, 0.5], mode: "trigger" }),
      ent("spikes", { position: [0, 0, 15], half: [4, 0.3, 1], tags: ["hazard"] }),
      ent("fin", { position: [0, 0, 25], half: [4, 2, 0.5], mode: "trigger" }),
    ]);
    const { g } = await templated("obstacleCourse", { checkpoints: ["cp1"], finish: "fin", start: "start" }, st);
    g.addPlayer("u1", { position: [0, 0, -2] });
    start(g);
    expect(g.until(() => g.events.some((e) => e.type === "checkpoint" && e.userId === "u1"), 200, () => g.steerTowards("u1", [0, 0, 12]))).toBe(true);
    // Run into the spikes -> back to cp1.
    let respawned = false;
    g.until(
      () => respawned,
      200,
      () => {
        g.steerTowards("u1", [0, 0, 15]);
        if (g.char("u1").teleports > 0 && g.char("u1").position[2] < 12) respawned = true;
      },
    );
    expect(respawned).toBe(true);
    expect(Math.abs(g.char("u1").position[2] - 10)).toBeLessThan(2.5);
    // Fall below the kill plane -> respawn at cp1 as well.
    const before = g.char("u1").teleports;
    // Off the edge of the (400 m) test ground, below the kill plane.
    g.chars.set("u1", { ...g.char("u1"), position: [260, g.physics.killPlaneY + 0.5, 10] });
    expect(g.until(() => g.char("u1").teleports > before, 120)).toBe(true);
    expect(g.char("u1").position[1]).toBeGreaterThan(-1);
    expect(Math.abs(g.char("u1").position[2] - 10)).toBeLessThan(2.5);
    // Jump over the spikes and finish.
    const done = g.until(
      () => g.events.some((e) => e.type === "finish"),
      400,
      () => {
        const z = g.char("u1").position[2];
        g.chars.set("u1", z > 12 && z < 18 ? { ...g.char("u1"), position: [3.6 + 1, g.char("u1").position[1], z] } : g.char("u1"));
        g.steerTowards("u1", [z > 12 && z < 18 ? 5 : 0, 0, 27]);
      },
    );
    expect(done).toBe(true);
    const f = g.events.find((e) => e.type === "finish") as { timeMs: number };
    expect(f.timeMs).toBeGreaterThan(0);
  });

  it("farm: plant, timed growth, harvest for points", async () => {
    const st = world([ent("plot1", { position: [0, 0, 2], half: [1, 0.1, 1], tags: ["crop"] })]);
    const { g } = await templated("farm", { growS: 1 }, st);
    g.addPlayer("u1", { position: [0, 0, 0] });
    start(g);
    const stage = () => g.session.runtime.readVar("entity", "plot1", "stage");
    g.session.interact("u1", "plot1");
    g.run(2);
    expect(stage()).toBe(1);
    g.run(15);
    g.session.interact("u1", "plot1"); // still growing
    g.run(2);
    expect(score(g, "u1")).toBe(0);
    g.run(100);
    expect(stage()).toBe(3);
    g.session.interact("u1", "plot1");
    g.run(2);
    expect(score(g, "u1")).toBe(10);
    expect(g.session.inventoryFor("u1").items).toEqual([{ item: "carrot", count: 1 }]);
    expect(stage()).toBe(0);
  });

  it("amusementRide: board a seat, be carried by the spinning platform, alight safely", async () => {
    const st = world([
      ent("carousel", { position: [0, 0, 0], collision: "none", anchors: { seat1: { position: [3, 1, 0] }, seat2: { position: [-3, 1, 0] } } as never }),
      ent("carousel-platform", { parent: "carousel", position: [0, 0, 0], half: [4, 0.2, 4], tags: ["platform", "kinematic", "spinning"], kinematic: true, anchors: { seat1: { position: [3, 1, 0] }, seat2: { position: [-3, 1, 0] } } as never }),
    ]);
    const { g } = await templated("amusementRide", { ride: "carousel", periodS: 4 }, st);
    g.addPlayer("u1", { position: [5, 0, 0] });
    g.run(2);
    expect(g.session.interact("u1", "carousel").ok).toBe(true);
    g.run(2);
    expect(g.session.player("u1")?.mountedOn).toBe("carousel");
    const p0 = [...g.char("u1").position];
    g.run(30); // quarter turn
    const p1 = g.char("u1").position;
    expect(dist(p0, p1)).toBeGreaterThan(2);
    expect(Math.hypot(p1[0], p1[2])).toBeGreaterThan(2);
    g.session.interact("u1", "carousel");
    g.run(30);
    expect(g.session.player("u1")?.mountedOn ?? null).toBeNull();
    expect(g.physics.isCapsuleFree(g.char("u1").position, undefined, { margin: -0.02 })).toBe(true);
  });

  it("npcQuest: ask, fetch the item, reward", async () => {
    const st = world([ent("npc", { position: [0, 0, 3], type: "character" }), ent("key1", { position: [10, 0, 0], half: [0.5, 0.5, 0.5], mode: "trigger" })]);
    const { g } = await templated("npcQuest", { npc: "npc", item: "key", itemEntity: "key1", reward: 50 }, st);
    g.addPlayer("u1", { position: [0, 0, 0] });
    g.run(2);
    g.session.interact("u1", "npc");
    g.run(2);
    expect(g.events.some((e) => e.type === "objective" && e.text.includes("key"))).toBe(true);
    expect(g.until(() => g.session.itemCount("u1", "key") === 1, 300, () => g.steerTowards("u1", [10, 0, 0]))).toBe(true);
    g.chars.set("u1", { ...g.char("u1"), position: [0, 0, 1] });
    g.run(30);
    g.session.interact("u1", "npc");
    g.run(2);
    expect(g.session.itemCount("u1", "key")).toBe(0);
    expect(g.session.itemCount("u1", "coin")).toBe(50);
    expect(g.session.runtime.readVar("player", "u1", "questDone")).toBe(true);
  });

  it("teamCapture: teams assigned, standing in the zone scores for the team", async () => {
    const { g } = await templated("teamCapture", { zone: "zone", radius: 6, target: 5 }, world([ent("zone", { position: [0, 0, 0], collision: "none" })]));
    g.addPlayer("u1", { position: [0, 0, 0] });
    g.addPlayer("u2", { position: [30, 0, 0] });
    g.run(3);
    const t1 = g.session.round.teamOf("u1");
    const t2 = g.session.round.teamOf("u2");
    expect(t1).toBeTruthy();
    expect(t1).not.toBe(t2);
    start(g);
    g.run(200);
    expect(g.session.round.phase).toBe("results");
    expect(g.session.round.winner).toBe(t1);
  });
});
