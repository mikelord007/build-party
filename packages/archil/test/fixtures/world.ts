import type { WorldDisk } from "../../src/index.js";

export const WORLD_ID = "wld_test";
export const T0 = "2026-12-13T00:00:00.000Z";

export const glb = (tag: string) => new Uint8Array([...new TextEncoder().encode("glTF"), 2, 0, 0, 0, ...new TextEncoder().encode(tag)]);
export const ktx2 = (tag: string) => new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(tag)]);
export const png = (tag: string) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(tag)]);
export const webp = (tag: string) => new Uint8Array([...new TextEncoder().encode("RIFF"), 0, 0, 0, 0, ...new TextEncoder().encode("WEBP"), ...new TextEncoder().encode(tag)]);
export const ogg = (tag: string) => new Uint8Array([...new TextEncoder().encode("OggS"), ...new TextEncoder().encode(tag)]);

export function worldIndex(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: "world",
    worldId: WORLD_ID,
    title: "Test world",
    description: "",
    ownerId: "usr_owner",
    createdAt: T0,
    defaultBranch: "main",
    branches: [{ branchId: "main", head: { revision: 0, revisionId: null }, createdFrom: null }],
    lineage: null,
  };
}

/** Store every blob a revision needs and return a valid manifest + operations file. */
export async function seedRevision(disk: WorldDisk, revisionId: string, revision: number, parentRevisionId: string | null, tag = revisionId) {
  const entities = await disk.putBlob("object", JSON.stringify({ entities: [{ id: `ent_${tag}` }] }));
  const environment = await disk.putBlob("object", JSON.stringify({ sky: "day" }));
  const rules = await disk.putBlob("object", JSON.stringify({ rules: "default" }));
  const descriptor = await disk.putBlob("object", JSON.stringify({ terrain: "island", seed: 42 }));
  const heights = await disk.putBlob("terrain", new Uint8Array([1, 2, 3, 4, revision]));
  const texture = await disk.putBlob("texture", ktx2(`tex-${tag}`));
  const model = await disk.putBlob("model", glb(`model-${tag}`));
  const manifest = {
    schemaVersion: 1,
    kind: "revision",
    worldId: WORLD_ID,
    branchId: "main",
    revisionId,
    revision,
    parentRevisionId,
    operationIds: [],
    snapshots: { entities: [{ hash: entities.hash, count: 1 }], environment: environment.hash, rules: rules.hash },
    terrain: { descriptor: descriptor.hash, heights: heights.hash },
    assets: [
      { hash: model.hash, kind: "model", bytes: model.size, mime: "model/gltf-binary", dependsOn: [texture.hash] },
      { hash: texture.hash, kind: "texture", bytes: texture.size, mime: "image/ktx2", dependsOn: [] },
    ],
    generatorSeeds: { terrain: 42 },
    attribution: [],
    authorship: [],
    createdAt: T0,
    checksums: {},
  };
  const operations = { schemaVersion: 1, kind: "operations", worldId: WORLD_ID, branchId: "main", fromRevision: Math.max(0, revision - 1), toRevision: revision, operations: [] };
  return { manifest, operations, blobs: { entities, environment, rules, descriptor, heights, texture, model } };
}

export function release(revisionId: string, revision: number, thumbnail: string | null) {
  return {
    schemaVersion: 1,
    kind: "release",
    releaseId: "rel_1",
    worldId: WORLD_ID,
    revisionId,
    revision,
    title: "Release",
    description: "",
    visibility: "public",
    remix: "open",
    creators: [{ displayName: "Owner", role: "owner" }],
    thumbnail,
    lineage: null,
    publishedAt: T0,
  };
}
