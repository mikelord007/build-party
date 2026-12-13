import { describe, expect, it } from "vitest";
import {
  rampRegion,
  terrainRegionBounds,
  AABB,
  ACTIONS,
  AttributedProposal,
  Change,
  ClientProposal,
  Colour,
  ContentHash,
  DEFAULT_ENVIRONMENT,
  DEFAULT_LIMITS,
  DEFAULT_RULES,
  DEFAULT_TERRAIN,
  Entity,
  EntityContent,
  Environment,
  GameRules,
  Id,
  JobSubmitRequest,
  LineageTreeNode,
  Proposal,
  Quat,
  ReleaseManifest,
  RevisionManifest,
  RoomTicketClaims,
  SETTABLE_ENTITY_PATHS,
  TerrainDescriptor,
  TerrainEdit,
  Transform,
  WorldIndex,
  can,
  createId,
  eulerYXZDegFromQuat,
  fieldGroupOf,
  hasIdPrefix,
  limitsFromEnv,
  protocolJsonSchemas,
  quatFromEulerYXZDeg,
  quatFromYawDeg,
  quatRotate,
  resolveEntityPath,
  resolveLimits,
  yawDegFromQuat,
} from "../src/index.js";
import { EXAMPLE_PROPOSAL, castleContent, content } from "./fixtures.js";

const H = (c: string) => `sha256:${c.repeat(64)}`;

describe("primitives", () => {
  it("accepts and rejects ids by grammar", () => {
    for (const ok of ["castle_01", "island", "main", "op_demo_042", "A", "x-y_z", "a".repeat(64)]) expect(Id.safeParse(ok).success).toBe(true);
    for (const bad of ["", "_lead", "-lead", "has space", "dot.ted", "a".repeat(65), "ünï", "a/b"]) expect(Id.safeParse(bad).success).toBe(false);
  });

  it("mints prefixed ids that satisfy the grammar", () => {
    let n = 0;
    const id = createId("entity", (k) => new Uint8Array(k).map(() => n++));
    expect(id).toMatch(/^ent_[0-9a-z]{20}$/);
    expect(hasIdPrefix(id, "entity")).toBe(true);
    expect(hasIdPrefix(id, "job")).toBe(false);
    expect(Id.safeParse(createId("operation")).success).toBe(true);
    expect(createId("operation")).not.toBe(createId("operation"));
  });

  it("validates content hashes", () => {
    expect(ContentHash.safeParse(H("a")).success).toBe(true);
    expect(ContentHash.safeParse(`sha256:${"A".repeat(64)}`).success).toBe(false);
    expect(ContentHash.safeParse(`md5:${"a".repeat(32)}`).success).toBe(false);
  });

  it("normalises colours to uppercase and rejects other forms", () => {
    expect(Colour.parse("#b64a36")).toBe("#B64A36");
    for (const bad of ["#FFF", "red", "#GGGGGG", "B64A36", "#B64A3600"]) expect(Colour.safeParse(bad).success).toBe(false);
  });

  it("requires unit quaternions and positive scale", () => {
    expect(Quat.safeParse([0, 0, 0, 1]).success).toBe(true);
    expect(Quat.safeParse([0, 0, 0, 2]).success).toBe(false);
    expect(Quat.safeParse([0, 0, 0, 0.9]).success).toBe(false);
    expect(Transform.safeParse({ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 0, 1] }).success).toBe(false);
    expect(Transform.safeParse({ position: [0, 0, NaN], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }).success).toBe(false);
    expect(Transform.safeParse({ position: [0, 0, Infinity], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }).success).toBe(false);
    expect(Transform.safeParse({ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], extra: 1 }).success).toBe(false);
  });

  it("checks AABB ordering", () => {
    expect(AABB.safeParse({ min: [0, 0, 0], max: [1, 1, 1] }).success).toBe(true);
    expect(AABB.safeParse({ min: [0, 2, 0], max: [1, 1, 1] }).success).toBe(false);
  });

  it("yaw / Euler YXZ helpers round-trip and follow the +Z-forward convention", () => {
    const q = quatFromYawDeg(90);
    const f = quatRotate(q, [0, 0, 1]);
    expect(f[0]).toBeCloseTo(1);
    expect(f[2]).toBeCloseTo(0);
    expect(yawDegFromQuat(q)).toBeCloseTo(90);
    const e = { yaw: 30, pitch: -20, roll: 10 };
    const back = eulerYXZDegFromQuat(quatFromEulerYXZDeg(e));
    expect(back.yaw).toBeCloseTo(30);
    expect(back.pitch).toBeCloseTo(-20);
    expect(back.roll).toBeCloseTo(10);
  });
});

