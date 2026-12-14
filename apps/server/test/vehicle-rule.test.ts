import { type AttributedProposal, applyProposal, createWorldState, DEFAULT_MATERIAL, type Entity } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { GameSdkBehaviourCompiler } from "../src/gameplay/behaviour-compiler.js";
import { validatePlan } from "../src/orchestrator/orchestrator.js";
import { ACT_TOOL_DEFS, type ExecCtx } from "../src/orchestrator/tools.js";
import { WorldView } from "../src/orchestrator/world-view.js";
import type { Plan, PlanStep } from "../src/orchestrator/plan.js";
import { ensureDrivableVehicles } from "../src/orchestrator/vehicles.js";

const shapes = (id: string, name: string): PlanStep => ({ id, tool: "composeShapes", label: `Modelling a ${name}`, argsJson: JSON.stringify({ name, parts: [{ shape: "box", size: [2, 1, 3], color: "#CC2222" }], place: { at: "hit" } }), dependsOn: [], waitFor: null });
const plan = (steps: PlanStep[], reply = "Building it from simple shapes."): Plan => ({ reply, intent: "build", costCategory: "cheap", clarification: null, affectedEntityIds: [], produces: [], steps, successConditions: [], preview: false });

describe("vehicles are drivable by default (plan rule)", () => {
  it("adds the vehicle behaviour to a built tractor, with its kind, and says how to get on", () => {
    const r = ensureDrivableVehicles(plan([shapes("tractor", "Tractor")]));
    expect(r.added).toHaveLength(1);
    const s = r.plan.steps[1]!;
    expect(s.tool).toBe("attachBehaviour");
    expect(s.dependsOn).toEqual(["tractor"]);
    expect(JSON.parse(s.argsJson)).toEqual({ target: "step:tractor", key: "vehicle", behaviour: { kind: "vehicle", params: { kind: "tractor" } } });
    expect(r.plan.reply).toMatch(/Hop on with E to drive it\.$/);
    expect(validatePlan(r.plan, "builder")).toEqual([]);
  });

  it("leaves non-vehicles alone and does not duplicate an existing vehicle step", () => {
    const banana = plan([shapes("banana", "Banana")]);
    expect(ensureDrivableVehicles(banana).plan).toBe(banana);
    const done = plan([shapes("car", "Red sports car"), { id: "drive", tool: "attachBehaviour", label: "Making it drivable", argsJson: JSON.stringify({ target: "step:car", key: "vehicle", behaviour: { kind: "vehicle", params: {} } }), dependsOn: ["car"], waitFor: null }], "A red sports car. Press E to drive.");
    const r = ensureDrivableVehicles(done);
    expect(r.plan.steps).toHaveLength(2);
    expect(JSON.parse(r.plan.steps[1]!.argsJson).behaviour.params.kind).toBe("sports-car");
    expect(r.plan.reply).toBe("A red sports car. Press E to drive.");
  });

  it("turns a creature friendlyMount on a built vehicle into the vehicle behaviour", () => {
    const p = plan([shapes("boat", "Rowing boat"), { id: "ride", tool: "attachBehaviour", label: "Making it rideable", argsJson: JSON.stringify({ template: "friendlyMount", target: "step:boat", args: [{ name: "kind", valueJson: '"kart"' }] }), dependsOn: ["boat"], waitFor: null }]);
    const r = ensureDrivableVehicles(p);
    expect(r.plan.steps).toHaveLength(2);
    expect(JSON.parse(r.plan.steps[1]!.argsJson).behaviour).toEqual({ kind: "vehicle", params: { kind: "boat" } });
    expect(r.plan.reply).toMatch(/sail it\.$/);
  });
});

describe("attachBehaviour vehicle on an existing object (\"make this drivable\")", () => {
  const stamp = { revision: 1, operationId: "op_t", userId: "usr_t", via: "manual" as const };
  const tractor: Entity = {
    id: "ent_tractor",
    parent: null,
    group: null,
    type: "prop",
    name: "Red tractor",
    transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    bounds: { min: [-1, 0, -1.6], max: [1, 2.6, 1.6] },
    tags: ["shapes", "red-tractor"],
    material: DEFAULT_MATERIAL,
    assets: {},
    collision: { shape: { kind: "box" }, mode: "solid", friction: 0.6 },
    behaviours: [],
    anchors: {},
    author: { userId: "usr_t", via: "agent" },
    createdAt: 1,
    updatedAt: 1,
    version: 1,
    fieldVersions: { transform: 1, material: 1, geometry: 1, collision: 1, behaviours: 1, anchors: 1, meta: 1 },
    lastEdits: { transform: stamp, material: stamp, geometry: stamp, collision: stamp, behaviours: stamp, anchors: stamp, meta: stamp },
  } as Entity;
  const state = createWorldState({ worldId: "wld_t", entities: [tractor] });
  const ctx = (): ExecCtx =>
    ({
      job: { jobId: "job_t", worldId: "wld_t", branchId: "main", creatorId: "usr_t" },
      stepId: "drive",
      attempt: 0,
      view: new WorldView(state, null),
      head: { revision: 0, revisionId: null, manifestHash: null },
      disk: { putBlob: async () => undefined },
      behaviours: new GameSdkBehaviourCompiler(),
      outputs: new Map(),
      lastJob: null,
      progress: () => undefined,
    }) as unknown as ExecCtx;

  it("infers the kind from the name, adds a seat from the bounds and says how to get on", async () => {
    const out = await ACT_TOOL_DEFS.attachBehaviour.execute({ target: "entity:ent_tractor", key: "vehicle", behaviour: { kind: "vehicle", params: {} } } as never, ctx());
    const seat = out.changes.find((c) => c.op === "set" && c.field === "anchors.seat") as { value: { position: number[] } } | undefined;
    expect(seat).toBeDefined();
    expect(seat!.value.position[1]).toBeGreaterThan(0.9);
    expect(seat!.value.position[1]).toBeLessThan(2.6);
    const attach = out.changes.find((c) => c.op === "behaviour.attach") as { behaviour: { key: string; params: Record<string, unknown> } };
    expect(attach.behaviour.key).toBe("vehicle");
    expect(attach.behaviour.params["kind"]).toBe("tractor");
    expect(out.inverse.some((c) => c.op === "set" && c.field === "anchors.seat" && c.value === null)).toBe(true);
    expect(out.note).toMatch(/press E to drive/);
    // The changes apply as one proposal: the entity gets its seat and the behaviour.
    const prop = { schemaVersion: 1, operationId: "op_drive", worldId: "wld_t", branchId: "main", baseRevision: 0, reads: [], changes: out.changes, actor: { userId: "usr_t", role: "builder", via: "agent", jobId: "job_t" } } as unknown as AttributedProposal;
    const r = applyProposal(state, prop);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.state.entities["ent_tractor"]!.anchors["seat"]).toBeDefined();
      expect(r.state.entities["ent_tractor"]!.behaviours.map((b) => b.key)).toEqual(["vehicle"]);
    }
  });

  it("a friendlyMount template on a built vehicle becomes the vehicle behaviour", async () => {
    const out = await ACT_TOOL_DEFS.attachBehaviour.execute({ template: "friendlyMount", target: "entity:ent_tractor", args: [] } as never, ctx());
    const attach = out.changes.find((c) => c.op === "behaviour.attach") as { behaviour: { key: string; params: Record<string, unknown> } };
    expect(attach.behaviour.key).toBe("vehicle");
    expect(attach.behaviour.params["kind"]).toBe("tractor");
  });
});
