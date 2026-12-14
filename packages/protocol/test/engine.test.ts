import { describe, expect, it } from "vitest";
import {
  type AttributedProposal,
  type PrefabResolver,
  type WorldState,
  AppliedOperation,
  DEFAULT_LIMITS,
  DEFAULT_MATERIAL,
  Proposal,
  WorldState as WorldStateSchema,
  appendOperation,
  applyProposal,
  applyProposalLogged,
  childrenOf,
  createOperationLog,
  createUndoStacks,
  createWorldState,
  descendantsOf,
  detectConflicts,
  entitiesInAABB,
  entitiesWithinRadius,
  findByName,
  findByTag,
  findByType,
  getLoggedOperation,
  invertOperation,
  jsonEqual,
  planRedo,
  planUndo,
  quatFromYawDeg,
  recordOperation,
  resolveAnchor,
  validateProposal,
  worldBounds,
  worldTransform,
} from "../src/index.js";
import { EXAMPLE_PROPOSAL, alice, aliceAgent, bob, castleContent, castleWorld, content, mustApply, opId, propose } from "./fixtures.js";

const drawbridge: PrefabResolver = (prefab, params) =>
  prefab === "drawbridge"
    ? {
        type: "structure",
        name: "Drawbridge",
        bounds: { min: [-2, 0, 0], max: [2, 0.5, 6] },
        material: { ...DEFAULT_MATERIAL, baseColour: "#6B4A2B" },
        assets: { prefab: { id: prefab, params } },
        collision: { shape: { kind: "box" }, mode: "solid", friction: 0.8 },
        anchors: {},
        tags: ["bridge"],
        behaviours: [],
      }
    : null;

