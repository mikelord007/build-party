import { beforeAll, describe, expect, it } from "vitest";
import {
  type NpcState,
  TriggerTracker,
  avoidObstacles,
  createCharacterState,
  createNpcState,
  distance3,
  followEntity,
  followPath,
  initPhysics,
  orbit,
  seek,
  stepCharacter,
  stepNpc,
} from "../src/index.js";
import { DT, addBox, flatWorld, input, settle } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

const SIZE = { radius: 0.35, halfHeight: 0.55 };

describe("NPC movement primitives", () => {
  it("seek arrives and stops inside the arrive radius", async () => {
    const w = await flatWorld();
    let n = createNpcState([0, 0.02, 0]);
    for (let i = 0; i < 300; i++) {
      w.step();
      n = stepNpc(w, n, seek(n.position, [10, 0, 5], { maxSpeed: 4, arriveRadius: 0.4, slowRadius: 2 }).velocity, DT, { size: SIZE });
    }
    expect(Math.hypot(n.position[0] - 10, n.position[2] - 5)).toBeLessThan(0.45);
    expect(Math.hypot(n.velocity[0], n.velocity[2])).toBeLessThan(0.05);
  });

  it("patrols a looping ground path for several laps (bounded per call)", async () => {
    const w = await flatWorld();
    const path = { points: [[10, 0, 0], [10, 0, 10], [0, 0, 10], [0, 0, 0]] as [number, number, number][], loop: true };
    let n = createNpcState([0, 0.02, 0]);
    for (let i = 0; i < 30 * 40 && n.laps < 3; i++) {
      const f = followPath(n, path, { maxSpeed: 4, reachRadius: 1 });
      n = { ...n, waypoint: f.waypoint, laps: f.laps };
      w.step();
      n = stepNpc(w, n, f.velocity, DT, { size: SIZE });
    }
    expect(n.laps).toBe(3);
    // One-shot path finishes at the last point.
    const once = { points: [[3, 0, 0], [3, 0, 3]] as [number, number, number][], loop: false };
    let m: NpcState = createNpcState([0, 0.02, 0]);
    let done = false;
    for (let i = 0; i < 300 && !done; i++) {
      const f = followPath(m, once, { maxSpeed: 3 });
      m = { ...m, waypoint: f.waypoint };
      done = f.done;
      w.step();
      m = stepNpc(w, m, f.velocity, DT, { size: SIZE });
    }
    expect(done).toBe(true);
    expect(Math.hypot(m.position[0] - 3, m.position[2] - 3)).toBeLessThan(0.6);
  });

  it("flying NPC circles a centre at radius and altitude", async () => {
    const w = await flatWorld();
    const centre: [number, number, number] = [0, 0, 0];
    let n = createNpcState([25, 5, 0]);
    const opts = { size: { radius: 1, halfHeight: 0 }, flying: true, accel: 15 };
    for (let i = 0; i < 30 * 20; i++) {
      w.step();
      n = stepNpc(w, n, orbit(n.position, { centre, radius: 12, altitude: 15, speed: 6 }), DT, opts);
    }
    let maxErr = 0;
    let angle = 0;
    let prev = Math.atan2(n.position[0], n.position[2]);
    for (let i = 0; i < 30 * 15; i++) {
      w.step();
      n = stepNpc(w, n, orbit(n.position, { centre, radius: 12, altitude: 15, speed: 6 }), DT, opts);
      maxErr = Math.max(maxErr, Math.abs(Math.hypot(n.position[0], n.position[2]) - 12), Math.abs(n.position[1] - 15));
      const a = Math.atan2(n.position[0], n.position[2]);
      let d = a - prev;
      if (d > Math.PI) d -= 2 * Math.PI;
      if (d < -Math.PI) d += 2 * Math.PI;
      angle += d;
      prev = a;
    }
    expect(maxErr).toBeLessThan(1.5);
    expect(Math.abs(angle)).toBeGreaterThan(Math.PI * 2); // at least one full circle in 15 s
  });

  it("follows a moving entity at a distance", async () => {
    const w = await flatWorld();
    let n = createNpcState([0, 0.02, -5]);
    let target = settle(w, createCharacterState([0, 0, 0]));
    for (let i = 0; i < 30 * 6; i++) {
      w.step();
      target = stepCharacter(w, target, input({ move: [0, 1] }), DT);
      n = stepNpc(w, n, followEntity(n.position, target.position, 3, { maxSpeed: 6 }), DT, { size: SIZE });
    }
    const d = distance3(n.position, target.position);
    expect(d).toBeGreaterThan(2.5);
    expect(d).toBeLessThan(4.5);
  });

  it("avoids a wall between it and its target", async () => {
    const w = await flatWorld();
    addBox(w, "wall", { position: [0, 1, 5], half: [3, 1, 0.3] });
    const run = (avoid: boolean) => {
      let n = createNpcState([0.5, 0.02, 0]);
      for (let i = 0; i < 30 * 12; i++) {
        let v = seek(n.position, [0, 0, 12], { maxSpeed: 3 }).velocity;
        if (avoid) v = avoidObstacles(w, n.position, v, { radius: 0.4 });
        w.step();
        n = stepNpc(w, n, v, DT, { size: SIZE });
      }
      return n;
    };
    expect(run(false).position[2]).toBeLessThan(5);
    const n = run(true);
    expect(Math.hypot(n.position[0], n.position[2] - 12)).toBeLessThan(1);
  });
});

