import { describe, expect, it } from "vitest";
import { SelectionContext } from "@buildparty/protocol";
import { CHIP_MAX, areaLabel, buildSelectionContext, compass8, groupLabel, hullOfStamps, isGenericName, objectLabel, pluralType, polygonArea, relationTo, simplifyPolygon, spotLabel, theName, truncateLabel, wrapDeg, type NamingContext, type Target, eraseStamps, pointInPolygon2 } from "./targets";

const ctx: NamingContext = {
  centre: [0, 0],
  viewer: { position: [0, 2, -40], yawDeg: 0 },
  things: [
    { id: "lake", name: "Lake", kind: "lake", position: [0, 0, 0], landmark: true, radius: 12 },
    { id: "hill", name: "Hill", kind: "hill", position: [0, 20, 40], landmark: true, radius: 15 },
    { id: "beach", name: "Beach", kind: "beach", position: [-70, 0, 0], landmark: true, radius: 12 },
    { id: "ent_east_tower", name: "East tower", kind: "tower", position: [30, 10, 20] },
    { id: "ent_tree_3", name: "Tree 3", kind: "tree", position: [5, 0, -15] },
  ],
};

describe("chip naming (spec 4.4)", () => {
  it("truncates to 28 characters with an ellipsis", () => {
    expect(CHIP_MAX).toBe(28);
    const long = truncateLabel("A very long name for a castle on the hill");
    expect(long.length).toBeLessThanOrEqual(28);
    expect(long.endsWith("…")).toBe(true);
    expect(truncateLabel("Short")).toBe("Short");
  });
  it("articles, compass, plurals and generic names", () => {
    expect(theName("East tower")).toBe("the east tower");
    expect(theName("Lake")).toBe("the lake");
    expect(compass8(0, 10)).toBe("north");
    expect(compass8(10, 0)).toBe("east");
    expect(compass8(-10, -10)).toBe("south-west");
    expect(pluralType("tree")).toBe("trees");
    expect(pluralType("bench")).toBe("benches");
    expect(pluralType("fairy")).toBe("fairies");
    expect(isGenericName("Tree 3", "tree")).toBe(true);
    expect(isGenericName("East tower", "tower")).toBe(false);
  });
  it("relation is viewer-relative: far side is behind, near side is in front of", () => {
    const viewer = { position: [0, 0, -40] as [number, number, number] };
    expect(relationTo([0, 0, 20], [0, 0, 0], viewer)).toBe("behind");
    expect(relationTo([0, 0, -20], [0, 0, 0], viewer)).toBe("in front of");
    expect(relationTo([20, 0, 0], [0, 0, 0], viewer)).toBe("by");
    expect(relationTo([0, 0, 20], [0, 0, 0], null)).toBe("by");
  });
  it("named objects use their name; unnamed ones use type plus a landmark", () => {
    expect(objectLabel({ id: "ent_east_tower", name: "East tower", type: "tower", position: [30, 10, 20] }, ctx)).toBe("East tower");
    expect(objectLabel({ id: "ent_tree_3", name: "Tree 3", type: "tree", position: [5, 0, -15] }, ctx)).toBe("Tree by the lake");
  });
  it("spots: 'Hill behind the lake', 'Beach, west side', 'Open ground, …'", () => {
    expect(spotLabel([0, 20, 38], ctx)).toBe("Hill behind the lake");
    expect(spotLabel([-72, 0, 2], ctx)).toBe("Beach, west side");
    expect(spotLabel([200, 0, 0], ctx)).toBe("Open ground, east");
    expect(spotLabel([0, 0, -16], ctx)).toBe("Spot in front of the lake");
  });
  it("areas keep their size outside the 28-character phrase", () => {
    const square: [number, number][] = [[-5, -20], [5, -20], [5, -10], [-5, -10]];
    expect(polygonArea(square)).toBe(100);
    expect(areaLabel(square, ctx)).toBe("Area in front of the lake (100 m²)");
  });
  it("groups: uniform types count, mixed lists name two", () => {
    expect(groupLabel([{ name: "Tree", type: "tree" }, { name: "Tree 2", type: "tree" }, { name: "Tree 3", type: "tree" }])).toBe("3 trees");
    expect(groupLabel([{ name: "Tower", type: "tower" }, { name: "Wall", type: "wall" }, { name: "Tree", type: "tree" }, { name: "Rock", type: "rock" }, { name: "Rock", type: "rock" }])).toBe("Tower, wall and 3 more");
    expect(groupLabel([{ name: "East tower", type: "tower" }])).toBe("East tower");
  });
});

