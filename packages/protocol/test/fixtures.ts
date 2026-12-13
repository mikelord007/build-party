import {
  type Actor,
  type AttributedProposal,
  type Change,
  type EntityContent,
  type ProposalInput,
  type WorldState,
  DEFAULT_COLLISION,
  DEFAULT_MATERIAL,
  Proposal,
  applyProposal,
  createWorldState,
  quatFromYawDeg,
} from "../src/index.js";

export const alice: Actor = { userId: "usr_alice", role: "builder", via: "manual" };
export const bob: Actor = { userId: "usr_bob", role: "builder", via: "manual" };
export const aliceAgent: Actor = { userId: "usr_alice", role: "builder", via: "agent", jobId: "job_a1" };

export const EXAMPLE_PROPOSAL = {
  schemaVersion: 1,
  operationId: "op_demo_042",
  worldId: "island",
  branchId: "main",
  baseRevision: 41,
  jobId: "job_demo_042",
  reads: [{ id: "castle_01", field: "entrance", version: 7 }],
  changes: [
    { op: "set", id: "castle_01", field: "material.wallColour", before: "#A99F90", value: "#B64A36" },
    { op: "add", id: "bridge_09", parent: "castle_01", prefab: "drawbridge", anchor: "entrance" },
  ],
} as const;

export function content(id: string, overrides: Partial<EntityContent> = {}): EntityContent {
  return {
    id,
    parent: null,
    group: null,
    type: "structure",
    name: id,
    transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    bounds: { min: [-1, 0, -1], max: [1, 2, 1] },
    tags: [],
    material: DEFAULT_MATERIAL,
    assets: {},
    collision: DEFAULT_COLLISION,
    behaviours: [],
    anchors: {},
    ...overrides,
  };
}

export function castleContent(): EntityContent {
  return content("castle_01", {
    name: "Castle",
    transform: { position: [10, 2, -20], rotation: quatFromYawDeg(90), scale: [1, 1, 1] },
    bounds: { min: [-6, 0, -6], max: [6, 12, 6] },
    tags: ["castle", "landmark"],
    material: { ...DEFAULT_MATERIAL, baseColour: "#A99F90", wallColour: "#A99F90", roofColour: "#3A4A8C" },
    anchors: { entrance: { position: [0, 0, 6], rotation: [0, 0, 0, 1] }, top: { position: [0, 12, 0] } },
  });
}

let opCounter = 0;
export function opId(prefix = "op_t"): string {
  opCounter += 1;
  return `${prefix}_${opCounter}`;
}

/** Parse a proposal (fills defaults) and attribute it. */
export function propose(
  state: WorldState,
  actor: Actor,
  changes: Change[] | readonly unknown[],
  extra: Partial<ProposalInput> = {},
): AttributedProposal {
  const p = Proposal.parse({
    schemaVersion: 1,
    operationId: opId(),
    worldId: state.worldId,
    branchId: state.branchId,
    baseRevision: state.revision,
    changes,
    ...extra,
  });
  return { ...p, actor };
}

export function mustApply(state: WorldState, proposal: AttributedProposal) {
  const r = applyProposal(state, proposal);
  if (!r.ok) throw new Error(`apply failed: ${JSON.stringify(r)}`);
  return r;
}

/** World "island" at revision 41 containing castle_01 (created by alice at revision 41). */
export function castleWorld(): WorldState {
  const empty = createWorldState({ worldId: "island", revision: 40 });
  return mustApply(empty, propose(empty, alice, [{ op: "add", entity: castleContent() }])).state;
}
