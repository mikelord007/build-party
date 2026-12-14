import { describe, expect, it } from "vitest";
import { type WorldState, DEFAULT_COLLISION, DEFAULT_MATERIAL, DEFAULT_TERRAIN, Proposal, applyProposal, createWorldState, quatFromYawDeg } from "@buildparty/protocol";
import {
  type AABBLike,
  type Corridor,
  approachCorridor,
  createFlatHeightfield,
  distanceToSegmentSq,
  findClearArea,
  findSafeSpawn,
  generateTerrain,
  heightAt,
  isBlocked,
  isGroundOk,
  obstaclesFromWorld,
  relativePosition,
  samplePosition,
  scatterPoints,
  slopeAt,
  snapToGround,
} from "../src/index.js";

/** World with a 12 m castle at the origin facing +X; its entrance anchor is on its front (+X) wall. */
function castleWorld(): WorldState {
  const s = createWorldState({ worldId: "w" });
  const p = Proposal.parse({
    schemaVersion: 1,
    operationId: "op_castle",
    worldId: "w",
    branchId: "main",
    baseRevision: 0,
    changes: [
      {
        op: "add",
        entity: {
          id: "castle_01",
          parent: null,
          group: null,
          type: "structure",
          name: "Castle",
          transform: { position: [0, 0, 0], rotation: quatFromYawDeg(90), scale: [1, 1, 1] },
          bounds: { min: [-6, 0, -6], max: [6, 12, 6] },
          tags: [],
          material: DEFAULT_MATERIAL,
          assets: {},
          collision: DEFAULT_COLLISION,
          behaviours: [],
          anchors: { entrance: { position: [0, 0, 6] } },
        },
      },
    ],
  });
  const r = applyProposal(s, { ...p, actor: { userId: "usr_a", role: "owner", via: "manual" } });
  if (!r.ok) throw new Error("setup failed");
  return r.state;
}

describe("scatter", () => {
  it("keeps a forest around the castle clear of the castle and its entrance approach", () => {
    const state = castleWorld();
    const corridor = approachCorridor(state, "castle_01", "entrance", 30, 3)!;
    expect(corridor.from[0]).toBeCloseTo(6);
    expect(corridor.to[0]).toBeCloseTo(36);
    expect(corridor.to[1]).toBeCloseTo(0);
    const obstacles = obstaclesFromWorld(state).map((o) => o.bounds);
    const trees = scatterPoints({
      seed: "forest-1",
      area: { kind: "ring", centre: [0, 0], inner: 10, outer: 40 },
      minSpacing: 4,
      maxPoints: 500,
      itemRadius: 1,
      corridors: [corridor],
      obstacles,
    });
    expect(trees.length).toBeGreaterThan(60);
    for (const t of trees) {
      const d = Math.hypot(t[0], t[2]);
      expect(d).toBeGreaterThanOrEqual(10);
      expect(d).toBeLessThanOrEqual(40);
      expect(Math.sqrt(distanceToSegmentSq([t[0], t[2]], corridor.from, corridor.to))).toBeGreaterThan(3 + 1);
      expect(Math.abs(t[0]) > 7 || Math.abs(t[2]) > 7).toBe(true);
    }
    for (let i = 0; i < trees.length; i++) {
      for (let j = i + 1; j < trees.length; j++) {
        expect(Math.hypot(trees[i]![0] - trees[j]![0], trees[i]![2] - trees[j]![2])).toBeGreaterThanOrEqual(4);
      }
    }
    // Trees do exist on both sides of the corridor (the ring is not abandoned past the gap).
    expect(trees.some((t) => t[0] > 10 && t[2] > 5)).toBe(true);
    expect(trees.some((t) => t[0] > 10 && t[2] < -5)).toBe(true);
  });

  it("is deterministic per seed and respects maxPoints, keep-outs and polygons", () => {
    const opts = { seed: 42, area: { kind: "polygon" as const, points: [[0, 0], [50, 0], [50, 50], [0, 50]] as [number, number][] }, minSpacing: 3, maxPoints: 40 };
    const a = scatterPoints(opts);
    expect(a).toEqual(scatterPoints(opts));
    expect(a).toHaveLength(40);
    expect(scatterPoints({ ...opts, seed: 43 })).not.toEqual(a);
    const keep = scatterPoints({ ...opts, maxPoints: 1000, keepOut: [{ kind: "circle", centre: [25, 25], radius: 10 }, { kind: "aabb", box: { min: [0, 0, 0], max: [10, 5, 10] } }] });
    for (const p of keep) {
      expect(Math.hypot(p[0] - 25, p[2] - 25)).toBeGreaterThan(10);
      expect(p[0] > 10 || p[2] > 10).toBe(true);
    }
    expect(scatterPoints({ ...opts, minSpacing: 0 })).toEqual([]);
  });

  it("only places on dry, gentle ground of the island and snaps to it", () => {
    const g = generateTerrain(DEFAULT_TERRAIN);
    const hf = g.heightfield;
    const pts = scatterPoints({ seed: 7, area: { kind: "circle", centre: [0, 0], radius: 240 }, minSpacing: 12, maxPoints: 300, ground: { terrain: hf, maxSlopeDeg: 25, minHeightAboveWater: 1 } });
    expect(pts.length).toBeGreaterThan(50);
    for (const p of pts) {
      expect(p[1]).toBeCloseTo(heightAt(hf, p[0], p[2]), 5);
      expect(p[1]).toBeGreaterThanOrEqual(hf.seaLevel + 1);
      expect(slopeAt(hf, p[0], p[2])).toBeLessThanOrEqual(25.01);
    }
  });
});

