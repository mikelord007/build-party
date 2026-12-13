import { Proposal, type TerrainDescriptor, type WorldIndex } from "@buildparty/protocol";
import type { OpResult } from "../commit/commit-service.js";
import type { WorldServices } from "../services.js";
import { generateStarterWorld, seedFromId } from "./starter.js";

export interface StarterResult {
  revision: number;
  revisionId: string;
  manifestHash: string;
  descriptor: TerrainDescriptor;
  spawn: [number, number, number];
}

/**
 * Create the world disk's `world.json`, generate the starter world and publish it as revision 1
 * through the commit service (attributed to the creator, `via: "manual"`). After this returns the
 * creator can spawn immediately.
 */
export async function createStarterWorld(
  services: WorldServices,
  w: { worldId: string; branchId: string; diskId: string; ownerId: string; title: string; description: string; createdAt: Date; terrain?: Parameters<typeof generateStarterWorld>[0]["terrain"] },
): Promise<StarterResult> {
  const disk = services.storage.open(w.diskId);
  const index: WorldIndex = {
    schemaVersion: 1,
    kind: "world",
    worldId: w.worldId,
    title: w.title,
    description: w.description,
    ownerId: w.ownerId,
    createdAt: w.createdAt.toISOString(),
    defaultBranch: w.branchId,
    branches: [{ branchId: w.branchId, head: { revision: 0, revisionId: null }, createdFrom: null }],
    lineage: null,
  };
  await disk.writeWorldIndex(index);
  const starter = generateStarterWorld({ worldId: w.worldId, terrain: w.terrain, seed: seedFromId(w.worldId) });
  const host = await services.registry.acquire(w.worldId, w.branchId, { initialTerrain: starter.descriptor });
  let results: OpResult[];
  try {
    const proposal = Proposal.parse({
      schemaVersion: 1,
      operationId: `op_starter_${w.worldId}`.slice(0, 64),
      worldId: w.worldId,
      branchId: w.branchId,
      baseRevision: 0,
      label: "Starter island (generated)",
      changes: starter.changes,
    });
    results = await host.commit([{ ...proposal, actor: { userId: w.ownerId, role: "owner", via: "manual" } }]);
  } finally {
    await services.registry.release(host);
  }
  const r = results[0];
  if (!r || (r.status !== "committed" && r.status !== "duplicate")) {
    throw new Error(`starter world commit failed: ${r ? r.status : "no result"}${r && "message" in r ? ` (${r.message})` : ""}`);
  }
  return { revision: r.revision, revisionId: r.revisionId, manifestHash: r.manifestHash, descriptor: starter.descriptor, spawn: starter.spawn };
}
