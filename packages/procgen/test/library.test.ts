import { describe, expect, it } from "vitest";
import { EntityContent } from "@buildparty/protocol";
import { build, buildPrefab, builtToGlb, checkGlb, createPrefabResolver, getPrefab, PREFABS, PREFAB_IDS, searchAssets, AVATAR_BODIES, AVATAR_HATS, AVATAR_FACES } from "../src/index.js";

describe("library catalogue", () => {
  it("has the required entries with unique ids", () => {
    expect(new Set(PREFAB_IDS).size).toBe(PREFAB_IDS.length);
    for (const id of ["avatar-bean", "avatar-block", "avatar-cone", "avatar-orb", "npc-villager", "npc-robot", "npc-merchant", "dragon", "horse", "treasure-chest", "coin", "gem", "kart", "hover-kart", "boat", "spaceship", "submarine", "fish", "whale", "jellyfish", "flag", "checkpoint-gate", "drawbridge", "boost", "shield", "magnet"]) {
      expect(PREFAB_IDS).toContain(id);
    }
  });

  it.each(PREFABS.map((p) => [p.id] as const))("%s: builds, has its anchors, metadata and a valid GLB", (id) => {
    const info = getPrefab(id)!;
    expect(info.source).toBe("procedural-original");
    expect(info.licence.attributionRequired).toBe(false);
    for (const a of info.anchors) expect(info.anchorPositions[a]).toBeDefined();
    expect(info.size[1]).toBeGreaterThan(0);
    const built = buildPrefab(id);
    for (const e of built.entities) expect(() => EntityContent.parse(e)).not.toThrow();
    const report = checkGlb(builtToGlb(built));
    expect(report.errors).toEqual([]);
  });

  it("key anchors exist where gameplay expects them", () => {
    expect(getPrefab("dragon")!.anchorPositions["saddle"]!.position[1]).toBeGreaterThan(1.5);
    expect(getPrefab("horse")!.anchorPositions["saddle"]).toBeDefined();
    expect(getPrefab("kart")!.anchorPositions["seat"]).toBeDefined();
    expect(getPrefab("treasure-chest")!.anchorPositions["lid"]).toBeDefined();
    expect(getPrefab("avatar-bean")!.anchorPositions["grip"]).toBeDefined();
    expect(getPrefab("castle")!.anchorPositions["entrance"]).toBeDefined();
  });

  it("dragon wings, neck, head and tail segments are separate parts; horse legs too", () => {
    expect(getPrefab("dragon")!.parts).toEqual(expect.arrayContaining(["body", "neck", "head", "tail-1", "tail-2", "tail-3", "wing-l", "wing-r"]));
    expect(getPrefab("dragon")!.animations).toEqual(expect.arrayContaining(["flap", "glide", "idle"]));
    expect(getPrefab("horse")!.parts).toEqual(expect.arrayContaining(["leg-fl", "leg-fr", "leg-bl", "leg-br"]));
    expect(getPrefab("horse")!.animations).toContain("gallop");
    expect(getPrefab("treasure-chest")!.animations).toContain("chest-open");
  });
});

describe("avatars", () => {
  it("every body/hat/face combination stays under 600 triangles at 1.6 m", () => {
    for (const body of AVATAR_BODIES) {
      for (const hat of AVATAR_HATS) {
        for (const face of AVATAR_FACES) {
          const b = build({ kind: "avatar", params: { body, hat, face } }, { lods: false });
          expect(b.stats.triangles, `${body}/${hat}/${face}`).toBeLessThan(600);
          expect(b.entities.map((e) => e.id.split("-").slice(-2).join("-"))).toEqual(expect.arrayContaining(["hand-l", "hand-r", "foot-l", "foot-r"]));
        }
      }
      const b = build({ kind: "avatar", params: { body } });
      const bodyBounds = b.entities.find((e) => e.id.endsWith("-body"))!.bounds;
      expect(bodyBounds.max[1]).toBeGreaterThan(1.5);
      expect(bodyBounds.max[1]).toBeLessThan(1.75);
    }
  });
  it("body is tinted through the bodyColour slot by the player colour", () => {
    const b = build({ kind: "avatar", params: { colour: "#2FB4F8" } });
    const mat = Object.values(b.meshes["body"]!.materials).find((m) => m.slot === "bodyColour")!;
    expect(mat.colour).toBe("#2FB4F8");
  });
});

describe("search", () => {
  it("'something to ride' finds dragon, horse and kart first", () => {
    const top = searchAssets("something to ride", { limit: 6 }).map((r) => r.id);
    for (const id of ["dragon", "horse", "kart"]) expect(top).toContain(id);
  });
  it("ranks direct name hits first and filters", () => {
    expect(searchAssets("treasure chest")[0]!.id).toBe("treasure-chest");
    expect(searchAssets("tree", { category: "nature" }).every((r) => r.category === "nature")).toBe(true);
    expect(searchAssets("tree", { category: "nature" }).length).toBeGreaterThanOrEqual(4);
    expect(searchAssets("", { anchor: "saddle" }).map((r) => r.id).sort()).toEqual(["dragon", "horse", "whale"]);
    expect(searchAssets("power ups").length).toBeGreaterThanOrEqual(5);
    expect(searchAssets("zzzqqq")).toEqual([]);
  });
});

describe("prefab resolver", () => {
  const resolve = createPrefabResolver();
  it("resolves library ids into protocol templates", () => {
    const t = resolve("dragon", { colour: "#F04C12" })!;
    expect(t.type).toBe("mount");
    expect(t.anchors["saddle"]).toBeDefined();
    expect(t.assets.model).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(t.assets.prefab).toEqual({ id: "dragon", params: { colour: "#F04C12" } });
    const ent = { id: "d1", parent: null, group: null, transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, ...t };
    expect(() => EntityContent.parse(ent)).not.toThrow();
    expect(resolve("dragon", { colour: "#F04C12" })).toBe(t); // cached
  });
  it("resolves bare recipe kinds and rejects unknown / invalid", () => {
    expect(resolve("house", { variant: "tavern", seed: 3 })!.name).toBe("Tavern");
    expect(resolve("not-a-prefab", {})).toBeNull();
    expect(resolve("house", { variant: "skyscraper" })).toBeNull();
  });
  it("different overrides give different models", () => {
    expect(resolve("kart", { colour: "#2FB4F8" })!.assets.model).not.toBe(resolve("kart", {})!.assets.model);
  });
});
