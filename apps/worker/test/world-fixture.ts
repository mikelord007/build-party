import { join } from "node:path";
import { LocalStorageProvider, WorldDisk } from "@buildparty/archil";
import { build } from "@buildparty/procgen";
import { DEFAULT_ENVIRONMENT, DEFAULT_RULES, type TerrainDescriptor } from "@buildparty/protocol";
import { buildTerrain, encodeHeightfield, heightAt } from "@buildparty/simulation";
import { contentToEntity } from "../src/world/world.js";
import { islandTerrain, tempRoot } from "./helpers.js";

export const T0 = "2026-12-13T00:00:00.000Z";

export interface TinyWorld {
  root: string;
  storage: LocalStorageProvider;
  disk: WorldDisk;
  diskId: string;
  mount: string;
  revisionId: string;
  manifestHash: string;
  descriptor: TerrainDescriptor;
  castleId: string;
}

/** A tiny world on a local disk: island terrain + one placed castle (entities as world entities). */
export async function makeTinyWorld(name = "bp-test-world", base = tempRoot("world")): Promise<TinyWorld> {
  const storage = new LocalStorageProvider({ root: join(base, "disks") });
  const diskId = (await storage.createDisk(name)).diskId;
  const disk = new WorldDisk(storage, { diskId });
  return seedTinyWorld(disk, storage, diskId, join(base, "disks", diskId, "@root", "files"));
}

export async function seedTinyWorld(disk: WorldDisk, storage: LocalStorageProvider | null, diskId: string, mount: string): Promise<TinyWorld> {
  const descriptor = islandTerrain(128, 65, 9);
  const hf = buildTerrain(descriptor, []).heightfield;
  const pos: [number, number, number] = [10, heightAt(hf, 10, -8), -8];
  const castle = build({ kind: "castle", seed: 5 }, { rootId: "castle_w", position: pos, terrain: hf, lods: false });
  const entities = castle.entities.map(contentToEntity);
  const snap = await disk.putBlob("object", JSON.stringify({ entities }));
  const env = await disk.putBlob("object", JSON.stringify({ ...DEFAULT_ENVIRONMENT, waterLevel: descriptor.seaLevel }));
  const rules = await disk.putBlob("object", JSON.stringify(DEFAULT_RULES));
  const desc = await disk.putBlob("object", JSON.stringify(descriptor));
  const heights = await disk.putBlob("terrain", encodeHeightfield(hf));
  const revisionId = "rev_0001";
  const manifest = {
    schemaVersion: 1,
    kind: "revision",
    worldId: "wld_test",
    branchId: "main",
    revisionId,
    revision: 1,
    parentRevisionId: null,
    operationIds: [],
    snapshots: { entities: [{ hash: snap.hash, count: entities.length }], environment: env.hash, rules: rules.hash },
    terrain: { descriptor: desc.hash, heights: heights.hash },
    assets: [],
    generatorSeeds: { terrain: descriptor.seed },
    attribution: [],
    authorship: [],
    createdAt: T0,
    checksums: {},
  };
  const operations = { schemaVersion: 1, kind: "operations", worldId: "wld_test", branchId: "main", fromRevision: 0, toRevision: 1, operations: [] };
  const w = await disk.writeRevision(manifest, operations, { updateIndex: false });
  return { root: mount, storage: storage as LocalStorageProvider, disk, diskId, mount, revisionId, manifestHash: w.manifestHash, descriptor, castleId: castle.rootId };
}
