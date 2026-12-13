import { contentHash, type WorldDisk } from "@buildparty/archil";
import {
  canonicalJson,
  type DocStamps,
  type Entity,
  type Environment,
  type GameRules,
  type RevisionManifest,
  type TerrainDescriptor,
  type TerrainEditRecord,
  utf8Encode,
  WorldState,
} from "@buildparty/protocol";
import { buildTerrain, encodeHeightfield } from "@buildparty/simulation";

/**
 * Entity snapshot storage scheme.
 *
 * Entities are partitioned into {@link ENTITY_BUCKETS} fixed buckets by a stable 32-bit FNV-1a hash
 * of the entity id. Each non-empty bucket is one content-addressed object blob
 * (`objects/<hash>.json`, canonical JSON `{ schemaVersion, kind: "entityChunk", bucket, entities }`
 * with entities sorted by id), listed in `manifest.snapshots.entities` in bucket order.
 *
 * Why: a revision must be a complete, immutable snapshot, but rewriting the whole world on every
 * drag would make commit cost O(world). With fixed buckets a commit rewrites only the buckets that
 * hold entities the operation touched (a drag touches 1 bucket ≈ 1/64 of the entities); every other
 * chunk hash is carried over unchanged, so identical chunks are shared by all revisions (content
 * addressing dedupes them on disk). Per-entity blobs would make loads O(entities) reads and bloat
 * the manifest; one blob per world makes every drag O(world). 64 buckets keeps chunks ~16 KiB at
 * 1 000 entities and manifests small, and loading is 64 parallel reads at most.
 */
export const ENTITY_BUCKETS = 64;

export function bucketOf(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % ENTITY_BUCKETS;
}

export interface EntityChunkDoc {
  schemaVersion: 1;
  kind: "entityChunk";
  bucket: number;
  entities: Entity[];
}

/** World bookkeeping not covered by the other snapshot documents (`manifest.snapshots.meta`). */
export interface WorldMetaDoc {
  schemaVersion: 1;
  kind: "worldMeta";
  terrainEdits: TerrainEditRecord[];
  stamps: { environment: DocStamps; rules: DocStamps };
}

export function docBytes(doc: unknown): Uint8Array {
  return utf8Encode(canonicalJson(doc));
}

export interface EncodedBlob {
  kind: "object" | "terrain";
  bytes: Uint8Array;
  hash: string;
}

function blob(kind: "object" | "terrain", bytes: Uint8Array): EncodedBlob {
  return { kind, bytes, hash: contentHash(bytes) };
}

export function chunkBlob(state: WorldState, bucket: number): { blob: EncodedBlob; count: number } | null {
  const entities = Object.keys(state.entities)
    .filter((id) => bucketOf(id) === bucket)
    .sort()
    .map((id) => state.entities[id] as Entity);
  if (entities.length === 0) return null;
  const doc: EntityChunkDoc = { schemaVersion: 1, kind: "entityChunk", bucket, entities };
  return { blob: blob("object", docBytes(doc)), count: entities.length };
}

export function environmentBlob(env: Environment): EncodedBlob {
  return blob("object", docBytes(env));
}
export function rulesBlob(rules: GameRules): EncodedBlob {
  return blob("object", docBytes(rules));
}
export function descriptorBlob(desc: TerrainDescriptor): EncodedBlob {
  return blob("object", docBytes(desc));
}
export function metaBlob(state: WorldState): EncodedBlob | null {
  if (state.terrain.edits.length === 0 && Object.keys(state.stamps.environment).length === 0 && Object.keys(state.stamps.rules).length === 0) return null;
  const doc: WorldMetaDoc = { schemaVersion: 1, kind: "worldMeta", terrainEdits: state.terrain.edits, stamps: state.stamps };
  return blob("object", docBytes(doc));
}
/** Baked height grid (generator output + edits), BPHF-encoded. */
export function heightsBlob(desc: TerrainDescriptor, edits: readonly TerrainEditRecord[]): EncodedBlob {
  return blob("terrain", encodeHeightfield(buildTerrain(desc, edits).heightfield));
}

/** Per-bucket chunk references of a manifest (bucket -> {hash, count}). */
export type ChunkTable = Map<number, { hash: string; count: number }>;

export function chunkTableFromState(state: WorldState): { table: ChunkTable; blobs: EncodedBlob[] } {
  const table: ChunkTable = new Map();
  const blobs: EncodedBlob[] = [];
  for (let b = 0; b < ENTITY_BUCKETS; b++) {
    const c = chunkBlob(state, b);
    if (!c) continue;
    table.set(b, { hash: c.blob.hash, count: c.count });
    blobs.push(c.blob);
  }
  return { table, blobs };
}

/** Manifest entity list for a chunk table (bucket order). */
export function chunkList(table: ChunkTable): { hash: string; count: number }[] {
  return [...table.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => ({ hash: v.hash, count: v.count }));
}

function parseDoc(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error(`${what} is not valid JSON`);
  }
}

/**
 * Rebuild the authoritative WorldState from a manifest. Every blob is read hash-verified
 * (`WorldDisk.getBlob`), and the result is validated against the protocol schema.
 */
export async function loadWorldState(disk: WorldDisk, manifest: RevisionManifest): Promise<{ state: WorldState; chunks: ChunkTable }> {
  const chunkDocs = await Promise.all(manifest.snapshots.entities.map((c) => disk.getBlob(c.hash, "object")));
  const entities: Record<string, Entity> = {};
  const chunks: ChunkTable = new Map();
  chunkDocs.forEach((bytes, i) => {
    const doc = parseDoc(bytes, `entity chunk ${i}`) as EntityChunkDoc;
    if (doc.kind !== "entityChunk" || !Array.isArray(doc.entities)) throw new Error(`entity chunk ${i} is malformed`);
    const ref = manifest.snapshots.entities[i]!;
    chunks.set(doc.bucket, { hash: ref.hash, count: ref.count });
    for (const e of doc.entities) entities[e.id] = e;
  });
  const [envBytes, rulesBytes, descBytes, metaBytes] = await Promise.all([
    disk.getBlob(manifest.snapshots.environment, "object"),
    disk.getBlob(manifest.snapshots.rules, "object"),
    disk.getBlob(manifest.terrain.descriptor, "object"),
    manifest.snapshots.meta ? disk.getBlob(manifest.snapshots.meta, "object") : Promise.resolve(null),
  ]);
  const meta = metaBytes ? (parseDoc(metaBytes, "world meta") as WorldMetaDoc) : null;
  const candidate = {
    schemaVersion: 1,
    worldId: manifest.worldId,
    branchId: manifest.branchId,
    revision: manifest.revision,
    entities,
    environment: parseDoc(envBytes, "environment"),
    rules: parseDoc(rulesBytes, "rules"),
    terrain: { descriptor: parseDoc(descBytes, "terrain descriptor"), edits: meta?.terrainEdits ?? [] },
    stamps: meta?.stamps ?? { environment: {}, rules: {} },
  };
  const parsed = WorldState.safeParse(candidate);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw new Error(`revision ${manifest.revisionId} does not decode to a valid world state: ${i?.path.join(".")}: ${i?.message}`);
  }
  return { state: parsed.data, chunks };
}

/** Stable hash of the authored world content (entities + docs + terrain + stamps), for equality checks. */
export function worldStateHash(state: WorldState): string {
  return contentHash(docBytes({ ...state }));
}