describe("roles", () => {
  it("implements the permission matrix", () => {
    for (const a of ACTIONS) expect(can("owner", a)).toBe(true);
    expect(can("builder", "edit")).toBe(true);
    expect(can("builder", "prompt")).toBe(true);
    expect(can("builder", "publish")).toBe(false);
    expect(can("builder", "manageRoles")).toBe(false);
    expect(can("player", "play")).toBe(true);
    expect(can("player", "edit")).toBe(false);
    expect(can("player", "prompt")).toBe(false);
    expect(can("spectator", "observe")).toBe(true);
    expect(can("spectator", "play")).toBe(false);
  });
});

describe("entity", () => {
  it("accepts a full entity content and rejects unknown keys", () => {
    expect(EntityContent.safeParse(castleContent()).success).toBe(true);
    expect(EntityContent.safeParse({ ...castleContent(), secret: 1 }).success).toBe(false);
    expect(EntityContent.safeParse({ ...castleContent(), material: { ...castleContent().material, sparkleColour: "#FFFFFF" } }).success).toBe(false);
    expect(EntityContent.safeParse({ ...castleContent(), type: "spaceship" }).success).toBe(false);
  });

  it("enforces invariants: self-parenting, duplicate tags, duplicate behaviour keys", () => {
    expect(EntityContent.safeParse(content("a", { parent: "a" })).success).toBe(false);
    expect(EntityContent.safeParse(content("a", { tags: ["x", "x"] })).success).toBe(false);
    const b = { key: "spin", ref: H("b"), params: {}, enabled: true };
    expect(EntityContent.safeParse(content("a", { behaviours: [b, b] })).success).toBe(false);
  });

  it("supports every collision shape", () => {
    const shapes = [
      { kind: "none" },
      { kind: "box" },
      { kind: "cylinder", radius: 1, height: 2 },
      { kind: "capsule", radius: 0.4, height: 1.8 },
      { kind: "sphere", radius: 1 },
      { kind: "heightfieldPatch", heights: H("c"), size: [8, 8] },
      { kind: "meshProxy", mesh: H("d") },
    ];
    for (const shape of shapes) {
      expect(EntityContent.safeParse(content("a", { collision: { shape, mode: "solid", friction: 0.5 } as never })).success).toBe(true);
    }
    expect(EntityContent.safeParse(content("a", { collision: { shape: { kind: "torus" }, mode: "solid", friction: 0.5 } as never })).success).toBe(false);
  });

  it("requires bookkeeping on persisted entities", () => {
    expect(Entity.safeParse(castleContent()).success).toBe(false);
  });

  it("whitelists settable paths with typed values", () => {
    expect(resolveEntityPath("material.wallColour")?.group).toBe("material");
    expect(resolveEntityPath("transform.scale")?.group).toBe("transform");
    expect(resolveEntityPath("anchors.saddle")?.group).toBe("anchors");
    expect(resolveEntityPath("assets.prefab.params.height")?.group).toBe("geometry");
    for (const bad of ["id", "parent", "version", "behaviours", "material.sparkleColour", "lastEdits.meta", "transform.position.x"]) {
      expect(resolveEntityPath(bad)).toBeNull();
    }
    expect(SETTABLE_ENTITY_PATHS).toContain("collision.friction");
    expect(fieldGroupOf("entrance")).toBe("anchors");
    expect(fieldGroupOf("material.roofColour")).toBe("material");
    expect(fieldGroupOf("parent")).toBe("transform");
    expect(fieldGroupOf("bounds")).toBe("geometry");
    expect(fieldGroupOf("version")).toBeNull();
  });
});