describe("applyProposal basics", () => {
  it("applies the example proposal atomically with prefab-at-anchor placement", () => {
    const s0 = castleWorld();
    const p: AttributedProposal = { ...Proposal.parse(EXAMPLE_PROPOSAL), actor: aliceAgent };
    expect(detectConflicts(s0, p).status).toBe("clean");
    const r = applyProposal(s0, p, { prefabs: drawbridge, timestamp: 1000 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const castle = r.state.entities.castle_01!;
    expect(castle.material.wallColour).toBe("#B64A36");
    expect(castle.version).toBe(2);
    expect(castle.fieldVersions.material).toBe(2);
    expect(castle.fieldVersions.transform).toBe(1);
    expect(castle.lastEdits.material.operationId).toBe("op_demo_042");
    expect(castle.lastEdits.material.jobId).toBe("job_a1");
    const bridge = r.state.entities.bridge_09!;
    expect(bridge.parent).toBe("castle_01");
    expect(bridge.transform.position).toEqual([0, 0, 6]);
    expect(bridge.name).toBe("Drawbridge");
    expect(bridge.assets.prefab?.id).toBe("drawbridge");
    expect(bridge.author).toEqual({ userId: "usr_alice", via: "agent", jobId: "job_a1" });
    expect(r.state.revision).toBe(42);
    expect(r.applied.revision).toBe(42);
    expect(r.applied.timestamp).toBe(1000);
    expect(AppliedOperation.safeParse(r.applied).success).toBe(true);
    expect(WorldStateSchema.safeParse(r.state).success).toBe(true);
    // world-space placement: castle at (10,2,-20) yawed 90deg -> entrance (local +Z 6) is at world +X 6.
    const entrance = resolveAnchor(r.state, "castle_01", "entrance")!;
    expect(entrance.position[0]).toBeCloseTo(16);
    expect(entrance.position[2]).toBeCloseTo(-20);
    const bt = worldTransform(r.state, "bridge_09");
    expect(bt.position[0]).toBeCloseTo(16);
    expect(bt.position[1]).toBeCloseTo(2);
  });

  it("never mutates the input state and shares untouched entities", () => {
    let s = castleWorld();
    s = mustApply(s, propose(s, alice, [{ op: "add", entity: content("rock_1") }])).state;
    const snapshot = JSON.stringify(s);
    const r = mustApply(s, propose(s, bob, [{ op: "set", id: "castle_01", field: "name", value: "Keep" }]));
    expect(JSON.stringify(s)).toBe(snapshot);
    expect(r.state.entities.rock_1).toBe(s.entities.rock_1);
    expect(r.state.entities.castle_01).not.toBe(s.entities.castle_01);
    expect(r.state.environment).toBe(s.environment);
  });

  it("is all-or-nothing", () => {
    const s = castleWorld();
    const r = applyProposal(
      s,
      propose(s, alice, [
        { op: "set", id: "castle_01", field: "name", value: "Keep" },
        { op: "set", id: "ghost", field: "name", value: "Boo" },
      ]),
    );
    expect(r.ok).toBe(false);
    if (!r.ok && r.kind === "invalid") expect(r.errors).toEqual([{ code: "missingReference", changeIndex: 1, kind: "entity", ref: "ghost" }]);
    expect(s.entities.castle_01!.name).toBe("Castle");
  });

  it("sets and removes optional members with null", () => {
    let s = castleWorld();
    s = mustApply(s, propose(s, alice, [{ op: "set", id: "castle_01", field: "material.roofColour", value: null }])).state;
    expect("roofColour" in s.entities.castle_01!.material).toBe(false);
    s = mustApply(s, propose(s, alice, [{ op: "set", id: "castle_01", field: "anchors.flag", value: { position: [0, 15, 0] } }])).state;
    expect(s.entities.castle_01!.anchors.flag).toEqual({ position: [0, 15, 0] });
    expect(s.entities.castle_01!.fieldVersions.anchors).toBe(2);
  });

  it("updates environment, rules and terrain edit lists", () => {
    let s = castleWorld();
    const r = mustApply(
      s,
      propose(s, alice, [
        { op: "env.set", field: "weather", value: { kind: "snow", intensity: 0.7 } },
        { op: "rules.set", field: "mode", value: "treasureHunt" },
        { op: "terrain.edit", edit: { kind: "raise", region: { shape: "circle", centre: [0, 0], radius: 8 }, strength: 2, falloff: 2 } },
      ]),
    );
    s = r.state;
    expect(s.environment.weather.kind).toBe("snow");
    expect(s.rules.mode).toBe("treasureHunt");
    expect(s.terrain.edits).toHaveLength(1);
    expect(s.terrain.edits[0]!.seq).toBe(0);
    expect(s.stamps.environment.weather?.userId).toBe("usr_alice");
  });

  it("supports move with keepWorldTransform", () => {
    let s = castleWorld();
    s = mustApply(s, propose(s, alice, [{ op: "add", entity: content("flag_1", { transform: { position: [10, 14, -20], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }) }])).state;
    s = mustApply(s, propose(s, alice, [{ op: "move", id: "flag_1", parent: "castle_01", keepWorldTransform: true }])).state;
    const wt = worldTransform(s, "flag_1");
    expect(wt.position[0]).toBeCloseTo(10);
    expect(wt.position[1]).toBeCloseTo(14);
    expect(wt.position[2]).toBeCloseTo(-20);
    expect(s.entities.flag_1!.transform.position[1]).toBeCloseTo(12);
  });
});

describe("validateProposal", () => {
  it("reports missing references, duplicates, anchors and prefabs", () => {
    const s = castleWorld();
    const p = propose(s, alice, [
      { op: "add", entity: castleContent() },
      { op: "add", entity: content("hut", { parent: "nowhere" }) },
      { op: "add", id: "b1", parent: "castle_01", prefab: "drawbridge", anchor: "backdoor" },
      { op: "add", id: "b2", parent: "castle_01", prefab: "unicorn" },
      { op: "behaviour.detach", id: "castle_01", key: "spin" },
      { op: "terrain.revert", editId: "nope" },
    ]);
    const r = validateProposal(s, p, DEFAULT_LIMITS, { prefabs: drawbridge });
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.code)).toEqual(["duplicateId", "missingReference", "missingReference", "missingReference", "missingReference", "missingReference"]);
    expect(r.errors.filter((e) => e.code === "missingReference").map((e) => (e as { kind: string }).kind)).toEqual([
      "parent",
      "anchor",
      "prefab",
      "behaviour",
      "terrainEdit",
    ]);
  });

  it("detects parent cycles and children without cascade", () => {
    let s = castleWorld();
    s = mustApply(s, propose(s, alice, [{ op: "add", entity: content("tower", { parent: "castle_01" }) }, { op: "add", entity: content("flag", { parent: "tower" }) }])).state;
    const cyc = validateProposal(s, propose(s, alice, [{ op: "move", id: "castle_01", parent: "flag" }]));
    expect(cyc.errors).toEqual([{ code: "parentCycle", changeIndex: 0, id: "castle_01", parent: "flag" }]);
    const del = validateProposal(s, propose(s, alice, [{ op: "delete", id: "castle_01" }]));
    expect(del.errors).toEqual([{ code: "hasChildren", changeIndex: 0, id: "castle_01", children: ["tower"] }]);
    const ok = applyProposal(s, propose(s, alice, [{ op: "delete", id: "castle_01", cascade: true }]));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(Object.keys(ok.state.entities)).toEqual([]);
      const rec = ok.applied.records[0]!;
      expect(rec.op === "delete" && rec.entities.map((e) => e.id)).toEqual(["castle_01", "tower", "flag"]);
    }
  });

  it("rejects non-whitelisted paths and type mismatches even when unparsed", () => {
    const s = castleWorld();
    const raw = {
      schemaVersion: 1,
      operationId: "op_raw",
      worldId: "island",
      branchId: "main",
      baseRevision: 41,
      reads: [],
      changes: [
        { op: "set", id: "castle_01", field: "version", value: 99 },
        { op: "set", id: "castle_01", field: "material.wallColour", value: "crimson" },
        { op: "env.set", field: "nonsense", value: 1 },
      ],
      actor: alice,
    } as unknown as AttributedProposal;
    const r = validateProposal(s, raw);
    expect(r.errors.map((e) => e.code)).toEqual(["pathNotSettable", "typeMismatch", "pathNotSettable"]);
  });

  it("enforces world extent and budgets", () => {
    const s = castleWorld();
    const far = validateProposal(s, propose(s, alice, [{ op: "set", id: "castle_01", field: "transform.position", value: [5000, 0, 0] }]));
    expect(far.errors[0]?.code).toBe("outOfBounds");
    const tight = { ...DEFAULT_LIMITS, maxEntitiesPerWorld: 2, maxChangesPerProposal: 2, maxInstancesPerBatch: 1, maxProposalBytes: 100_000 };
    const many = propose(s, alice, [
      { op: "add", entity: content("t1", { assets: { instancing: { batch: "trees" } } }) },
      { op: "add", entity: content("t2", { assets: { instancing: { batch: "trees" } } }) },
      { op: "add", entity: content("t3") },
    ]);
    const codes = validateProposal(s, many, tight).errors.map((e) => (e.code === "budgetExceeded" ? e.budget : e.code));
    expect(codes).toEqual(["changes", "entities", "instances"]);
    const big = propose(s, alice, [{ op: "set", id: "castle_01", field: "name", value: "x".repeat(80) }], { label: "y".repeat(140) });
    const bytes = validateProposal(s, big, { ...DEFAULT_LIMITS, maxProposalBytes: 200 });
    expect(bytes.errors.some((e) => e.code === "budgetExceeded" && e.budget === "payloadBytes")).toBe(true);
    const deep = validateProposal(s, propose(s, alice, [{ op: "add", entity: content("c", { parent: "castle_01" }) }]), { ...DEFAULT_LIMITS, maxHierarchyDepth: 1 });
    expect(deep.errors[0]).toMatchObject({ code: "budgetExceeded", budget: "hierarchyDepth" });
  });

  it("rejects wrong world and future base revisions", () => {
    const s = castleWorld();
    const p = { ...propose(s, alice, [{ op: "set", id: "castle_01", field: "name", value: "A" }]), worldId: "other", baseRevision: 99 };
    expect(validateProposal(s, p).errors.map((e) => e.code)).toEqual(["wrongWorld", "futureBaseRevision"]);
  });
});

