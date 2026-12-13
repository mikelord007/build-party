import { describe, expect, it } from "vitest";
import {
  type AttributedProposal,
  type PrefabResolver,
  AVATAR_OPTIONS,
  BranchMarker,
  CreateWorldRequest,
  DEFAULT_COLLISION,
  DEFAULT_MATERIAL,
  EditConflict,
  EditRejected,
  Entity,
  Environment,
  DEFAULT_ENVIRONMENT,
  DEFAULT_RULES,
  GameRules,
  PLAYER_COLOURS,
  ProfileUpdateRequest,
  RevisionManifest,
  RoomTicketClaims,
  RoomTicketResponse,
  SaveRecord,
  WorldSnapshot,
  applyProposal,
  applyProposalLogged,
  createOperationLog,
  createUndoStacks,
  detectConflicts,
  flightGrantFor,
  getEntityPath,
  invertOperations,
  isLakeFrozen,
  isPendingEntity,
  parseServerMessage,
  planUndo,
  prefabChildId,
  recordOperation,
  resolveEntityPath,
} from "../src/index.js";
import { alice, aliceAgent, bob, castleWorld, content, mustApply, propose } from "./fixtures.js";

const HASH = `sha256:${"a".repeat(64)}`;

const tower: PrefabResolver = (prefab) =>
  prefab === "watchtower"
    ? {
        type: "structure",
        name: "Watchtower",
        bounds: { min: [-2, 0, -2], max: [2, 10, 2] },
        material: DEFAULT_MATERIAL,
        assets: {},
        collision: DEFAULT_COLLISION,
        anchors: { top: { position: [0, 10, 0] } },
        tags: ["tower"],
        behaviours: [],
        children: [
          {
            key: "roof",
            parentKey: null,
            transform: { position: [0, 10, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            type: "structure",
            name: "Roof",
            bounds: { min: [-2.5, 0, -2.5], max: [2.5, 2, 2.5] },
            material: { ...DEFAULT_MATERIAL, baseColour: "#AA3311" },
            assets: {},
            collision: DEFAULT_COLLISION,
            anchors: {},
            tags: [],
            behaviours: [],
          },
          {
            key: "flag",
            parentKey: "roof",
            transform: { position: [0, 2, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            type: "marker",
            name: "Flag",
            bounds: { min: [-0.1, 0, -0.1], max: [0.1, 1, 0.1] },
            material: DEFAULT_MATERIAL,
            assets: {},
            collision: { shape: { kind: "none" }, mode: "solid", friction: 0.5 },
            anchors: {},
            tags: [],
            behaviours: [],
          },
        ],
      }
    : null;

describe("entity additions", () => {
  it("pending flag and kinematic collision are optional, settable and recognised", () => {
    const s0 = castleWorld();
    const ghost = content("ghost_1", { pending: true, collision: { ...DEFAULT_COLLISION, kinematic: true } });
    const a = mustApply(s0, propose(s0, alice, [{ op: "add", entity: ghost }]));
    expect(Entity.safeParse(a.state.entities.ghost_1).success).toBe(true);
    expect(isPendingEntity(a.state.entities.ghost_1!)).toBe(true);
    expect(isPendingEntity(content("x", { tags: ["ghost"] }))).toBe(true);
    expect(isPendingEntity(content("y"))).toBe(false);
    const b = mustApply(a.state, propose(a.state, alice, [{ op: "set", id: "ghost_1", field: "pending", value: null }]));
    expect(b.state.entities.ghost_1!.pending).toBeUndefined();
    const c = mustApply(b.state, propose(b.state, alice, [{ op: "set", id: "ghost_1", field: "collision.kinematic", value: false }]));
    expect(c.state.entities.ghost_1!.collision.kinematic).toBe(false);
    // Undo of the delete restores the pending flag.
    const d = mustApply(a.state, propose(a.state, alice, [{ op: "delete", id: "ghost_1" }]));
    const undo = invertOperations(d.state, [d.applied], { operationId: "op_undo_ghost" });
    const e = mustApply(d.state, { ...undo, actor: alice });
    expect(e.state.entities.ghost_1!.pending).toBe(true);
  });

  it("behaviour instance params and enabled are settable by key", () => {
    const s0 = castleWorld();
    const withB = content("mill", { behaviours: [{ key: "spin", ref: HASH, params: { speed: 2 }, enabled: true }] });
    const a = mustApply(s0, propose(s0, alice, [{ op: "add", entity: withB }]));
    expect(resolveEntityPath("behaviours.spin.enabled")?.group).toBe("behaviours");
    expect(resolveEntityPath("behaviours.spin.enabled.x")).toBeNull();
    const b = mustApply(
      a.state,
      propose(a.state, alice, [
        { op: "set", id: "mill", field: "behaviours.spin.enabled", value: false },
        { op: "set", id: "mill", field: "behaviours.spin.params.speed", value: 5 },
        { op: "set", id: "mill", field: "behaviours.spin.params.axis", value: [0, 1, 0] },
      ]),
    );
    const inst = b.state.entities.mill!.behaviours[0]!;
    expect(inst).toMatchObject({ enabled: false, params: { speed: 5, axis: [0, 1, 0] } });
    expect(getEntityPath(b.state.entities.mill, "behaviours.spin.params.speed")).toBe(5);
    // Whole params replace + remove one param.
    const c = mustApply(b.state, propose(b.state, alice, [{ op: "set", id: "mill", field: "behaviours.spin.params.axis", value: null }]));
    expect(c.state.entities.mill!.behaviours[0]!.params).toEqual({ speed: 5 });
    // Unknown instance key is a type error, not a crash.
    const bad = applyProposal(c.state, propose(c.state, alice, [{ op: "set", id: "mill", field: "behaviours.nope.enabled", value: true }]));
    expect(bad.ok).toBe(false);
    // Conflict on the same param by bob with a stale `before`.
    const conflict = detectConflicts(
      c.state,
      propose(c.state, bob, [{ op: "set", id: "mill", field: "behaviours.spin.params.speed", before: 2, value: 9 }]),
    );
    expect(conflict.status).toBe("conflict");
    // Undo restores old values.
    const undo = invertOperations(b.state, [b.applied], { operationId: "op_undo_beh" });
    const u = mustApply(b.state, { ...undo, actor: alice });
    expect(u.state.entities.mill!.behaviours[0]).toMatchObject({ enabled: true, params: { speed: 2 } });
  });
});

describe("environment and rules additions", () => {
  it("lakeFrozen accepts boolean | auto and resolves", () => {
    expect(Environment.safeParse({ ...DEFAULT_ENVIRONMENT, lakeFrozen: "auto" }).success).toBe(true);
    expect(Environment.safeParse({ ...DEFAULT_ENVIRONMENT, lakeFrozen: "yes" }).success).toBe(false);
    expect(isLakeFrozen(DEFAULT_ENVIRONMENT)).toBe(false);
    expect(isLakeFrozen({ ...DEFAULT_ENVIRONMENT, weather: { kind: "snow", intensity: 0.8 } })).toBe(true);
    expect(isLakeFrozen({ ...DEFAULT_ENVIRONMENT, weather: { kind: "snow", intensity: 0.8 }, lakeFrozen: false })).toBe(false);
    const s0 = castleWorld();
    const a = mustApply(s0, propose(s0, alice, [{ op: "env.set", field: "lakeFrozen", value: true }]));
    expect(a.state.environment.lakeFrozen).toBe(true);
  });

  it("per-player flight grants via flightGrants.<userId>", () => {
    expect(GameRules.safeParse({ ...DEFAULT_RULES, flightGrants: { usr_bob: true } }).success).toBe(true);
    const s0 = castleWorld();
    const a = mustApply(s0, propose(s0, alice, [{ op: "rules.set", field: "flightGrants.usr_bob", value: false }]));
    expect(flightGrantFor(a.state.rules, "usr_bob")).toBe(false);
    expect(flightGrantFor(a.state.rules, "usr_alice")).toBeNull();
    const b = mustApply(a.state, propose(a.state, alice, [{ op: "rules.set", field: "flightGrants.usr_bob", value: null }]));
    expect(b.state.rules.flightGrants).toBeUndefined();
    const undo = invertOperations(b.state, [b.applied], { operationId: "op_undo_grant" });
    const c = mustApply(b.state, { ...undo, actor: alice });
    expect(flightGrantFor(c.state.rules, "usr_bob")).toBe(false);
    expect(() => propose(s0, alice, [{ op: "rules.set", field: "flightGrants.usr_bob", value: "yes" }])).toThrow(/expected boolean/);
  });
});

describe("prefab trees", () => {
  it("expands root + children atomically with deterministic ids", () => {
    const s0 = castleWorld();
    const r = applyProposal(s0, propose(s0, alice, [{ op: "add", id: "tower_1", parent: null, prefab: "watchtower" }]), { prefabs: tower });
    if (!r.ok) throw new Error(JSON.stringify(r));
    const roof = prefabChildId("tower_1", "roof");
    const flag = prefabChildId("tower_1", "flag");
    expect(roof).toBe("tower_1-roof");
    expect(r.state.entities[roof]!.parent).toBe("tower_1");
    expect(r.state.entities[flag]!.parent).toBe(roof);
    expect(r.applied.records.map((x) => (x.op === "add" ? x.entity.id : x.op))).toEqual(["tower_1", roof, flag]);
    // Undo removes the whole tree.
    const undo = invertOperations(r.state, [r.applied], { operationId: "op_undo_tower" });
    const u = applyProposal(r.state, { ...undo, actor: alice }, { prefabs: tower });
    if (!u.ok) throw new Error(JSON.stringify(u));
    expect(Object.keys(u.state.entities).sort()).toEqual(["castle_01"]);
  });

  it("long root ids hash-shorten child ids to <= 64 chars", () => {
    const root = `t${"x".repeat(60)}`;
    const id = prefabChildId(root, "roof");
    expect(id.length).toBeLessThanOrEqual(64);
    expect(id.endsWith("-roof")).toBe(true);
    expect(prefabChildId(root, "roof")).toBe(id);
  });

  it("a colliding child id rejects the whole proposal", () => {
    const s0 = castleWorld();
    const a = mustApply(s0, propose(s0, alice, [{ op: "add", entity: content("tower_1-roof") }]));
    const r = applyProposal(a.state, propose(a.state, alice, [{ op: "add", id: "tower_1", parent: null, prefab: "watchtower" }]), { prefabs: tower });
    expect(r.ok).toBe(false);
    if (!r.ok && r.kind === "invalid") expect(r.errors[0]).toMatchObject({ code: "duplicateId", id: "tower_1-roof" });
  });
});

describe("group undo base revision", () => {
  it("another user's edit between a group's operations conflicts instead of being destroyed", () => {
    let s = castleWorld();
    let log = createOperationLog();
    let stacks = createUndoStacks();
    const run = (p: AttributedProposal) => {
      const r = applyProposalLogged(s, log, p);
      if (!r.ok) throw new Error(JSON.stringify(r));
      s = r.state;
      log = r.log;
      stacks = recordOperation(stacks, r.applied);
      return r.applied;
    };
    run(propose(s, aliceAgent, [{ op: "add", entity: content("tree_1", { type: "vegetation" }) }], { groupId: "grp_f", label: "Forest" }));
    // Bob recolours the tree the group just added, BETWEEN the group's two operations.
    run(propose(s, bob, [{ op: "set", id: "tree_1", field: "material.baseColour", value: "#00FF00" }]));
    run(propose(s, aliceAgent, [{ op: "add", entity: content("tree_2", { type: "vegetation" }) }], { groupId: "grp_f", label: "Forest" }));
    const plan = planUndo(stacks, "usr_alice", s, log, "op_undo_forest");
    if (!plan.ok) throw new Error("expected plan");
    const report = detectConflicts(s, { ...plan.proposal, actor: alice });
    expect(report.status).toBe("conflict");
    const deleteTree1 = report.changes.find((c) => c.class === "conflict:value" && c.id === "tree_1");
    expect(deleteTree1).toMatchObject({ currentAuthor: { userId: "usr_bob" } });
    const applied = applyProposal(s, { ...plan.proposal, actor: alice });
    expect(applied.ok).toBe(false);
    expect(s.entities.tree_1!.material.baseColour).toBe("#00FF00");
  });

  it("group undo without interference still applies cleanly", () => {
    let s = castleWorld();
    let log = createOperationLog();
    let stacks = createUndoStacks();
    const run = (p: AttributedProposal) => {
      const r = applyProposalLogged(s, log, p);
      if (!r.ok) throw new Error(JSON.stringify(r));
      s = r.state;
      log = r.log;
      stacks = recordOperation(stacks, r.applied);
    };
    run(propose(s, aliceAgent, [{ op: "add", entity: content("tree_1") }], { groupId: "grp_g", label: "Forest" }));
    run(propose(s, bob, [{ op: "set", id: "castle_01", field: "name", value: "Bob's castle" }]));
    run(propose(s, aliceAgent, [{ op: "set", id: "tree_1", field: "name", value: "Oak" }], { groupId: "grp_g", label: "Forest" }));
    const plan = planUndo(stacks, "usr_alice", s, log, "op_undo_g");
    if (!plan.ok) throw new Error("expected plan");
    run({ ...plan.proposal, actor: alice });
    expect(s.entities.tree_1).toBeUndefined();
    expect(s.entities.castle_01!.name).toBe("Bob's castle");
  });
});

describe("api / message / storage schemas", () => {
  it("exports player colours, avatar lists and DTOs", () => {
    expect(PLAYER_COLOURS).toHaveLength(8);
    expect(AVATAR_OPTIONS.body[0]).toBe("bean");
    expect(ProfileUpdateRequest.safeParse({ avatarColour: "#F04C12" }).success).toBe(true);
    expect(ProfileUpdateRequest.safeParse({ avatarColour: "#123456" }).success).toBe(false);
    expect(ProfileUpdateRequest.safeParse({}).success).toBe(false);
    expect(CreateWorldRequest.safeParse({ title: "T", prompt: "a castle island", startEmpty: true }).success).toBe(true);
  });

  it("ticket claims accept the optional server fields", () => {
    const base = { sub: "usr_a", displayName: "A", worldId: "wld_1", branchId: "main", role: "builder", iat: 1, exp: 2, jti: "tkt_1" };
    expect(RoomTicketClaims.safeParse(base).success).toBe(true);
    expect(
      RoomTicketClaims.safeParse({ ...base, sid: "ses_1", target: { kind: "release", releaseId: "rel_1" }, avatarColour: "#F04C12", avatar: { body: "bean", hat: "none", face: "dots" } })
        .success,
    ).toBe(true);
    expect(
      RoomTicketResponse.safeParse({
        ticket: "v1.a.b",
        expiresAt: new Date(0).toISOString(),
        worldId: "wld_1",
        branchId: "main",
        role: "player",
        target: { kind: "draft" },
        reservation: { name: "world", sessionId: "s1", roomId: "r1", processId: "p1", extra: 1 },
      }).success,
    ).toBe(true);
  });

  it("save records and branch markers", () => {
    const checkpoint = {
      schemaVersion: 1,
      kind: "checkpoint",
      checkpointId: "chk_1",
      worldId: "wld_1",
      branchId: "main",
      revision: 3,
      revisionId: "rev_3",
      name: "Before the flood",
      createdBy: "usr_a",
      createdVia: "manual",
      createdAt: new Date(0).toISOString(),
    };
    const save = {
      schemaVersion: 1,
      kind: "save",
      checkpoint,
      manifestHash: HASH,
      provider: { provider: "local", diskId: "local-0123456789abcdef", branch: null, checkpointName: "chk_1", createdAt: new Date(0).toISOString(), timings: { totalMs: 3, steps: [{ step: "copy", ms: 3, ok: true }] } },
    };
    expect(SaveRecord.safeParse(save).success).toBe(true);
    expect(SaveRecord.safeParse({ ...save, extra: 1 }).success).toBe(false);
    const marker = { schemaVersion: 1, kind: "branch", branch: "b1", fromCheckpoint: "chk_1", fromBranch: null, revisionId: "rev_3", manifestHash: HASH, createdAt: new Date(0).toISOString() };
    expect(BranchMarker.safeParse(marker).success).toBe(true);
  });

  it("manifest meta, new server messages and optional conflict people", () => {
    const shape = RevisionManifest.shape.snapshots;
    expect(shape.safeParse({ entities: [], environment: HASH, rules: HASH, meta: HASH }).success).toBe(true);
    expect(parseServerMessage("role.update", { role: "spectator" }).ok).toBe(true);
    expect(parseServerMessage("server.notice", { code: "leaseLost", message: "x", reconnectAfterMs: 500 }).ok).toBe(true);
    expect(EditRejected.safeParse({ operationId: "op_1", errors: [], code: "reserved", reservedBy: { userId: "usr_b", reservationId: "res_1", expiresAt: 5 } }).success).toBe(true);
    expect(
      EditConflict.safeParse({
        operationId: "op_1",
        report: { status: "conflict", baseRevision: 1, currentRevision: 2, changes: [], reads: [] },
        choices: ["keepMine"],
        people: { usr_a: { displayName: "A", colour: "#F04C12" } },
      }).success,
    ).toBe(true);
    const s = castleWorld();
    expect(WorldSnapshot.safeParse({ revision: s.revision, revisionId: null, manifestHash: null, state: s, terrainHeights: null, assets: [] }).success).toBe(true);
  });
});

describe("applyProposal: deleted targets", () => {
  it("returns conflict:deleted (not invalid) for a target deleted after the base revision", () => {
    let s0 = castleWorld();
    s0 = mustApply(s0, propose(s0, alice, [{ op: "add", entity: content("castle_02", { name: "Castle", transform: { position: [40, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }) }])).state;
    const del = mustApply(s0, propose(s0, alice, [{ op: "delete", id: "castle_01" }]));
    const rec = del.applied.records[0]!;
    const lookupDeleted = (id: string) => (rec.op === "delete" ? rec.entities.find((e) => e.id === id) : undefined);
    const stale = propose(s0, bob, [{ op: "set", id: "castle_01", field: "material.wallColour", value: "#FF0000" }]);
    const r = applyProposal(del.state, stale, { lookupDeleted });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe("conflict");
    if (r.kind !== "conflict") return;
    expect(r.report.changes[0]).toMatchObject({ class: "conflict:deleted", reason: "targetMissing", retargetCandidates: ["castle_02"] });
    // A reference to an id that never existed stays a validation error.
    const bogus = applyProposal(del.state, propose(del.state, bob, [{ op: "set", id: "ghost_99", field: "name", value: "x" }]), { lookupDeleted });
    expect(bogus.ok === false && bogus.kind).toBe("invalid");
  });
});
