import { type AttributedProposal, applyProposal, type Change, createWorldState, DEFAULT_ENVIRONMENT, DEFAULT_RULES, type WorldState } from "@buildparty/protocol";
import { build } from "@buildparty/procgen";
import { createCharacterState, createFlatHeightfield, DEFAULT_CHARACTER_PARAMS, initPhysics, type MoveInput, PhysicsWorld } from "@buildparty/simulation";
import { describe, expect, it } from "vitest";
import { GameSdkBehaviourCompiler } from "../src/gameplay/behaviour-compiler.js";
import { SdkGameplay } from "../src/gameplay/sdk-gameplay.js";
import { decodeBpcm } from "../src/rooms/collision-meshes.js";
import { ACT_TOOL_DEFS, type ExecCtx } from "../src/orchestrator/tools.js";
import { WorldView } from "../src/orchestrator/world-view.js";

// The 16 parts the live planner emitted for "make a tractor here" (wld_21vv…, tractor-44f6f27e27), verbatim.
const TRACTOR_PARTS = [
  { shape: "box", size: [1.2, 0.5, 3.2], at: [0, 0.9, 0.1], color: "#2E7D32" },
  { shape: "roundedBox", size: [1, 0.8, 1.6], at: [0, 1.5, 0.9], color: "#388E3C", mat: "glossy" },
  { shape: "box", size: [0.9, 0.15, 0.05], at: [0, 1.5, 1.72], color: "#BDBDBD", mat: "metal", solid: false },
  { shape: "box", size: [1.4, 0.1, 1.4], at: [0, 1.15, -0.8], color: "#2E7D32" },
  { shape: "box", size: [1.3, 1.3, 0.06], at: [0, 1.85, -0.15], color: "#90CAF9", mat: "glass", solid: false },
  { shape: "box", size: [0.08, 1.4, 0.08], at: [-0.65, 1.85, -1.45], color: "#212121" },
  { shape: "box", size: [0.08, 1.4, 0.08], at: [0.65, 1.85, -1.45], color: "#212121" },
  { shape: "box", size: [1.5, 0.1, 1.5], at: [0, 2.6, -0.8], color: "#F9A825" },
  { shape: "box", size: [0.5, 0.5, 0.5], at: [0, 1.45, -0.9], color: "#333333" },
  { shape: "cylinder", size: [1.6, 0.5, 1.6], at: [-0.9, 0.8, -0.9], rot: [0, 0, 90], color: "#212121" },
  { shape: "cylinder", size: [1.6, 0.5, 1.6], at: [0.9, 0.8, -0.9], rot: [0, 0, 90], color: "#212121" },
  { shape: "cylinder", size: [0.8, 0.52, 0.8], at: [-0.9, 0.8, -0.9], rot: [0, 0, 90], color: "#F9A825" },
  { shape: "cylinder", size: [0.8, 0.52, 0.8], at: [0.9, 0.8, -0.9], rot: [0, 0, 90], color: "#F9A825" },
  { shape: "cylinder", size: [0.9, 0.35, 0.9], at: [-0.75, 0.45, 1.2], rot: [0, 0, 90], color: "#212121" },
  { shape: "cylinder", size: [0.9, 0.35, 0.9], at: [0.75, 0.45, 1.2], rot: [0, 0, 90], color: "#212121" },
  { shape: "cylinder", size: [0.12, 0.9, 0.12], at: [0.3, 2.2, 1.2], color: "#424242", mat: "metal" },
];

const IDLE: MoveInput = { move: [0, 0], yawDeg: 0, jump: false, sprint: false } as unknown as MoveInput;

/** The composeShapes worker output (procgen `shapes` recipe) + attachBehaviour vehicle in the same job, applied. */
async function builtTractorWorld(): Promise<{ state: WorldState; meshes: Map<string, ReturnType<typeof decodeBpcm>>; id: string }> {
  const id = "ent_job_tractor";
  const built = build({ kind: "shapes", params: { name: "Tractor", parts: TRACTOR_PARTS, scale: 1 } }, { rootId: id, position: [0, 0, 0], rotation: [0, 0, 0, 1], lods: false });
  const meshes = new Map<string, ReturnType<typeof decodeBpcm>>();
  for (const [h, cm] of Object.entries(built.collisionMeshes)) meshes.set(h, decodeBpcm((cm as { bytes: Uint8Array }).bytes));
  const base = createWorldState({ worldId: "wld_t", entities: [], rules: DEFAULT_RULES, environment: { ...DEFAULT_ENVIRONMENT, waterLevel: -50 } });
  const adds = built.entities.map((e, i) => (i === 0 ? { ...e, name: "Tractor" } : e));
  const composeOut = { adds, prefabAdds: [], changes: [], rootIds: [id] };
  const ctx = {
    job: { jobId: "job_t", worldId: "wld_t", branchId: "main", creatorId: "usr_t" },
    stepId: "drive",
    attempt: 0,
    view: new WorldView(base, null, new Map([["tractor", { position: [0, 0, 0], yawDeg: 0, rootIds: [id], anchors: {}, bounds: null }]])),
    head: { revision: 0, revisionId: null, manifestHash: null },
    disk: { putBlob: async () => undefined },
    behaviours: new GameSdkBehaviourCompiler(),
    outputs: new Map([["tractor", composeOut]]),
    prefabs: { resolve: () => null },
    lastJob: null,
    progress: () => undefined,
  } as unknown as ExecCtx;
  const out = await ACT_TOOL_DEFS.attachBehaviour.execute({ target: "step:tractor", key: "vehicle", behaviour: { kind: "vehicle", params: { kind: "tractor" } } } as never, ctx);
  const changes: Change[] = [...adds.map((e) => ({ op: "add", entity: e }) as Change), ...out.changes];
  const prop = { schemaVersion: 1, operationId: "op_job", worldId: "wld_t", branchId: "main", baseRevision: 0, reads: [], changes, actor: { userId: "usr_t", role: "builder", via: "agent", jobId: "job_t" } } as unknown as AttributedProposal;
  const r = applyProposal(base, prop);
  if (!r.ok) throw new Error(`proposal rejected: ${JSON.stringify(r).slice(0, 400)}`);
  return { state: r.state, meshes, id };
}