describe("detectConflicts", () => {
  it("castle red + double height: different field groups are rebasable and both survive", () => {
    const s0 = castleWorld();
    const red = propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.wallColour", before: "#A99F90", value: "#B64A36" }]);
    const tall = propose(s0, bob, [{ op: "set", id: "castle_01", field: "transform.scale", before: [1, 1, 1], value: [1, 2, 1] }]);
    const s1 = mustApply(s0, red).state;
    const report = detectConflicts(s1, tall);
    expect(report.status).toBe("rebasable");
    expect(report.changes[0]).toMatchObject({ class: "rebasable", interveningGroups: ["material"] });
    const r = mustApply(s1, tall);
    expect(r.applied.rebased).toBe(true);
    const c = r.state.entities.castle_01!;
    expect(c.material.wallColour).toBe("#B64A36");
    expect(c.transform.scale).toEqual([1, 2, 1]);
  });

  it("two different colours: conflict:value with both values and both authors", () => {
    const s0 = castleWorld();
    const red = propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.wallColour", before: "#A99F90", value: "#B64A36" }]);
    const green = propose(s0, bob, [{ op: "set", id: "castle_01", field: "material.wallColour", before: "#a99f90", value: "#2E8B57" }]);
    const s1 = mustApply(s0, red).state;
    const report = detectConflicts(s1, green);
    expect(report.status).toBe("conflict");
    const a = report.changes[0]!;
    expect(a.class).toBe("conflict:value");
    if (a.class === "conflict:value") {
      expect(a.reason).toBe("valueChanged");
      expect(a.base).toBe("#a99f90");
      expect(a.current).toBe("#B64A36");
      expect(a.proposed).toBe("#2E8B57");
      expect(a.currentAuthor?.userId).toBe("usr_alice");
      expect(a.proposedBy?.userId).toBe("usr_bob");
    }
    const r = applyProposal(s1, green);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("conflict");
  });

  it("same field without `before` conflicts when someone else changed the group since base", () => {
    const s0 = castleWorld();
    const s1 = mustApply(s0, propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.roofColour", value: "#111111" }])).state;
    const report = detectConflicts(s1, propose(s0, bob, [{ op: "set", id: "castle_01", field: "material.roofColour", value: "#222222" }]));
    expect(report.changes[0]).toMatchObject({ class: "conflict:value", reason: "modifiedSinceBase", current: "#111111" });
    // ...but the same user's own earlier edit never counts as intervening.
    const own = detectConflicts(s1, propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.roofColour", value: "#333333" }]));
    expect(own.status).toBe("clean");
  });

  it("a person never conflicts with themselves: stale `before` from their own in-flight move is last-write-wins", () => {
    const s0 = castleWorld();
    const t0 = s0.entities.castle_01!.transform;
    const at = (x: number) => ({ ...t0, position: [x, t0.position[1], t0.position[2]] as [number, number, number] });
    // Both moves captured `before` from s0 (the second was proposed before the first was acknowledged).
    const first = propose(s0, alice, [{ op: "move", id: "castle_01", transform: at(5), before: { parent: null, transform: t0 } }]);
    const second = propose(s0, alice, [{ op: "move", id: "castle_01", transform: at(9), before: { parent: null, transform: t0 } }]);
    const a1 = mustApply(s0, first);
    expect(detectConflicts(a1.state, second).status).toBe("clean");
    const a2 = mustApply(a1.state, second);
    expect(a2.state.entities.castle_01!.transform.position[0]).toBe(9);
    // Undo stays step by step: the second op's inverse restores the first op's value, not s0's.
    const rec = a2.applied.records[0]!;
    expect(rec.op === "move" && rec.before.transform.position[0]).toBe(5);
    // The same stale move from someone else is still a real conflict.
    const theirs = propose(s0, bob, [{ op: "move", id: "castle_01", transform: at(9), before: { parent: null, transform: t0 } }]);
    expect(detectConflicts(a1.state, theirs).changes[0]).toMatchObject({ class: "conflict:value", currentAuthor: { userId: "usr_alice" } });
    // Same for a stale colour `before`.
    const red = mustApply(s0, propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.wallColour", before: "#A99F90", value: "#B64A36" }]));
    expect(detectConflicts(red.state, propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.wallColour", before: "#A99F90", value: "#2E8B57" }])).status).toBe("clean");
  });

  it("a person's own agent job never conflicts with their manual edits (or vice versa); other people's still do", () => {
    const s0 = castleWorld();
    const t0 = s0.entities.castle_01!.transform;
    const scaled = (k: number) => ({ ...t0, scale: [k, k, k] as [number, number, number] });
    const v0 = s0.entities.castle_01!.fieldVersions.transform;
    // Alice nudges by hand while her agent (planned on s0) resizes: stale `before` + stale read.
    const manual = mustApply(s0, propose(s0, alice, [{ op: "move", id: "castle_01", transform: scaled(1.2), before: { parent: null, transform: t0 } }]));
    const agentEdit = propose(s0, aliceAgent, [{ op: "move", id: "castle_01", transform: scaled(2), before: { parent: null, transform: t0 } }], { reads: [{ id: "castle_01", field: "transform", version: v0 }] });
    // Applies (clean or merged as rebasable), never a conflict.
    expect(detectConflicts(manual.state, agentEdit).status).not.toBe("conflict");
    expect(mustApply(manual.state, agentEdit).state.entities.castle_01!.transform.scale).toEqual([2, 2, 2]);
    // ...and the other way round (her manual edit after her agent's commit), without `before`.
    const viaAgent = mustApply(s0, propose(s0, aliceAgent, [{ op: "set", id: "castle_01", field: "material.roofColour", value: "#111111" }]));
    expect(detectConflicts(viaAgent.state, propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.roofColour", value: "#222222" }])).status).not.toBe("conflict");
    // Bob's agent with the same stale view is a real conflict:value.
    const bobAgent = { userId: "usr_bob", role: "builder" as const, via: "agent" as const, jobId: "job_b1" };
    const theirs = propose(s0, bobAgent, [{ op: "move", id: "castle_01", transform: scaled(2), before: { parent: null, transform: t0 } }]);
    expect(detectConflicts(manual.state, theirs).changes[0]).toMatchObject({ class: "conflict:value", currentAuthor: { userId: "usr_alice" } });
  });

  it("deleted target: conflict:deleted with retarget candidates", () => {
    let s0 = castleWorld();
    s0 = mustApply(s0, propose(s0, alice, [{ op: "add", entity: content("castle_02", { name: "Castle", transform: { position: [40, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }) }])).state;
    const deleteOp = mustApply(s0, propose(s0, alice, [{ op: "delete", id: "castle_01" }]));
    const s1 = deleteOp.state;
    const removed = deleteOp.applied.records[0]!;
    const lookupDeleted = (id: string) => (removed.op === "delete" ? removed.entities.find((e) => e.id === id) : undefined);
    const stale = propose(s0, bob, [{ op: "set", id: "castle_01", field: "material.wallColour", value: "#FF0000" }]);
    const report = detectConflicts(s1, stale, { lookupDeleted });
    expect(report.status).toBe("conflict");
    expect(report.changes[0]).toMatchObject({ class: "conflict:deleted", reason: "targetMissing", id: "castle_01", retargetCandidates: ["castle_02"] });
    const bridge = propose(s0, bob, [{ op: "add", id: "b", parent: "castle_01", prefab: "drawbridge", anchor: "entrance" }]);
    expect(detectConflicts(s1, bridge).changes[0]).toMatchObject({ class: "conflict:deleted", reason: "parentMissing" });
  });

  it("stale field reads conflict; matching reads are clean", () => {
    const s0 = castleWorld();
    const s1 = mustApply(s0, propose(s0, alice, [{ op: "set", id: "castle_01", field: "anchors.entrance", value: { position: [0, 0, 7] } }])).state;
    const ok = detectConflicts(s1, propose(s1, bob, [{ op: "set", id: "castle_01", field: "name", value: "Keep" }], { reads: [{ id: "castle_01", field: "entrance", version: 2 }] }));
    expect(ok.status).toBe("clean");
    const stale = detectConflicts(s1, propose(s0, bob, [{ op: "set", id: "castle_01", field: "name", value: "Keep" }], { reads: [{ id: "castle_01", field: "entrance", version: 1 }] }));
    expect(stale.reads[0]).toMatchObject({ class: "conflict:value", reason: "staleRead", base: 1, current: 2 });
  });

  it("spatial reads conflict when new things appear in the region or terrain changes there", () => {
    const s0 = castleWorld();
    const region = { min: [50, -5, 50], max: [60, 20, 60] } as const;
    const p = propose(s0, bob, [{ op: "add", entity: content("hut", { transform: { position: [55, 0, 55], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }) }], {
      reads: [{ region: { min: [...region.min], max: [...region.max] } }],
    });
    expect(detectConflicts(s0, p).status).toBe("clean");
    const s1 = mustApply(s0, propose(s0, alice, [{ op: "add", entity: content("tent", { transform: { position: [52, 0, 52], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }) }])).state;
    expect(detectConflicts(s1, p).reads[0]).toMatchObject({ class: "conflict:spatial", occupants: ["tent"], terrainEdits: [] });
    const s2 = mustApply(s0, propose(s0, alice, [{ op: "terrain.edit", edit: { kind: "lower", region: { shape: "circle", centre: [58, 58], radius: 4 }, strength: 1, falloff: 1 } }])).state;
    const t = detectConflicts(s2, p).reads[0]!;
    expect(t.class).toBe("conflict:spatial");
    if (t.class === "conflict:spatial") expect(t.terrainEdits).toHaveLength(1);
    expect(applyProposal(s2, p).ok).toBe(false);
  });

  it("classifies environment edits", () => {
    const s0 = castleWorld();
    const s1 = mustApply(s0, propose(s0, alice, [{ op: "env.set", field: "fog.colour", value: "#777777" }])).state;
    expect(detectConflicts(s1, propose(s0, bob, [{ op: "env.set", field: "fog", value: { colour: "#000000", near: 1, far: 2 } }])).status).toBe("conflict");
    expect(detectConflicts(s1, propose(s0, bob, [{ op: "env.set", field: "timeOfDay", value: 18 }])).status).toBe("clean");
    expect(detectConflicts(s1, propose(s0, bob, [{ op: "env.set", field: "fog.colour", before: "#777777", value: "#000000" }])).status).toBe("clean");
  });
});

describe("operation log idempotency", () => {
  it("returns the original result for a duplicate operationId", () => {
    const s0 = castleWorld();
    let log = createOperationLog();
    const p = propose(s0, alice, [{ op: "set", id: "castle_01", field: "name", value: "Keep" }]);
    const first = applyProposalLogged(s0, log, p);
    expect(first.ok && !first.duplicate).toBe(true);
    if (!first.ok) return;
    log = first.log;
    const again = applyProposalLogged(first.state, log, p);
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.duplicate).toBe(true);
      expect(again.applied).toBe(first.applied);
      expect(again.state).toBe(first.state);
      expect(again.state.revision).toBe(first.state.revision);
    }
    expect(getLoggedOperation(log, p.operationId)).toBe(first.applied);
  });

  it("bounds the log size", () => {
    let log = createOperationLog(2);
    const s = castleWorld();
    for (let i = 0; i < 3; i++) {
      const r = mustApply(s, propose(s, alice, [{ op: "set", id: "castle_01", field: "name", value: `N${i}` }]));
      log = appendOperation(log, r.applied);
    }
    expect(log.order).toHaveLength(2);
    expect(Object.keys(log.byId)).toHaveLength(2);
  });
});

describe("undo / redo", () => {
  const roundTrip = (changes: unknown[], setup?: (s: WorldState) => WorldState) => {
    let s0 = castleWorld();
    if (setup) s0 = setup(s0);
    const r = mustApply(s0, propose(s0, alice, changes, { label: "Test op" }));
    const inv = invertOperation(r.state, r.applied, { operationId: opId("op_undo") });
    const u = mustApply(r.state, { ...inv, actor: alice });
    return { s0, s1: r.state, s2: u.state, applied: r.applied, undo: u.applied };
  };
  const content0 = (s: WorldState) => JSON.stringify(Object.fromEntries(Object.entries(s.entities).map(([k, e]) => [k, { ...e, version: 0, updatedAt: 0, fieldVersions: 0, lastEdits: 0 }])));

  it.each([
    ["set", [{ op: "set", id: "castle_01", field: "material.wallColour", value: "#B64A36" }]],
    ["set removal", [{ op: "set", id: "castle_01", field: "material.roofColour", value: null }]],
    ["add", [{ op: "add", entity: content("hut") }, { op: "add", entity: content("door", { parent: "hut" }) }]],
    ["delete cascade", [{ op: "delete", id: "castle_01", cascade: true }]],
    ["move", [{ op: "move", id: "castle_01", transform: { position: [1, 2, 3], rotation: quatFromYawDeg(45), scale: [2, 2, 2] } }]],
    ["behaviours", [{ op: "behaviour.attach", id: "castle_01", behaviour: { key: "glow", ref: `sha256:${"a".repeat(64)}`, params: {}, enabled: true } }]],
  ])("round-trips %s", (_name, changes) => {
    const { s0, s1, s2 } = roundTrip(changes);
    expect(content0(s1)).not.toBe(content0(s0));
    expect(content0(s2)).toBe(content0(s0));
  });

  it("round-trips environment, rules and terrain edits", () => {
    const { s0, s2 } = roundTrip([
      { op: "env.set", field: "timeOfDay", value: 21 },
      { op: "rules.set", field: "laps", value: 3 },
      { op: "terrain.edit", edit: { kind: "smooth", region: { shape: "circle", centre: [0, 0], radius: 5 }, strength: 0.5, falloff: 1 } },
    ]);
    expect(jsonEqual(s2.environment, s0.environment)).toBe(true);
    expect(jsonEqual(s2.rules, s0.rules)).toBe(true);
    expect(s2.terrain.edits).toEqual([]);
  });

  it("undo of delete restores original authorship and keeps versions monotonic", () => {
    const { s0, s2 } = roundTrip([{ op: "delete", id: "castle_01" }]);
    const before = s0.entities.castle_01!;
    const after = s2.entities.castle_01!;
    expect(after.author).toEqual(before.author);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.version).toBeGreaterThan(before.version);
    for (const g of Object.keys(before.fieldVersions) as (keyof typeof before.fieldVersions)[]) {
      expect(after.fieldVersions[g]).toBeGreaterThan(before.fieldVersions[g]);
    }
  });

  it("undo preserves another user's later change to a different field", () => {
    const s0 = castleWorld();
    const a = mustApply(s0, propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.wallColour", value: "#B64A36" }]));
    const b = mustApply(a.state, propose(a.state, bob, [{ op: "set", id: "castle_01", field: "transform.scale", value: [1, 2, 1] }]));
    const inv = invertOperation(b.state, a.applied, { operationId: "op_undo_a" });
    expect(inv.compensates).toEqual({ kind: "undo", operationIds: [a.applied.operationId] });
    const report = detectConflicts(b.state, { ...inv, actor: alice });
    expect(report.status).toBe("rebasable");
    const u = mustApply(b.state, { ...inv, actor: alice });
    expect(u.state.entities.castle_01!.material.wallColour).toBe("#A99F90");
    expect(u.state.entities.castle_01!.transform.scale).toEqual([1, 2, 1]);
  });

  it("undo surfaces a conflict when someone later changed the same field", () => {
    const s0 = castleWorld();
    const a = mustApply(s0, propose(s0, alice, [{ op: "set", id: "castle_01", field: "material.wallColour", value: "#B64A36" }]));
    const b = mustApply(a.state, propose(a.state, bob, [{ op: "set", id: "castle_01", field: "material.wallColour", value: "#2E8B57" }]));
    const inv = invertOperation(b.state, a.applied, { operationId: "op_undo_a2" });
    const r = applyProposal(b.state, { ...inv, actor: alice });
    expect(r.ok).toBe(false);
    if (!r.ok && r.kind === "conflict") {
      expect(r.report.changes[0]).toMatchObject({ class: "conflict:value", base: "#B64A36", current: "#2E8B57", proposed: "#A99F90" });
      const c = r.report.changes[0]!;
      if (c.class === "conflict:value") expect(c.currentAuthor?.userId).toBe("usr_bob");
    }
  });

  it("undo of an add conflicts if someone else modified or built onto the added entity", () => {
    const s0 = castleWorld();
    const a = mustApply(s0, propose(s0, alice, [{ op: "add", entity: content("hut") }]));
    const b = mustApply(a.state, propose(a.state, bob, [{ op: "set", id: "hut", field: "name", value: "Bob's hut" }]));
    const inv = invertOperation(b.state, a.applied, { operationId: "op_undo_add" });
    expect(detectConflicts(b.state, { ...inv, actor: alice }).status).toBe("conflict");
    const c = mustApply(a.state, propose(a.state, bob, [{ op: "add", entity: content("chimney", { parent: "hut" }) }]));
    const inv2 = invertOperation(c.state, a.applied, { operationId: "op_undo_add2" });
    expect(detectConflicts(c.state, { ...inv2, actor: alice }).changes[0]).toMatchObject({ class: "conflict:value", field: "children" });
  });

  it("per-user stacks: undo, redo, groups and redo invalidation", () => {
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
    // Two streamed proposals of one agent request share a groupId -> one undo entry.
    run(propose(s, aliceAgent, [{ op: "add", entity: content("tree_1", { type: "vegetation" }) }], { groupId: "grp_forest", label: "Plant a forest" }));
    run(propose(s, aliceAgent, [{ op: "add", entity: content("tree_2", { type: "vegetation" }) }], { groupId: "grp_forest", label: "Plant a forest" }));
    run(propose(s, alice, [{ op: "set", id: "castle_01", field: "name", value: "Keep" }], { label: "Rename castle" }));
    run(propose(s, bob, [{ op: "set", id: "castle_01", field: "material.roofColour", value: "#123456" }], { label: "Bob roof" }));
    expect(stacks.users.usr_alice!.undo.map((e) => e.label)).toEqual(["Plant a forest", "Rename castle"]);
    expect(stacks.users.usr_alice!.undo[0]!.operationIds).toHaveLength(2);

    const u1 = planUndo(stacks, "usr_alice", s, log, "op_u1");
    expect(u1.ok).toBe(true);
    if (!u1.ok) return;
    expect(u1.proposal.label).toBe("Undo: Rename castle");
    run({ ...u1.proposal, actor: alice });
    expect(s.entities.castle_01!.name).toBe("Castle");
    expect(s.entities.castle_01!.material.roofColour).toBe("#123456");

    const u2 = planUndo(stacks, "usr_alice", s, log, "op_u2");
    if (!u2.ok) throw new Error("expected undo");
    run({ ...u2.proposal, actor: alice });
    expect(s.entities.tree_1).toBeUndefined();
    expect(s.entities.tree_2).toBeUndefined();
    expect(stacks.users.usr_alice!.undo).toHaveLength(0);
    expect(stacks.users.usr_alice!.redo.map((e) => e.label)).toEqual(["Rename castle", "Plant a forest"]);
    expect(planUndo(stacks, "usr_alice", s, log, "op_u3")).toEqual({ ok: false, reason: "nothingToUndo" });

    const r1 = planRedo(stacks, "usr_alice", s, log, "op_r1");
    if (!r1.ok) throw new Error("expected redo");
    expect(r1.proposal.label).toBe("Redo: Plant a forest");
    run({ ...r1.proposal, actor: alice });
    expect(s.entities.tree_1).toBeDefined();
    expect(s.entities.tree_2).toBeDefined();
    expect(stacks.users.usr_alice!.undo.map((e) => e.label)).toEqual(["Plant a forest"]);

    // A fresh edit clears the redo stack.
    run(propose(s, alice, [{ op: "set", id: "castle_01", field: "name", value: "Fort" }], { label: "Rename again" }));
    expect(stacks.users.usr_alice!.redo).toHaveLength(0);
    // Bob's stack is independent.
    expect(stacks.users.usr_bob!.undo.map((e) => e.label)).toEqual(["Bob roof"]);
  });
});

describe("queries", () => {
  const world = () => {
    let s = castleWorld();
    s = mustApply(
      s,
      propose(s, alice, [
        { op: "add", entity: content("tower", { parent: "castle_01", name: "North Tower", tags: ["tower"], transform: { position: [0, 12, 4], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }) },
        { op: "add", entity: content("flag", { parent: "tower", type: "marker", name: "Flag" }) },
        { op: "add", entity: content("well", { type: "prop", name: "Well", transform: { position: [100, 0, 100], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }) },
      ]),
    ).state;
    return s;
  };

  it("walks the hierarchy", () => {
    const s = world();
    expect(childrenOf(s, null)).toEqual(["castle_01", "well"]);
    expect(childrenOf(s, "castle_01")).toEqual(["tower"]);
    expect(descendantsOf(s, "castle_01")).toEqual(["tower", "flag"]);
  });

  it("computes world transforms and bounds", () => {
    const s = world();
    // castle at (10,2,-20) yawed +90: local +Z maps to world +X.
    const t = worldTransform(s, "tower");
    expect(t.position[0]).toBeCloseTo(14);
    expect(t.position[1]).toBeCloseTo(14);
    expect(t.position[2]).toBeCloseTo(-20);
    const b = worldBounds(s, "castle_01");
    expect(b.min[0]).toBeCloseTo(4);
    expect(b.max[0]).toBeCloseTo(16);
    expect(b.max[1]).toBeCloseTo(14);
  });

  it("finds entities spatially and by name/tag/type", () => {
    const s = world();
    expect(entitiesWithinRadius(s, [100, 0, 100], 5)).toEqual(["well"]);
    expect(entitiesWithinRadius(s, [10, 2, -20], 1)[0]).toBe("castle_01");
    expect(entitiesInAABB(s, { min: [90, -1, 90], max: [110, 5, 110] })).toEqual(["well"]);
    expect(findByName(s, "castle")).toEqual(["castle_01"]);
    expect(findByName(s, "tower")).toEqual(["tower"]);
    expect(findByTag(s, "landmark")).toEqual(["castle_01"]);
    expect(findByType(s, "marker")).toEqual(["flag"]);
  });
});

describe("misc", () => {
  it("creates empty worlds", () => {
    const s = createWorldState({ worldId: "w" });
    expect(WorldStateSchema.safeParse(s).success).toBe(true);
    expect(s.revision).toBe(0);
  });
});