describe("selection context (frozen protocol SelectionContext)", () => {
  const targets: Target[] = [
    { kind: "object", id: "t1", entityId: "ent_east_tower", label: "East tower", point: [30, 10, 20] },
    { kind: "group", id: "t2", entityIds: ["ent_east_tower", "ent_wall"], label: "Tower and wall" },
    { kind: "spot", id: "t3", point: [1.23456, 2, 3], normal: [0, 1, 0], facingDeg: null, label: "Spot by the lake" },
    { kind: "area", id: "t4", polygon: [[0, 0], [10, 0], [10, 10], [0, 10]], areaM2: 100, label: "Area" },
  ];
  const c = buildSelectionContext({
    revision: 7,
    now: 1234.6,
    camera: { position: [0, 5, -10], rotation: [0, 0, 0, 2], fovDeg: 55 },
    ray: { origin: [0, 5, -10], direction: [0, -0.5, 0.866] },
    hit: { point: [1, 0, 2], normal: [0, 1, 0], kind: "terrain", entityId: null },
    targets,
    versionOf: (id) => (id === "ent_east_tower" ? 3 : id === "ent_wall" ? 1 : undefined),
    groupOf: () => null,
    player: { position: [0, 0, 0], facingYawDeg: 370 },
  });
  it("validates against the protocol schema and is deeply frozen", () => {
    expect(SelectionContext.safeParse(c).success).toBe(true);
    expect(Object.isFrozen(c)).toBe(true);
    expect(Object.isFrozen(c.selected)).toBe(true);
  });
  it("deduplicates objects with the versions the user saw, keeps the latest spot and area", () => {
    expect(c.selected).toEqual([
      { id: "ent_east_tower", version: 3 },
      { id: "ent_wall", version: 1 },
    ]);
    expect(c.markedGround).toEqual([1.235, 2, 3]);
    expect(c.paintedRegion?.polygon.length).toBe(4);
    expect(c.camera.rotation).toEqual([0, 0, 0, 1]);
    expect(c.player?.facingYawDeg).toBe(10);
    expect(c.capturedAt).toBe(1235);
  });
  it("helpers: wrapDeg, simplifyPolygon, hullOfStamps", () => {
    expect(wrapDeg(190)).toBe(-170);
    expect(wrapDeg(-180)).toBe(180);
    const circle = Array.from({ length: 200 }, (_, i) => [Math.cos(i / 32), Math.sin(i / 32)] as [number, number]);
    expect(simplifyPolygon(circle, 64).length).toBeLessThanOrEqual(64);
    const hull = hullOfStamps([{ x: 0, z: 0, r: 1 }, { x: 4, z: 0, r: 1 }]);
    expect(hull.length).toBeGreaterThanOrEqual(3);
    expect(polygonArea(hull)).toBeGreaterThan(8);
  });
});

describe("shift-erase and lasso helpers", () => {
  it("erases only the stamps the eraser stroke covers", () => {
    const stamps = [0, 3, 6, 9, 12].map((x) => ({ x, z: 0, r: 3 }));
    const left = eraseStamps(stamps, [{ x: 12, z: 0, r: 3 }]);
    expect(left.map((s) => s.x)).toEqual([0, 3, 6]);
    expect(eraseStamps(stamps, [{ x: 0, z: 40, r: 3 }])).toHaveLength(5);
  });
  it("tests points against a free lasso polygon", () => {
    const l: [number, number][] = [[0, 0], [10, 0], [10, 10], [5, 4], [0, 10]];
    expect(pointInPolygon2([2, 2], l)).toBe(true);
    expect(pointInPolygon2([5, 8], l)).toBe(false);
    expect(pointInPolygon2([20, 2], l)).toBe(false);
  });
});
