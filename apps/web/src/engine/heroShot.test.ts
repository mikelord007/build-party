import { type Entity, createWorldState } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { type HeroItem, heroCluster, heroItemsOf, heroPose, spawnOf } from "./heroShot";

const ent = (id: string, type: Entity["type"], pos: [number, number, number], half: [number, number, number], extra: Partial<Entity> = {}) =>
  ({
    id,
    type,
    name: id,
    tags: [],
    group: null,
    parent: null,
    material: { opacity: 1 },
    transform: { position: pos, rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    bounds: { min: [-half[0], 0, -half[2]], max: [half[0], half[1] * 2, half[2]] },
    ...extra,
  }) as unknown as Entity;

const item = (x: number, z: number, size: number, type: Entity["type"] = "structure", weight = 3): HeroItem => ({ centre: [x, size / 2, z], half: [size / 2, size / 2, size / 2], type, weight });

describe("heroItemsOf", () => {
  it("unites children into their root, applies parent transforms and skips non-subjects", () => {
    const s = createWorldState({
      worldId: "w",
      entities: [
        ent("castle", "structure", [100, 0, 50], [10, 8, 10]),
        ent("tower", "structure", [12, 0, 0], [2, 10, 2], { parent: "castle" as Entity["id"] }),
        ent("ghost", "structure", [0, 0, 0], [5, 5, 5], { pending: true }),
        ent("spawn", "spawn", [0, 0, 0], [1, 1, 1]),
        ent("lake", "water", [0, 0, 0], [80, 1, 80]),
        ent("rock", "terrainFeature", [0, 0, 0], [3, 3, 3]),
      ],
    });
    const items = heroItemsOf(s);
    expect(items).toHaveLength(1);
    const c = items[0]!;
    // Castle spans x 90..110, the child tower sits at x 112 +- 2: the union reaches 114.
    expect(c.centre[0] - c.half[0]).toBeCloseTo(90, 6);
    expect(c.centre[0] + c.half[0]).toBeCloseTo(114, 6);
    expect(c.centre[1] + c.half[1]).toBeCloseTo(20, 6);
    expect(spawnOf(s)).toEqual([0, 0, 0]);
  });
});

describe("heroCluster", () => {
  it("finds the dense group and ignores far outliers", () => {
    const village = [item(0, 0, 12), item(10, 4, 8), item(-6, 9, 8), item(4, -8, 6, "prop", 1)];
    const outliers = [item(300, 300, 2, "collectible", 0.6), item(-280, 120, 4, "vegetation", 0.5)];
    const c = heroCluster([...outliers, ...village])!;
    expect(c.items).toHaveLength(4);
    expect(Math.hypot(c.centre[0], c.centre[2])).toBeLessThan(8);
  });
});

describe("heroPose", () => {
  const fovDeg = 50, aspect = 16 / 9;
  const tanV = Math.tan((fovDeg / 2) * (Math.PI / 180));

  it("frames the group from a raised three-quarter angle with the sphere filling ~78% of the height", () => {
    const p = heroPose({ items: [item(0, 0, 20), item(8, 6, 10)], spawn: null, sunAzimuthDeg: 160 }, { fovDeg, aspect });
    const d = [p.position[0] - p.target[0], p.position[1] - p.target[1], p.position[2] - p.target[2]];
    const len = Math.hypot(d[0]!, d[1]!, d[2]!);
    const pitch = Math.asin(d[1]! / len) * (180 / Math.PI);
    expect(pitch).toBeGreaterThan(24);
    expect(pitch).toBeLessThan(32);
    expect(p.radius / (tanV * p.distance)).toBeCloseTo(0.78, 2);
    expect(p.why.subject).toBe("cluster");
    expect(p.why.inFrame).toBe(1);
  });

  it("prefers a yaw near the sun side and moves away from one whose view is blocked", () => {
    const free = heroPose({ items: [item(0, 0, 10)], spawn: null, sunAzimuthDeg: 0 }, { fovDeg, aspect });
    expect(free.azimuthDeg).toBeCloseTo(35, 6);
    // A tall wall right in front of the sun-side camera: another yaw wins.
    const wallDir = [Math.sin(35 * (Math.PI / 180)), Math.cos(35 * (Math.PI / 180))];
    const wall: HeroItem = { centre: [wallDir[0]! * 28, 15, wallDir[1]! * 28], half: [6, 15, 6], type: "prop", weight: 0.5 };
    const p = heroPose({ items: [item(0, 0, 10, "structure", 30), wall], spawn: null, sunAzimuthDeg: 0 }, { fovDeg, aspect });
    expect(p.azimuthDeg).not.toBeCloseTo(35, 0);
    expect(p.why.blocked).toBe(0);
  });

  it("keeps the camera above the ground", () => {
    const p = heroPose({ items: [item(0, 0, 10)], spawn: null, sunAzimuthDeg: 0 }, { fovDeg, aspect, groundAt: () => 200 });
    expect(p.position[1]).toBeGreaterThanOrEqual(203);
  });

  it("falls back to the spawn area for an empty world", () => {
    const p = heroPose({ items: [], spawn: [40, 5, -20], sunAzimuthDeg: 90 }, { fovDeg, aspect, groundAt: () => 2 });
    expect(p.why.subject).toBe("spawn");
    expect(p.target).toEqual([40, 6.5, -20]);
    expect(p.radius).toBe(14);
  });
});