describe("clear areas and spawns", () => {
  it("finds the nearest free footprint next to obstacles", () => {
    const obstacles = [{ min: [-5, 0, -5], max: [5, 10, 5] }] as const;
    const r = findClearArea({ near: [0, 0], halfExtents: [3, 3], obstacles, clearance: 1, step: 1 })!;
    expect(r).not.toBeNull();
    const [x, , z] = r.position;
    expect(Math.max(Math.abs(x), Math.abs(z))).toBeGreaterThanOrEqual(9);
    // Obstacle edge 5 + clearance 1 + half-extent 3, touching counts as overlap -> first free cell at 10 m.
    expect(r.distance).toBe(10);
    expect(r.position).toEqual([0, 0, -10]);
    const blocked: Corridor = { from: [0, 9], to: [0, 30], halfWidth: 2 };
    const r2 = findClearArea({ near: [0, 0], halfExtents: [3, 3], obstacles, clearance: 1, step: 1, corridors: [blocked] })!;
    expect(isBlocked([r2.position[0], r2.position[2]], Math.hypot(3, 3) + 1, [], [blocked])).toBe(false);
    expect(findClearArea({ near: [0, 0], halfExtents: [3, 3], obstacles, searchRadius: 4 })).toBeNull();
  });

  it("prefers flat dry ground on real terrain", () => {
    const g = generateTerrain(DEFAULT_TERRAIN);
    const hf = g.heightfield;
    const top = g.landmarks.hilltop;
    const r = findClearArea({ near: [top[0] + 30, top[2]], halfExtents: [6, 4], maxHeightVariation: 1, ground: { terrain: hf, maxSlopeDeg: 15 } })!;
    expect(r).not.toBeNull();
    expect(r.position[1]).toBeGreaterThan(hf.seaLevel);
    expect(isGroundOk([r.position[0], r.position[2]], { terrain: hf, maxSlopeDeg: 15 })).toBe(true);
  });

  it("finds a safe spawn outside geometry, on walkable land", () => {
    const g = generateTerrain(DEFAULT_TERRAIN);
    const hf = g.heightfield;
    const sp = g.landmarks.spawn;
    const hut: AABBLike = { min: [sp[0] - 3, sp[1] - 1, sp[2] - 3], max: [sp[0] + 3, sp[1] + 4, sp[2] + 3] };
    const s = findSafeSpawn(hf, [sp[0], sp[2]], [hut])!;
    expect(s).not.toBeNull();
    const inside = s[0] >= hut.min[0] - 0.4 && s[0] <= hut.max[0] + 0.4 && s[2] >= hut.min[2] - 0.4 && s[2] <= hut.max[2] + 0.4;
    expect(inside).toBe(false);
    expect(slopeAt(hf, s[0], s[2])).toBeLessThan(30);
    expect(s[1]).toBeGreaterThan(hf.seaLevel);
    // From far out at sea it walks back to land.
    const fromSea = findSafeSpawn(hf, [0, -230], [], { searchRadius: 120, step: 2 })!;
    expect(fromSea[1]).toBeGreaterThan(hf.seaLevel);
    // A high bridge deck overhead does not block spawning underneath it.
    const flat = createFlatHeightfield(64, 65, 1);
    const deck: AABBLike = { min: [-5, 6, -5], max: [5, 7, 5] };
    expect(findSafeSpawn(flat, [0, 0], [deck])).toEqual([0, 1, 0]);
    expect(findSafeSpawn(flat, [0, 0], [{ min: [-5, 0, -5], max: [5, 2, 5] }])).not.toEqual([0, 1, 0]);
  });
});

