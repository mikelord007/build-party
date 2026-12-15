/**
 * The revision asset graph: every blob a revision needs at runtime must be reachable from its
 * manifest (`snapshots`, `terrain`, `assets[]` + `dependsOn`), because release export / copy
 * (`WorldDisk.exportRelease` / `copyReleaseTo`) and orphan reports follow ONLY the manifest.
 *
 * Blobs a world state references (audited against what the room loads at runtime):
 *  - `entity.assets.model`            model / animation blob   (client renders it)
 *  - `entity.assets.recipe`           procgen recipe document   (client / worker regenerate it)
 *  - `entity.assets.instancing.instances` instance list of a batch (client draws the instances)
 *  - `entity.behaviours[].ref`        behaviour document        (`SdkGameplay` loads it, kind `behaviour`)
 *  - `collision.shape.heights`        heightfield patch         (kind `terrain`)
 *  - `collision.shape.mesh`           BPCM collision mesh       (`CollisionMeshCache`, kind `collision`)
 *  - `terrain.descriptor.baked`       baked height grid         (kind `terrain`)
 * Plus the documents the manifest names directly (entity chunks, environment, rules, terrain
 * descriptor + heights, meta), which `loadWorldState` reads.
 */
import { type BlobKind, WorldDisk } from "@buildparty/archil";
import { BUILTIN_NAMES, builtinDescriptor, builtinRef } from "@buildparty/game-sdk";
import { canonicalJson, type Entity, type RevisionManifest, utf8Encode, type WorldState } from "@buildparty/protocol";
import { loadWorldState } from "../world/codec.js";

export type RefField = "assets.model" | "assets.recipe" | "assets.instances" | "behaviours" | "collision.heights" | "collision.mesh" | "terrain.baked";

export interface StateRef {
  hash: string;
  /** Blob kinds that may hold it (lookup order). */
  kinds: BlobKind[];
  field: RefField;
  /** Referencing entity (null for world-level refs such as the baked terrain). */
  entityId: string | null;
}

/** Blob references of one entity. */
export function entityBlobRefs(e: Entity): StateRef[] {
  const out: StateRef[] = [];
  if (e.assets.model) out.push({ hash: e.assets.model, kinds: ["model", "animation"], field: "assets.model", entityId: e.id });
  if (e.assets.recipe) out.push({ hash: e.assets.recipe, kinds: ["recipe"], field: "assets.recipe", entityId: e.id });
  // Instance list of an instancing batch (scatter / decoration layer), an `instance-batch` JSON doc.
  if (e.assets.instancing?.instances) out.push({ hash: e.assets.instancing.instances, kinds: ["object"], field: "assets.instances", entityId: e.id });
  for (const b of e.behaviours) out.push({ hash: b.ref, kinds: ["behaviour"], field: "behaviours", entityId: e.id });
  const s = e.collision.shape;
  if (s.kind === "heightfieldPatch") out.push({ hash: s.heights, kinds: ["terrain"], field: "collision.heights", entityId: e.id });
  // Collision meshes were once stored under terrain/ (archil's legacy lookup for "collision").
  if (s.kind === "meshProxy") out.push({ hash: s.mesh, kinds: ["collision", "terrain"], field: "collision.mesh", entityId: e.id });
  return out;
}

/** Every blob reference of a world state (entities in id order, then world-level refs). */
export function stateBlobRefs(state: WorldState): StateRef[] {
  const out: StateRef[] = [];
  for (const id of Object.keys(state.entities).sort()) out.push(...entityBlobRefs(state.entities[id] as Entity));
  const baked = state.terrain.descriptor.baked;
  if (baked) out.push({ hash: baked, kinds: ["terrain"], field: "terrain.baked", entityId: null });
  return out;
}

let builtinBlobs: Map<string, Uint8Array> | null = null;

/**
 * Built-in behaviour hooks are referenced by the hash of their canonical procgen descriptor
 * (`builtinRef`). The runtime resolves them from code, but the descriptor is still a blob of the
 * revision: committing one stores the descriptor bytes so the asset graph is complete and an
 * exported release is self-describing.
 */
export function builtinBehaviourBlob(hash: string): Uint8Array | null {
  if (!builtinBlobs) {
    builtinBlobs = new Map();
    for (const n of BUILTIN_NAMES) builtinBlobs.set(builtinRef(n), utf8Encode(canonicalJson(builtinDescriptor(n))));
  }
  return builtinBlobs.get(hash) ?? null;
}

export interface GraphReport {
  revisionId: string;
  ok: boolean;
  /** `WorldDisk.verifyRevision` (hashes of the manifest, sibling files and every manifest ref). */
  disk: Awaited<ReturnType<WorldDisk["verifyRevision"]>>;
  /** State references the manifest's asset graph does not list (export would miss them). */
  unlisted: StateRef[];
  errors: string[];
}

/**
 * Full integrity check of a revision: archil's `verifyRevision` (every manifest ref present and
 * hash-correct) PLUS graph completeness: every blob the decoded world state references must be
 * listed by the manifest. A revision whose state points at a blob outside its graph FAILS here
 * even when the blob happens to exist on this disk, because an export would not carry it.
 */
export async function verifyRevisionGraph(disk: WorldDisk, revisionId: string): Promise<GraphReport> {
  const errors: string[] = [];
  const report = await disk.verifyRevision(revisionId);
  if (!report.ok) errors.push(...report.errors, ...report.files.filter((f) => !f.ok).map((f) => `${f.key}: ${f.missing ? "missing" : "hash mismatch"}`));
  let unlisted: StateRef[] = [];
  try {
    const { manifest } = await disk.readRevision(revisionId);
    unlisted = unlistedRefs(manifest, (await loadWorldState(disk, manifest)).state);
    for (const r of unlisted) errors.push(`${r.entityId ?? "world"} ${r.field} references ${r.hash}, which the revision's asset graph does not list`);
  } catch (err) {
    errors.push(`state: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { revisionId, ok: errors.length === 0, disk: report, unlisted, errors };
}

/** State refs missing from the manifest's graph (deduplicated by hash). */
export function unlistedRefs(manifest: RevisionManifest, state: WorldState): StateRef[] {
  const listed = new Set(WorldDisk.manifestRefs(manifest).map((r) => r.hash));
  const out: StateRef[] = [];
  const seen = new Set<string>();
  for (const r of stateBlobRefs(state)) {
    if (listed.has(r.hash) || seen.has(r.hash)) continue;
    seen.add(r.hash);
    out.push(r);
  }
  return out;
}
