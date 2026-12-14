/**
 * A person never conflicts with themselves: a second move of the same object made before the first
 * one's commit came back waits, coalesces with later moves, and goes out with the committed value
 * as `before` (so the server sees no stale base).
 */
import { describe, expect, it } from "vitest";
import { type ClientProposal, type EntityContent, type WorldState, DEFAULT_TERRAIN, applyProposal, attribute, createWorldState, detectConflicts } from "@buildparty/protocol";
import type { AssetLoader } from "./assets";
import { NetWorld } from "./netWorld";

const block: EntityContent = {
  id: "ent_a",
  parent: null,
  group: null,
  type: "prop",
  name: "Castle",
  transform: { position: [0, 2, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
  tags: [],
  material: { baseColour: "#C8B8A0", roughness: 0.8, metalness: 0, opacity: 1 },
  assets: {},
  collision: { shape: { kind: "box", halfExtents: [1, 1, 1] }, mode: "solid", friction: 0.6 },
  behaviours: [],
  anchors: {},
} as EntityContent;

const actor = { userId: "usr_me", role: "owner" as const, via: "manual" as const };
let n = 0;
const opId = () => `op_q${String(++n).padStart(22, "0")}`;

function setup() {
  let server = createWorldState({ worldId: "wld_q", terrain: DEFAULT_TERRAIN });
  const add = applyProposal(server, attribute({ schemaVersion: 1, operationId: opId(), worldId: server.worldId, branchId: server.branchId, baseRevision: 0, label: "add", reads: [], changes: [{ op: "add", entity: block }] } as never, actor), { timestamp: 1 });
  if (!add.ok) throw new Error("add failed");
  server = add.state;
  const sent: ClientProposal[] = [];
  const assets = { branchId: "", noteAssets: () => undefined, preload: async () => undefined, link: () => undefined, ready: () => true } as unknown as AssetLoader;
  const net = new NetWorld({ userId: "usr_me", send: (type, payload) => (type === "edit.propose" && sent.push(payload as ClientProposal), true), canEdit: () => true, assets });
  net.onMessage("world.snapshot", { revision: server.revision, revisionId: null, manifestHash: null, state: server, terrainHeights: null, assets: [] });
  return { net, sent, get server() { return server; }, commit(p: ClientProposal) {
    expect(detectConflicts(server, attribute(p as never, actor)).status).not.toBe("conflict");
    const r = applyProposal(server, attribute(p as never, actor), { timestamp: 2 });
    if (!r.ok) throw new Error(JSON.stringify(r).slice(0, 200));
    server = r.state;
    net.onMessage("edit.committed", { operation: r.applied });
  } };
}

const moveTo = (s: WorldState, x: number): ClientProposal => {
  const e = s.entities["ent_a"]!;
  return { schemaVersion: 1, operationId: opId(), worldId: s.worldId, branchId: s.branchId, baseRevision: s.revision, label: "Move Castle", reads: [], changes: [{ op: "move", id: "ent_a", transform: { ...e.transform, position: [x, 2, 0] }, before: { parent: null, transform: e.transform } }] } as ClientProposal;
};

describe("NetWorld per-entity edit queue", () => {
  it("rapid moves of one object: one in flight, later ones coalesce and rebase onto the committed value", async () => {
    const t = setup();
    await t.net.whenReady();
    const base = t.net.worldState; // every proposal below reads `before` from this same stale state
    const r1 = t.net.propose(moveTo(base, 5));
    const r2 = t.net.propose(moveTo(base, 7));
    const r3 = t.net.propose(moveTo(base, 9));
    expect(t.sent).toHaveLength(1);
    expect(t.net.queuedEdits).toBe(1);
    t.commit(t.sent[0]!);
    await new Promise((r) => setTimeout(r, 0));
    expect((await r1).ok).toBe(true);
    expect(t.sent).toHaveLength(2);
    const second = t.sent[1]!.changes[0] as { before: { transform: { position: number[] } }; transform: { position: number[] } };
    expect(second.before.transform.position[0]).toBe(5);
    expect(second.transform.position[0]).toBe(9);
    t.commit(t.sent[1]!);
    await new Promise((r) => setTimeout(r, 0));
    expect((await r2).ok).toBe(true);
    expect((await r3).ok).toBe(true);
    expect(t.server.entities["ent_a"]!.transform.position[0]).toBe(9);
    expect(t.net.queuedEdits).toBe(0);
  });
});