describe("trigger tracking", () => {
  it("fires enter / leave exactly once per transition, in deterministic order", async () => {
    const w = await flatWorld();
    addBox(w, "zoneA", { position: [0, 1, 10], half: [2, 1, 1], mode: "trigger" });
    addBox(w, "zoneB", { position: [0, 1, 11], half: [2, 1, 1], mode: "trigger" });
    const tracker = new TriggerTracker();
    const events: string[] = [];
    let a = settle(w, createCharacterState([0, 0, 0]));
    let b = settle(w, createCharacterState([1, 0, 0]));
    for (let i = 0; i < 30 * 8; i++) {
      w.step();
      a = stepCharacter(w, a, input({ move: [0, 1] }), DT);
      b = stepCharacter(w, b, input({ move: [0, b.position[2] < 10.6 ? 1 : 0] }), DT);
      const subjects = [
        { id: "b", position: b.position, shape: { kind: "capsule" as const, ...SIZE } },
        { id: "a", position: a.position, shape: { kind: "capsule" as const, ...SIZE } },
      ];
      for (const e of tracker.update(w, subjects)) events.push(`${i}:${e.type}:${e.subjectId}:${e.triggerId}`);
    }
    const strip = (s: string) => s.slice(s.indexOf(":") + 1);
    const forA = events.filter((e) => e.includes(":a:")).map(strip);
    expect(forA).toEqual(["enter:a:zoneA", "enter:a:zoneB", "leave:a:zoneA", "leave:a:zoneB"]);
    // b stops inside zoneB and stays: exactly one enter each, no leave for zoneB.
    const forB = events.filter((e) => e.includes(":b:")).map(strip);
    expect(forB.filter((e) => e === "enter:b:zoneA")).toHaveLength(1);
    expect(forB.filter((e) => e === "enter:b:zoneB")).toHaveLength(1);
    expect(tracker.isInside("b", "zoneB")).toBe(true);
    // Same-tick events are ordered leaves first, then by subject id, then trigger id.
    const byTick = new Map<string, string[]>();
    for (const e of events) {
      const t = e.slice(0, e.indexOf(":"));
      byTick.set(t, [...(byTick.get(t) ?? []), strip(e)]);
    }
    for (const list of byTick.values()) {
      const sorted = [...list].sort((x, y) => (x.startsWith("leave") === y.startsWith("leave") ? (x < y ? -1 : 1) : x.startsWith("leave") ? -1 : 1));
      expect(list).toEqual(sorted);
    }
    // Removing the trigger or the subject produces leaves.
    w.removeEntity("zoneB");
    expect(tracker.update(w, [{ id: "b", position: b.position, shape: { kind: "capsule", ...SIZE } }])).toEqual([{ type: "leave", subjectId: "b", triggerId: "zoneB" }]);
    w.upsertEntity((await import("./physics-helpers.js")).boxEntity("zoneC", { position: b.position, half: [1, 1, 1], mode: "trigger" }), {
      position: b.position,
      rotation: [0, 0, 0, 1],
    });
    expect(tracker.update(w, [{ id: "b", position: b.position, shape: { kind: "sphere", radius: 0.5 } }])).toEqual([{ type: "enter", subjectId: "b", triggerId: "zoneC" }]);
    // Despawned subject: one leave per trigger it was inside (b still overlaps zoneA too).
    expect(tracker.update(w, [])).toEqual([
      { type: "leave", subjectId: "b", triggerId: "zoneA" },
      { type: "leave", subjectId: "b", triggerId: "zoneC" },
    ]);
  });
});
