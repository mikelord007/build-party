/**
 * The standalone library `drawbridge` prefab (procgen `bridge` recipe, variant `drawbridge`) placed
 * through the server prefab expansion behaves like the castle's drawbridge: its hinged deck carries
 * the same built-in hook (interact raises / lowers it, the collider follows the deck), and the
 * `drawbridge` template pointed at the prefab (its root is a static frame ALSO tagged `drawbridge`)
 * rigs the deck, not the frame. Headless game-sdk host (same step order as the room), no network.
 */
import { applyExpansion, BehaviourLibrary, expansionAssets, expandTemplate, HeadlessGame } from "@buildparty/game-sdk";
import { type AttributedProposal, createWorldState, DEFAULT_ENVIRONMENT, type Entity, Proposal, applyProposal, getEntity, type WorldState } from "@buildparty/protocol";
import { createFlatHeightfield, type PhysicsWorld } from "@buildparty/simulation";
import { describe, expect, it } from "vitest";
import { ServerPrefabs } from "../src/world/prefabs.js";

const prefabs = new ServerPrefabs({ withModel: false });
const actor = { userId: "usr_test", role: "builder" as const, via: "manual" as const };

function place(st: WorldState, changes: unknown[]): WorldState {
  const p: AttributedProposal = { ...Proposal.parse({ schemaVersion: 1, operationId: `op_db_${st.revision}`, worldId: st.worldId, branchId: st.branchId, baseRevision: st.revision, changes }), actor };
  const r = applyProposal(st, p, { prefabs: prefabs.resolve, timestamp: 1 });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.state;
}

function addPrefab(id: string, prefab: string, position: [number, number, number]): unknown {
  return { op: "add", id, parent: null, prefab, params: {}, offset: { position, rotation: [0, 0, 0, 1], scale: [1, 1, 1] } };
}

function flat(p: PhysicsWorld): void {
  p.setTerrain(createFlatHeightfield(400, 201, 0, -2), null);
  p.setEnvironment({ waterLevel: -50, weather: { kind: "clear", intensity: 0 } });
  p.setSpawnPoint([0, 0, -20]);
}

const deckOf = (st: WorldState, root: string): Entity => {
  const e = Object.values(st.entities).find((x) => x.parent === root && x.tags.includes("hinged"));
  if (!e) throw new Error(`no hinged deck under ${root}`);
  return e;
};

describe("standalone drawbridge prefab", () => {
  const base = createWorldState({ worldId: "wld_db", environment: { ...DEFAULT_ENVIRONMENT, waterLevel: -50 } });

  it("its deck carries the castle drawbridge hook: interact raises / lowers it and the collider follows", async () => {
    const st = place(place(base, [addPrefab("db", "drawbridge", [0, 0, 0])]), [addPrefab("castle", "castle", [80, 0, 0])]);
    const deck = deckOf(st, "db");
    const castleDeck = Object.values(st.entities).find((e) => e.id !== deck.id && e.tags.includes("hinged") && e.behaviours.some((b) => b.key === "drawbridge"))!;
    expect(castleDeck).toBeDefined();
    // Same built-in hook (content hash) as the castle's, apart from the deck size.
    const hook = deck.behaviours.find((b) => b.key === "drawbridge")!;
    const castleHook = castleDeck.behaviours.find((b) => b.key === "drawbridge")!;
    expect(hook.ref).toBe(castleHook.ref);
    expect(hook.params).toEqual(castleHook.params);
    expect(deck.tags).toEqual(expect.arrayContaining(["drawbridge", "hinged", "kinematic"]));

    const g = await HeadlessGame.create({ state: st, library: new BehaviourLibrary(), setup: flat });
    const len = (deck.anchors["outerEnd"]?.position[2] as number) ?? 7;
    const down = () => g.physics.raycast([0, 10, len * 0.6], [0, -1, 0], 20)?.id;
    g.addPlayer("u1", { position: [3, 0.05, 1.5] });
    g.run(15);
    expect(down()).toBe(deck.id);
    expect(g.interact("u1", deck.id).ok).toBe(true);
    g.run(100);
    expect(down()).not.toBe(deck.id);
    expect(Math.abs(g.physics.getEntityPose(deck.id)?.rotation[0] ?? 0)).toBeGreaterThan(0.5);
    expect(g.session.dynamic.get(deck.id)).toBeDefined();
    g.run(20);
    expect(g.interact("u1", deck.id).ok).toBe(true);
    g.run(100);
    expect(down()).toBe(deck.id);
  });

  it("the drawbridge template aimed at the prefab rigs its hinged deck (not the static frame): a dragon nearby raises it", async () => {
    const st0 = place(base, [addPrefab("db", "drawbridge", [0, 0, 0]), addPrefab("dragon", "dragon", [0, 0, 120])]);
    const deck = deckOf(st0, "db");
    expect(getEntity(st0, "db")?.tags).toContain("drawbridge"); // the frame is tagged too
    const r = expandTemplate("drawbridge", { bridge: "db", raiseTag: "dragon", raiseRadius: 15 }, st0);
    if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
    expect(r.expansion.behaviours.map((b) => b.entityId)).toEqual([deck.id]);
    const st = applyExpansion(st0, r.expansion);
    expect(getEntity(st, "db")?.behaviours ?? []).toEqual([]);
    const library = new BehaviourLibrary();
    for (const a of expansionAssets(r.expansion)) library.register(a.doc);
    const g = await HeadlessGame.create({ state: st, library, setup: flat });
    const len = (deck.anchors["outerEnd"]?.position[2] as number) ?? 7;
    const down = () => g.physics.raycast([0, 10, len * 0.6], [0, -1, 0], 20)?.id;
    g.run(15);
    expect(down()).toBe(deck.id);
    const near = { ...st, entities: { ...st.entities, dragon: { ...st.entities["dragon"]!, transform: { ...st.entities["dragon"]!.transform, position: [0, 3, 9] as [number, number, number] } } } };
    g.setState(near);
    g.run(100);
    expect(down()).not.toBe(deck.id);
    g.setState(st);
    g.run(100);
    expect(down()).toBe(deck.id);
  });
});