describe("change protocol", () => {
  it("validates the canonical example proposal", () => {
    const r = Proposal.safeParse(EXAMPLE_PROPOSAL);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.changes).toHaveLength(2);
      expect(ClientProposal.safeParse(EXAMPLE_PROPOSAL).success).toBe(true);
    }
  });

  it("rejects a forged actor on client-facing schemas but accepts it on AttributedProposal", () => {
    const forged = { ...EXAMPLE_PROPOSAL, actor: { userId: "usr_owner", role: "owner", via: "manual" } };
    expect(Proposal.safeParse(forged).success).toBe(false);
    expect(ClientProposal.safeParse(forged).success).toBe(false);
    expect(AttributedProposal.safeParse(forged).success).toBe(true);
    expect(AttributedProposal.safeParse(EXAMPLE_PROPOSAL).success).toBe(false);
  });

  it("forbids clients from sending compensation markers", () => {
    const comp = { ...EXAMPLE_PROPOSAL, compensates: { kind: "undo", operationIds: ["op_x"] } };
    expect(Proposal.safeParse(comp).success).toBe(true);
    expect(ClientProposal.safeParse(comp).success).toBe(false);
  });

  it("rejects malformed proposals", () => {
    const base = EXAMPLE_PROPOSAL as unknown as Record<string, unknown>;
    const cases: Record<string, unknown>[] = [
      { ...base, schemaVersion: 2 },
      { ...base, baseRevision: -1 },
      { ...base, baseRevision: 1.5 },
      { ...base, changes: [] },
      { ...base, operationId: "op with space" },
      { ...base, extra: true },
      { ...base, changes: [{ op: "explode", id: "castle_01" }] },
      { ...base, changes: [{ op: "set", id: "castle_01", field: "id", value: "x" }] },
      { ...base, changes: [{ op: "set", id: "castle_01", field: "material.wallColour", value: 42 }] },
      { ...base, changes: [{ op: "set", id: "castle_01", field: "transform.scale", value: [1, -1, 1] }] },
      { ...base, changes: [{ op: "set", id: "castle_01", field: "name", value: null }] },
      { ...base, changes: [{ op: "move", id: "castle_01" }] },
      { ...base, changes: [{ op: "add", id: "x", parent: null, prefab: "tree", anchor: "entrance" }] },
      { ...base, changes: [{ op: "env.set", field: "schemaVersion", value: 2 }] },
      { ...base, changes: [{ op: "env.set", field: "timeOfDay", value: 25 }] },
      { ...base, changes: [{ op: "rules.set", field: "mode", value: "battleRoyale" }] },
      { ...base, reads: [{ id: "castle_01", field: "entrance" }] },
      { ...base, reads: [{ region: { min: [0, 0, 0], max: [-1, 1, 1] } }] },
    ];
    for (const c of cases) expect(Proposal.safeParse(c).success, JSON.stringify(c).slice(0, 160)).toBe(false);
  });

  it("accepts every change op", () => {
    const changes: unknown[] = [
      { op: "add", entity: castleContent() },
      { op: "add", id: "tree_1", parent: null, prefab: "pine", params: { height: 6 }, offset: { position: [1, 0, 1], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { op: "set", id: "castle_01", field: "material.roofColour", value: null },
      { op: "set", id: "castle_01", field: "anchors.flag", value: { position: [0, 14, 0] } },
      { op: "delete", id: "castle_01", cascade: true },
      { op: "move", id: "castle_01", parent: null, keepWorldTransform: true },
      { op: "env.set", field: "weather", value: { kind: "rain", intensity: 0.5 } },
      { op: "env.set", field: "fog.colour", before: "#CFE8F7", value: "#888888" },
      { op: "rules.set", field: "scoring.perCollectible", value: 3 },
      { op: "terrain.edit", edit: { kind: "flatten", region: { shape: "circle", centre: [0, 0], radius: 10 }, strength: 1, falloff: 2 } },
      { op: "terrain.revert", editId: "op_x-t0" },
      { op: "behaviour.attach", id: "castle_01", behaviour: { key: "spin", ref: H("e"), params: { speed: 2 }, enabled: true } },
      { op: "behaviour.detach", id: "castle_01", key: "spin" },
    ];
    for (const c of changes) expect(Change.safeParse(c).success, JSON.stringify(c)).toBe(true);
    expect(Proposal.safeParse({ ...EXAMPLE_PROPOSAL, changes }).success).toBe(true);
  });

  it("accepts spatial reads", () => {
    expect(Proposal.safeParse({ ...EXAMPLE_PROPOSAL, reads: [{ region: { min: [0, 0, 0], max: [5, 5, 5] }, terrain: false }] }).success).toBe(true);
  });
});

