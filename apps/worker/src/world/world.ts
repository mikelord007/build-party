/**
 * Read-only view of a pinned world revision.
 *
 * Source 1 — the world mount (`worldRef`): the world-disk layout of `@buildparty/archil`
 * (`revisions/<id>/manifest.json`, `objects/<hex>.json`, `terrain/<hex>.bin`). The manifest bytes
 * must hash to `worldRef.manifestHash`; every blob read is re-hashed against the hash it was
 * addressed by. Entity snapshots are accepted as an entity map `{ [id]: Entity }`, `{ entities:
 * Entity[] | map }` or `Entity[]`, each entity validated against the protocol schema.
 *
 * Source 2 — inline args: a terrain descriptor (+ edits) regenerated with the simulation
 * generator, plus optional entity contents.
 *
 * Everything inside the world is data: names, tags and params are never interpreted as instructions.
 */
import {
  DEFAULT_ENVIRONMENT,
  Environment,
  type Entity,
  Entity as EntitySchema,
  EntityContent,
  RevisionManifest,
  TerrainDescriptor,
  TerrainEditRecord,
  type WorldState,
  createWorldState,
} from "@buildparty/protocol";
import { type Heightfield, type TerrainFeatures, buildTerrain, decodeHeightfield, generateTerrain } from "@buildparty/simulation";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { WorkerError } from "../runtime/errors.js";
import { readConfined, realRoot, sha256 } from "../runtime/fs.js";
import type { WorldRef } from "../runtime/job.js";
import { decodeCollisionMesh } from "./collision.js";

export interface WorldContext {
  source: "mount" | "inline" | "none";
  revisionId: string | null;
  manifestHash: string | null;
  state: WorldState;
  heightfield: Heightfield | null;
  features: TerrainFeatures | null;
  /** Collision mesh by content hash (world blobs or meshes produced in this job). */
  resolveMesh(hash: string): { vertices: Float32Array; indices: Uint32Array } | null;
}

const hex = (h: string) => h.slice("sha256:".length);
const MAX_DOC_BYTES = 32 * 1024 * 1024;

export const InlineTerrain = z.strictObject({
  descriptor: TerrainDescriptor,
  edits: z.array(TerrainEditRecord).max(4096).default([]),
});
export type InlineTerrain = z.input<typeof InlineTerrain>;

/** Convert authored entity content into a world entity with neutral bookkeeping fields. */
export function contentToEntity(c: EntityContent): Entity {
  const stamp = { revision: 0, operationId: "op_worker", userId: "usr_worker", via: "agent" as const };
  const fv = { transform: 1, material: 1, geometry: 1, collision: 1, behaviours: 1, anchors: 1, meta: 1 };
  return {
    ...c,
    author: { userId: "usr_worker", via: "agent" },
    createdAt: 0,
    updatedAt: 0,
    version: 1,
    fieldVersions: fv,
    lastEdits: { transform: stamp, material: stamp, geometry: stamp, collision: stamp, behaviours: stamp, anchors: stamp, meta: stamp },
  };
}

function entitiesFromSnapshot(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    if ("entities" in v) return entitiesFromSnapshot(v["entities"]);
    return Object.values(v);
  }
  throw new WorkerError("worldIntegrity", "entity snapshot is not a map or list");
}

function parseJson(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new WorkerError("worldIntegrity", `${what} is not UTF-8 JSON`);
  }
}

async function readBlob(root: string, rel: string, hash: string, maxBytes: number): Promise<Uint8Array> {
  let b: Uint8Array;
  try {
    b = await readConfined(root, rel, maxBytes);
  } catch (e) {
    if (e instanceof WorkerError && e.code === "inputMissing") throw new WorkerError("worldIntegrity", `world blob missing: ${rel}`);
    throw e;
  }
  if (sha256(b) !== hash) throw new WorkerError("worldIntegrity", `world blob ${rel} does not match its hash`);
  return b;
}