describe("a built tractor (composeShapes + attachBehaviour vehicle) through the room's gameplay host", () => {
  it.each([false, true])("E next to it mounts the player and WASD drives it (added after the room started: %s)", async (late) => {
    const { state: full, meshes, id } = await builtTractorWorld();
    const state = late ? createWorldState({ worldId: "wld_t", entities: [], rules: DEFAULT_RULES, environment: { ...DEFAULT_ENVIRONMENT, waterLevel: -50 } }) : full;
    const e = full.entities[id]!;
    await initPhysics();
    const physics = await PhysicsWorld.create({ timestep: 1 / 30, resolveMesh: (h) => meshes.get(h) ?? null });
    physics.syncFromWorldState(state);
    physics.setTerrain(createFlatHeightfield(400, 201, 0, -2), null);
    physics.setEnvironment({ waterLevel: -50, weather: { kind: "clear", intensity: 0 } });
    physics.flush();
    const sent: Array<{ userId: string; type: string; payload: unknown }> = [];
    const logs: Array<{ msg: string; fields: Record<string, unknown> }> = [];
    const noop = () => undefined;
    const gp = new SdkGameplay({
      state,
      physics,
      tickHz: 30,
      seed: 1,
      loadBehaviour: async () => null,
      log: (msg, fields) => logs.push({ msg, fields }),
      api: { now: () => 0, broadcast: noop, sendToUser: (userId: string, type: string, payload: unknown) => sent.push({ userId, type, payload }), sendToBuilders: noop, setRound: noop, setDynamic: noop, rulesChanged: noop, hostLockChanged: noop, environmentChanged: noop, recordRound: noop } as never,
    });
    await gp.idle();
    if (late) {
      gp.tick();
      physics.syncFromWorldState({ ...full, revision: full.revision + 1 });
      physics.flush();
      gp.worldChanged(full);
      await gp.idle();
    }
    // Standing just beside the tractor (at the edge of its bounds, ~1 m out), as a player walks up.
    const side: [number, number, number] = [e.bounds.max[0] + 0.9, 0, 0];
    gp.addPlayer("u1", "player", side);
    let char = createCharacterState(side);
    const stepAll = (input: MoveInput, n: number) => {
      for (let i = 0; i < n; i++) {
        gp.beforePhysics();
        physics.step();
        char = gp.stepPlayer("u1", char, input, 1 / 30, false);
        physics.setCharacter("u1", char);
        gp.tick();
      }
    };
    stepAll(IDLE, 3);
    // Refusals are never silent: an out-of-reach or unknown target sends a personal `refused` event and logs why.
    const refusedReasons = () => sent.flatMap((m) => ((m.payload as { events?: Array<{ type: string; reason?: string }> }).events ?? []).filter((ev) => ev.type === "refused").map((ev) => ev.reason));
    expect(gp.interact("u1", id, [side[0] + 30, 1.6, 0])).toEqual({ ok: false, reason: "outOfReach" });
    expect(gp.interact("u1", "ent_gone", [side[0], 1.6, 0])).toEqual({ ok: false, reason: "missing" });
    expect(refusedReasons()).toEqual(["outOfReach", "notAllowed"]);
    expect(logs.map((l) => [l.msg, l.fields["reason"]])).toEqual([["interact refused", "outOfReach"], ["interact refused", "notAllowed"]]);
    sent.length = 0;
    const diag = gp.session.diagnostics().list;
    const c = char.position;
    const eye = [c[0], c[1] + DEFAULT_CHARACTER_PARAMS.halfHeight * 2 + DEFAULT_CHARACTER_PARAMS.radius, c[2]];
    const r = gp.interact("u1", id, eye);
    stepAll(IDLE, 2);
    const info = { bounds: e.bounds, seat: e.anchors["seat"], behaviours: e.behaviours, collision: e.collision.shape.kind, eye, r, diag, sent: JSON.stringify(sent).slice(0, 400), actor: gp.session.actorState(id) ? "yes" : "no", mounted: gp.session.player("u1")?.mountedOn };
    expect(r, JSON.stringify(info)).toEqual({ ok: true });
    expect(gp.session.player("u1")?.mountedOn).toBe(id);
    const start = [...gp.session.actorState(id)!.mount!.position];
    stepAll({ ...IDLE, move: [0, 1] } as MoveInput, 90);
    const now = gp.session.actorState(id)!.mount!.position;
    expect(Math.hypot(now[0] - start[0]!, now[2] - start[2]!)).toBeGreaterThan(3);
  });
});