describe("documents", () => {
  it("defaults validate", () => {
    expect(Environment.safeParse(DEFAULT_ENVIRONMENT).success).toBe(true);
    expect(GameRules.safeParse(DEFAULT_RULES).success).toBe(true);
    expect(TerrainDescriptor.safeParse(DEFAULT_TERRAIN).success).toBe(true);
  });

  it("validates terrain edits per kind", () => {
    const circle = { shape: "circle", centre: [0, 0], radius: 5 };
    expect(TerrainEdit.safeParse({ kind: "raise", region: circle, strength: 2, falloff: 1 }).success).toBe(true);
    expect(TerrainEdit.safeParse({ kind: "flatten", region: circle, strength: 2, falloff: 1 }).success).toBe(false);
    expect(TerrainEdit.safeParse({ kind: "paint", region: circle, surface: "sand", falloff: 0 }).success).toBe(true);
    expect(TerrainEdit.safeParse({ kind: "paint", region: circle, surface: "lava", falloff: 0 }).success).toBe(false);
    expect(TerrainEdit.safeParse({ kind: "raise", region: { shape: "polygon", points: [[0, 0], [1, 1]] }, strength: 1, falloff: 0 }).success).toBe(false);
  });

  it("validates the ramp edit and builds its rectangle region", () => {
    const region = rampRegion([0, 10, 0], [0, 2, 20], 4, 2, 1);
    expect(region.shape).toBe("polygon");
    expect(terrainRegionBounds(region)).toEqual([-4, -3, 4, 22]);
    const ramp = { kind: "ramp", region, from: [0, 10, 0], to: [0, 2, 20], strength: 1, falloff: 2 };
    expect(TerrainEdit.safeParse(ramp).success).toBe(true);
    expect(Change.safeParse({ op: "terrain.edit", edit: ramp }).success).toBe(true);
    expect(TerrainEdit.safeParse({ ...ramp, from: [0, 10] }).success).toBe(false);
    expect(TerrainEdit.safeParse({ ...ramp, strength: 0 }).success).toBe(false);
    expect(TerrainEdit.safeParse({ ...ramp, width: 4 }).success).toBe(false);
  });

  const iso = "2026-12-13T10:00:00Z";
  it("manifests validate and releases reject private fields", () => {
    const release = {
      schemaVersion: 1,
      kind: "release",
      releaseId: "rel_1",
      worldId: "wld_1",
      revisionId: "rev_9",
      revision: 9,
      title: "Island",
      description: "",
      visibility: "public",
      remix: "withAttribution",
      creators: [{ displayName: "Alice", role: "owner" }],
      thumbnail: null,
      lineage: null,
      publishedAt: iso,
    };
    expect(ReleaseManifest.safeParse(release).success).toBe(true);
    expect(ReleaseManifest.safeParse({ ...release, invites: [] }).success).toBe(false);
    expect(ReleaseManifest.safeParse({ ...release, creators: [{ displayName: "Alice", role: "owner", email: "a@b.c" }] }).success).toBe(false);
    expect(ReleaseManifest.safeParse({ ...release, visibility: "secret" }).success).toBe(false);

    const index = {
      schemaVersion: 1,
      kind: "world",
      worldId: "wld_1",
      title: "Island",
      description: "",
      ownerId: "usr_alice",
      createdAt: iso,
      defaultBranch: "main",
      branches: [{ branchId: "main", head: { revision: 9, revisionId: "rev_9" }, createdFrom: null }],
      lineage: { kind: "remix", source: { worldId: "wld_0", branchId: "main", revision: 3, revisionId: "rev_3", releaseId: "rel_0" }, createdBy: "usr_alice", createdAt: iso },
    };
    expect(WorldIndex.safeParse(index).success).toBe(true);

    const rev = {
      schemaVersion: 1,
      kind: "revision",
      worldId: "wld_1",
      branchId: "main",
      revisionId: "rev_9",
      revision: 9,
      parentRevisionId: "rev_8",
      operationIds: ["op_1", "op_2"],
      snapshots: { entities: [{ hash: H("1"), count: 12 }], environment: H("2"), rules: H("3") },
      terrain: { descriptor: H("4"), heights: H("5") },
      assets: [{ hash: H("6"), kind: "model", bytes: 1024, mime: "model/gltf-binary", dependsOn: [H("7")] }],
      generatorSeeds: { terrain: 42 },
      attribution: [],
      authorship: [{ userId: "usr_alice", displayName: "Alice", manualOperations: 3, agentOperations: 2 }],
      createdAt: iso,
      checksums: { "entities.json": H("1") },
    };
    expect(RevisionManifest.safeParse(rev).success).toBe(true);
    expect(RevisionManifest.safeParse({ ...rev, createdAt: "yesterday" }).success).toBe(false);
  });

  it("parses recursive lineage trees and room ticket claims", () => {
    const tree = {
      worldId: "wld_0",
      title: "Origin",
      creatorNames: ["Alice"],
      kind: "origin",
      children: [{ worldId: "wld_1", title: "Remix", creatorNames: ["Bob"], kind: "remix", children: [] }],
    };
    expect(LineageTreeNode.safeParse(tree).success).toBe(true);
    expect(LineageTreeNode.safeParse({ ...tree, children: [{ ...tree, kind: "clone" }] }).success).toBe(false);
    expect(RoomTicketClaims.safeParse({ sub: "usr_a", displayName: "A", worldId: "wld_1", branchId: "main", role: "builder", iat: 1, exp: 2, jti: "t1" }).success).toBe(true);
  });
});