export async function loadWorldFromMount(ref: WorldRef, maxInputBytes: number, extraMeshes?: Map<string, { vertices: Float32Array; indices: Uint32Array }>): Promise<WorldContext> {
  const root = await realRoot(ref.mount, "world mount");
  const manifestBytes = await readConfined(root, `revisions/${ref.revisionId}/manifest.json`, 1024 * 1024).catch((e: unknown) => {
    if (e instanceof WorkerError && e.code === "inputMissing") throw new WorkerError("worldUnavailable", `revision ${ref.revisionId} is not on the world mount`);
    throw e;
  });
  if (sha256(manifestBytes) !== ref.manifestHash) {
    throw new WorkerError("worldIntegrity", "revision manifest does not match the pinned manifestHash", { hint: "the world mount is not at the pinned revision" });
  }
  const mr = RevisionManifest.safeParse(parseJson(manifestBytes, "revision manifest"));
  if (!mr.success) throw new WorkerError("worldIntegrity", "revision manifest fails the protocol schema");
  const m = mr.data;
  if (m.revisionId !== ref.revisionId) throw new WorkerError("worldIntegrity", "revision manifest is for a different revision");
  const cap = Math.min(maxInputBytes, MAX_DOC_BYTES);

  const entities: Entity[] = [];
  for (const snap of m.snapshots.entities) {
    const b = await readBlob(root, `objects/${hex(snap.hash)}.json`, snap.hash, cap);
    for (const raw of entitiesFromSnapshot(parseJson(b, "entity snapshot"))) {
      const r = EntitySchema.safeParse(raw);
      if (!r.success) throw new WorkerError("worldIntegrity", `entity snapshot holds an invalid entity (${r.error.issues[0]?.message ?? "?"})`);
      entities.push(r.data);
    }
  }
  const descBytes = await readBlob(root, `objects/${hex(m.terrain.descriptor)}.json`, m.terrain.descriptor, 1024 * 1024);
  const dr = TerrainDescriptor.safeParse(parseJson(descBytes, "terrain descriptor"));
  if (!dr.success) throw new WorkerError("worldIntegrity", "terrain descriptor fails the protocol schema");
  const heightBytes = await readBlob(root, `terrain/${hex(m.terrain.heights)}.bin`, m.terrain.heights, cap);
  let hf: Heightfield;
  try {
    hf = decodeHeightfield(heightBytes);
  } catch (e) {
    throw new WorkerError("worldIntegrity", `terrain heights do not decode: ${(e as Error).message.slice(0, 120)}`);
  }
  let features: TerrainFeatures | null = null;
  try {
    features = generateTerrain({ ...dr.data, resolution: Math.min(dr.data.resolution, 65) }).features;
  } catch {
    features = null;
  }
  // Environment (water level matters for physics); fall back to the terrain's sea level.
  let environment: Environment = { ...DEFAULT_ENVIRONMENT, waterLevel: dr.data.seaLevel };
  try {
    const envBytes = await readBlob(root, `objects/${hex(m.snapshots.environment)}.json`, m.snapshots.environment, 1024 * 1024);
    const er = Environment.safeParse(parseJson(envBytes, "environment"));
    if (er.success) environment = er.data;
  } catch (e) {
    if (!(e instanceof WorkerError) || e.code !== "worldIntegrity" || !/missing/.test(e.message)) throw e;
  }
  const state = createWorldState({ worldId: m.worldId, branchId: m.branchId, revision: m.revision, terrain: dr.data, entities, environment });

  const meshCache = new Map<string, { vertices: Float32Array; indices: Uint32Array } | null>();
  const resolveMesh = (hash: string) => {
    const extra = extraMeshes?.get(hash);
    if (extra) return extra;
    if (meshCache.has(hash)) return meshCache.get(hash)!;
    let v: { vertices: Float32Array; indices: Uint32Array } | null = null;
    if (/^sha256:[0-9a-f]{64}$/.test(hash)) {
      const p = join(root, "terrain", `${hex(hash)}.bin`);
      try {
        const st = lstatSync(p);
        if (st.isFile() && !st.isSymbolicLink() && st.size <= cap) {
          const b = new Uint8Array(readFileSync(p));
          if (sha256(b) === hash) v = decodeCollisionMesh(b);
        }
      } catch {
        v = null;
      }
    }
    meshCache.set(hash, v);
    return v;
  };
  return { source: "mount", revisionId: m.revisionId, manifestHash: ref.manifestHash, state, heightfield: hf, features, resolveMesh };
}

export function inlineWorld(terrain: z.output<typeof InlineTerrain> | undefined, contents: readonly EntityContent[] = [], extraMeshes?: Map<string, { vertices: Float32Array; indices: Uint32Array }>): WorldContext {
  let hf: Heightfield | null = null;
  let features: TerrainFeatures | null = null;
  if (terrain) {
    const g = buildTerrain(terrain.descriptor, terrain.edits);
    hf = g.heightfield;
    features = g.features;
  }
  const state = createWorldState({
    worldId: "wld_inline",
    ...(terrain ? { terrain: terrain.descriptor, environment: { ...DEFAULT_ENVIRONMENT, waterLevel: terrain.descriptor.seaLevel } } : {}),
    entities: contents.map(contentToEntity),
  });
  if (terrain) state.terrain.edits = [...terrain.edits];
  return {
    source: terrain || contents.length ? "inline" : "none",
    revisionId: null,
    manifestHash: null,
    state,
    heightfield: hf,
    features,
    resolveMesh: (h) => extraMeshes?.get(h) ?? null,
  };
}
