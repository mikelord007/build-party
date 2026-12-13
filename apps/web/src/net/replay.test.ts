import { describe, expect, it } from "vitest";
import {
  type ClientProposal,
  type EntityContent,
  type WorldState,
  DEFAULT_TERRAIN,
  applyProposal,
  attribute,
  canonicalJson,
  createWorldState,
} from "@buildparty/protocol";
import { ReplayError, applyCommitted, terrainDirty } from "./replay";

const block = (id: string, x: number, parent: string | null = null): EntityContent => ({
  id,
  parent,
  group: null,
  type: "prop",
  name: `Block ${id}`,
  transform: { position: [x, 2, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
  tags: [],
  material: { baseColour: "#C8B8A0", roughness: 0.8, metalness: 0, opacity: 1 },
  assets: {},
  collision: { shape: { kind: "box", halfExtents: [1, 1, 1] }, mode: "solid", friction: 0.6 },
  behaviours: [],
  anchors: {},
});

let n = 0;
function proposal(state: WorldState, changes: unknown[], label = "edit"): ClientProposal {
  n++;
  return { schemaVersion: 1, operationId: `op_test${String(n).padStart(20, "0")}`, worldId: state.worldId, branchId: state.branchId, baseRevision: state.revision, label, reads: [], changes } as ClientProposal;
}

/** Apply on the "server" (protocol engine) and replay the committed records on a "client" copy. */
function both(server: WorldState, client: WorldState, changes: unknown[], userId = "usr_a", jobId?: string) {
  const r = applyProposal(server, attribute(proposal(server, changes) as never, { userId, role: "owner", via: jobId ? "agent" : "manual", ...(jobId ? { jobId } : {}) }), { timestamp: 1 });
  if (!r.ok) throw new Error(JSON.stringify(r).slice(0, 300));
  const replayed = applyCommitted(client, r.applied);
  expect(canonicalJson(replayed)).toBe(canonicalJson(r.state));
  return { server: r.state, client: replayed, applied: r.applied };
}

describe("applyCommitted", () => {
  it("reproduces the server state exactly for every record kind", () => {
    let s = createWorldState({ worldId: "wld_replay", terrain: DEFAULT_TERRAIN });
    let c = s;
    ({ server: s, client: c } = both(s, c, [{ op: "add", entity: block("ent_a", 0) }, { op: "add", entity: block("ent_b", 4) }, { op: "add", entity: block("ent_c", 1, "ent_b") }]));
    ({ server: s, client: c } = both(s, c, [{ op: "set", id: "ent_a", field: "material.baseColour", before: "#C8B8A0", value: "#F04C12" }, { op: "set", id: "ent_a", field: "name", before: "Block ent_a", value: "Tower" }], "usr_b"));
    ({ server: s, client: c } = both(s, c, [{ op: "move", id: "ent_a", transform: { position: [3, 2, 1], rotation: [0, 0, 0, 1], scale: [2, 2, 2] }, before: { parent: null, transform: s.entities["ent_a"]!.transform } }]));
    ({ server: s, client: c } = both(s, c, [{ op: "behaviour.attach", id: "ent_a", behaviour: { key: "spin", behaviour: "spin", params: { speed: 1 } } }], "usr_c", "job_1"));
    ({ server: s, client: c } = both(s, c, [{ op: "env.set", field: "timeOfDay", before: s.environment.timeOfDay, value: 9 }, { op: "rules.set", field: "flightGrants.usr_b", before: null, value: true }]));
    ({ server: s, client: c } = both(s, c, [{ op: "terrain.edit", edit: { kind: "raise", region: { shape: "circle", centre: [10, -4], radius: 6 }, strength: 2, falloff: 2 } }]));
    ({ server: s, client: c } = both(s, c, [{ op: "rules.set", field: "flightGrants.usr_b", before: true, value: null }, { op: "behaviour.detach", id: "ent_a", key: "spin" }]));
    ({ server: s, client: c } = both(s, c, [{ op: "delete", id: "ent_b", cascade: true }]));
    expect(Object.keys(c.entities).sort()).toEqual(["ent_a"]);
    expect(c.entities["ent_a"]!.lastEdits.behaviours.userId).toBe("usr_a");
    expect(c.revision).toBe(8);
  });

  it("refuses out-of-order operations (gap -> resync)", () => {
    const s0 = createWorldState({ worldId: "wld_replay", terrain: DEFAULT_TERRAIN });
    const a = applyProposal(s0, attribute(proposal(s0, [{ op: "add", entity: block("ent_a", 0) }]) as never, { userId: "usr_a", role: "owner", via: "manual" }));
    if (!a.ok) throw new Error("setup");
    const b = applyProposal(a.state, attribute(proposal(a.state, [{ op: "add", entity: block("ent_b", 0) }]) as never, { userId: "usr_a", role: "owner", via: "manual" }));
    if (!b.ok) throw new Error("setup");
    expect(() => applyCommitted(s0, b.applied)).toThrow(ReplayError);
  });

  it("reports dirty terrain rectangles for brush edits", () => {
    const s0 = createWorldState({ worldId: "wld_replay", terrain: DEFAULT_TERRAIN });
    const r = applyProposal(s0, attribute(proposal(s0, [{ op: "terrain.edit", edit: { kind: "lower", region: { shape: "circle", centre: [10, -4], radius: 6 }, strength: 1, falloff: 1 } }]) as never, { userId: "usr_a", role: "owner", via: "manual" }));
    if (!r.ok) throw new Error("setup");
    expect(terrainDirty(r.applied)).toEqual([[2, -12, 18, 4]]);
  });
});