describe("limits", () => {
  it("merges overrides and reads env", () => {
    expect(resolveLimits({ maxEntitiesPerWorld: 10 }).maxEntitiesPerWorld).toBe(10);
    expect(() => resolveLimits({ maxEntitiesPerWorld: -1 })).toThrow();
    expect(() => resolveLimits({ unknownLimit: 1 })).toThrow();
    const l = limitsFromEnv({
      BUILDPARTY_LIMIT_MAX_ENTITIES_PER_WORLD: "123",
      BUILDPARTY_LIMIT_WORLD_EXTENT: JSON.stringify({ min: [-10, -10, -10], max: [10, 10, 10] }),
    });
    expect(l.maxEntitiesPerWorld).toBe(123);
    expect(l.worldExtent.max).toEqual([10, 10, 10]);
    expect(l.maxProposalBytes).toBe(DEFAULT_LIMITS.maxProposalBytes);
    expect(() => limitsFromEnv({ BUILDPARTY_LIMIT_MAX_JOBS_PER_USER: "lots" })).toThrow();
  });
});

describe("JSON Schema export", () => {
  it("produces JSON Schemas for the key documents", () => {
    const all = protocolJsonSchemas();
    expect(Object.keys(all)).toContain("Proposal");
    const p = all.Proposal as { type?: string; properties?: Record<string, unknown>; additionalProperties?: unknown };
    expect(p.type).toBe("object");
    expect(p.properties).toHaveProperty("changes");
    expect(p.additionalProperties).toBe(false);
    expect(JSON.stringify(all.JobSubmitRequest)).toContain("prompt");
    expect(JobSubmitRequest).toBeDefined();
  });
});