describe("relative placement", () => {
  it("resolves behind / in front / left / right relative to the viewer", () => {
    const viewer = { position: [0, 1.7, 10] as [number, number, number] }; // looking towards -Z at the target
    const target: [number, number, number] = [0, 0, 0];
    const at = (relation: "behind" | "inFrontOf" | "leftOf" | "rightOf") => relativePosition({ relation, target, distance: 5, viewer }).map((v) => Math.round(v * 1e6) / 1e6 + 0);
    expect(at("behind")).toEqual([0, 0, -5]);
    expect(at("inFrontOf")).toEqual([0, 0, 5]);
    expect(at("rightOf")).toEqual([5, 0, 0]);
    expect(at("leftOf")).toEqual([-5, 0, 0]);
  });

  it("a viewer standing on the target ('in front of me') uses their own facing", () => {
    // QA 2026-12-15: "build a tractor" -> place {at: "player", relation: "inFrontOf"} put it 12 m behind the player.
    const me: [number, number, number] = [-20, 3.8, 26];
    const viewer = { position: me, yawDeg: 0 }; // facing +Z
    const at = (relation: "behind" | "inFrontOf" | "leftOf" | "rightOf") => relativePosition({ relation, target: me, distance: 12, viewer }).map((v) => Math.round(v * 1e6) / 1e6 + 0);
    expect(at("inFrontOf")).toEqual([-20, 3.8, 38]);
    expect(at("behind")).toEqual([-20, 3.8, 14]);
    expect(at("rightOf")).toEqual([-32, 3.8, 26]); // facing +Z, right is -X
    expect(at("leftOf")).toEqual([-8, 3.8, 26]);
    const east = relativePosition({ relation: "inFrontOf", target: [0, 0, 0], distance: 5, viewer: { position: [0, 0, 0], yawDeg: 90 } });
    expect(east[0]).toBeCloseTo(5);
    expect(east[2]).toBeCloseTo(0);
  });

  it("resolves relative to the object's own facing and snaps to terrain", () => {
    const rot = quatFromYawDeg(90); // facing +X
    const front = relativePosition({ relation: "inFrontOf", target: [10, 0, 0], distance: 4, targetRotation: rot, frame: "object" });
    expect(front[0]).toBeCloseTo(14);
    expect(front[2]).toBeCloseTo(0);
    const right = relativePosition({ relation: "rightOf", target: [10, 0, 0], distance: 4, targetRotation: rot });
    expect(right[0]).toBeCloseTo(10);
    expect(right[2]).toBeCloseTo(4);
    const hf = createFlatHeightfield(64, 65, 3);
    expect(relativePosition({ relation: "behind", target: [0, 0, 0], distance: 4, targetRotation: rot, terrain: hf })[1]).toBe(3);
    expect(snapToGround(hf, [1, 50, 2], 0.5)).toEqual([1, 3.5, 2]);
    expect(snapToGround(hf, [1, 2])).toEqual([1, 3, 2]);
    expect(samplePosition(hf, 0, 0)).toEqual([-32, -32]);
  });
});
