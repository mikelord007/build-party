/**
 * "Bring to my world": copy selected objects (with descendants and every dependency blob) from a
 * world revision or a release into the caller's live world as ONE normal, validated, undoable
 * proposal through the commit path (authorship = importer, attribution keeps the original creator).
 *
 * - Source access: a world source needs membership of that world; a release source needs release
 *   access, and someone else's release must allow remixing. Everything else answers 404.
 * - Dependencies (models, recipes, collision meshes / patches, behaviours, `dependsOn`) are
 *   resolved by hash and copied across disks / branches by this trusted service (re-hashed).
 * - Ids are remapped deterministically (import id + old id); parent links and behaviour params that
 *   name a selected entity follow the remap.
 * - Placement: ground snap at the target point on the TARGET terrain, optional yaw, clear-area
 *   check against the target's objects, entity / byte budgets.
 * - The world is never replaced behind a live session: the import is an add-only proposal.
 */
import { createHash } from "node:crypto";
import { blobKindsForAsset, type BlobKind, IntegrityError, NotFoundError, type WorldDisk } from "@buildparty/archil";
import { type AttributedProposal, type Change, type Entity, type EntityContent, type ImportBody, type ImportDto, type Role, type RevisionManifest, type WorldState } from "@buildparty/protocol";
import { buildTerrain, heightAt } from "@buildparty/simulation";
import type { CommitAsset } from "../commit/commit-service.js";
import type { Db } from "../db/db.js";
import type { WorldRow } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import { loadReleaseContent } from "../publish/loader.js";
import type { WorldServices } from "../services.js";
import { loadWorldState } from "../world/codec.js";
import { resolveReleaseAccess, resolveWorldAccess } from "../worlds/authorize.js";
import { type BranchingLimits, newId, withHost } from "./common.js";

type V3 = [number, number, number];
type Q = [number, number, number, number];
const h = (s: string, n = 16) => createHash("sha256").update(s).digest("hex").slice(0, n);

interface SourceView {
  worldId: string;
  branchId: string;
  revision: number;
  revisionId: string;
  releaseId: string | null;
  title: string;
  creatorName: string | null;
  disk: WorldDisk;
  manifest: RevisionManifest;
  state: WorldState;
}

async function resolveSource(db: Db, s: WorldServices, userId: string, src: ImportBody["source"]): Promise<SourceView> {
  const notFound = () => new ApiError(404, "notFound", "That source does not exist or is not shared with you.");
  if ("releaseId" in src) {
    const access = await resolveReleaseAccess(db, src.releaseId, userId);
    if (!access) throw notFound();
    const member = await db.query(`SELECT 1 FROM memberships WHERE world_id = $1 AND user_id = $2`, [access.release.worldId, userId]);
    if ((member.rowCount ?? 0) === 0 && access.release.remix === "none") throw new ApiError(403, "forbidden", "This game does not allow remixing.");
    const content = await loadReleaseContent(db, s.storage, src.releaseId);
    if (!content) throw notFound();
    const meta = await db.query<{ title: string; creator: string | null }>(`SELECT r.title, r.creator_name AS creator FROM releases r WHERE r.id = $1`, [src.releaseId]);
    const { state } = await loadWorldState(content.disk, content.manifest);
    return { worldId: content.worldId, branchId: access.release.branchId, revision: content.revision, revisionId: content.revisionId, releaseId: src.releaseId, title: meta.rows[0]?.title ?? "A game", creatorName: meta.rows[0]?.creator ?? null, disk: content.disk, manifest: content.manifest, state };
  }
  const access = await resolveWorldAccess(db, src.worldId, userId);
  // World sources: members only (non-members import from a release that allows remixing).
  if (!access || !access.membership) throw notFound();
  const branchId = src.branchId ?? access.world.defaultBranchId;
  const r = await db.query<{ id: string; manifestHash: string }>(`SELECT id, manifest_hash AS "manifestHash" FROM revisions WHERE world_id = $1 AND branch_id = $2 AND number = $3`, [src.worldId, branchId, src.revision]);
  const row = r.rows[0];
  if (!row) throw new ApiError(404, "revisionNotFound", "That version does not exist.");
  const disk = s.storage.open(access.world.storageDiskId);
  const { manifest, manifestHash } = await disk.readRevision(row.id);
  if (manifestHash !== row.manifestHash) throw new ApiError(500, "integrityError", "The stored version does not match its recorded hash.");
  const { state } = await loadWorldState(disk, manifest);
  const owner = await db.query<{ n: string }>(`SELECT display_name AS n FROM users WHERE id = $1`, [access.world.ownerId]);
  return { worldId: src.worldId, branchId, revision: src.revision, revisionId: row.id, releaseId: null, title: access.world.title, creatorName: owner.rows[0]?.n ?? null, disk, manifest, state };
}

function qmul(a: Q, b: Q): Q {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}
const yawQ = (deg: number): Q => [0, Math.sin((deg * Math.PI) / 360), 0, Math.cos((deg * Math.PI) / 360)];

/** Conservative world AABB of a root entity (rotation ignored: max horizontal extent used both ways). */
function rootBox(e: Pick<Entity, "transform" | "bounds">): { min: V3; max: V3 } {
  const [px, py, pz] = e.transform.position;
  const s = e.transform.scale as unknown as V3;
  const b = e.bounds;
  const rx = Math.max(Math.abs(b.min[0]), Math.abs(b.max[0]), Math.abs(b.min[2]), Math.abs(b.max[2])) * Math.max(s[0], s[2]);
  return { min: [px - rx, py + b.min[1] * s[1], pz - rx], max: [px + rx, py + b.max[1] * s[1], pz + rx] };
}

const overlap = (a: { min: V3; max: V3 }, b: { min: V3; max: V3 }) => a.min[0] < b.max[0] && a.max[0] > b.min[0] && a.min[1] < b.max[1] && a.max[1] > b.min[1] && a.min[2] < b.max[2] && a.max[2] > b.min[2];

function entityBlobRefs(e: Entity): string[] {
  const out: string[] = [];
  if (e.assets.model) out.push(e.assets.model);
  if (e.assets.recipe) out.push(e.assets.recipe);
  for (const b of e.behaviours) out.push(b.ref);
  const sh = e.collision.shape;
  if (sh.kind === "heightfieldPatch") out.push(sh.heights);
  if (sh.kind === "meshProxy") out.push(sh.mesh);
  return out;
}

function contentOf(e: Entity): EntityContent {
  return {
    id: e.id,
    parent: e.parent,
    group: e.group,
    type: e.type,
    name: e.name,
    transform: e.transform,
    bounds: e.bounds,
    tags: e.tags,
    material: e.material,
    assets: e.assets,
    collision: e.collision,
    behaviours: e.behaviours,
    anchors: e.anchors,
    ...(e.pending !== undefined ? { pending: e.pending } : {}),
  } as EntityContent;
}

export interface ImportPlan {
  importId: string;
  source: SourceView;
  rootIds: string[];
  oldIds: string[];
  idMap: Record<string, string>;
  adds: EntityContent[];
  blobs: { hash: string; kind: BlobKind; copied: boolean; bytes: number }[];
  assets: CommitAsset[];
  placement: ImportDto["placement"];
  bytes: number;
}

/** Selection + dependency closure + remap + placement against the target's current state. */
async function plan(s: WorldServices, limits: BranchingLimits, importId: string, source: SourceView, body: ImportBody, target: { state: WorldState; disk: WorldDisk }): Promise<ImportPlan> {
  const ents = source.state.entities;
  let picked: string[];
  if (body.entityIds) {
    for (const id of body.entityIds) if (!ents[id]) throw new ApiError(404, "notFound", `No object ${id} in that version.`);
    picked = [...new Set(body.entityIds)];
  } else {
    const r = body.region!;
    picked = Object.values(ents)
      .filter((e) => e.parent === null)
      .filter((e) => {
        const p = e.transform.position;
        return p[0] >= r.min[0] && p[0] <= r.max[0] && p[1] >= r.min[1] && p[1] <= r.max[1] && p[2] >= r.min[2] && p[2] <= r.max[2];
      })
      .map((e) => e.id);
    if (picked.length === 0) throw new ApiError(400, "invalidRequest", "No objects in that region.");
  }
  // Descendants (closure over parent links), parent-first order.
  const children = new Map<string, string[]>();
  for (const e of Object.values(ents)) if (e.parent) children.set(e.parent, [...(children.get(e.parent) ?? []), e.id]);
  const chosen = new Set<string>();
  const order: string[] = [];
  const visit = (id: string) => {
    if (chosen.has(id)) return;
    chosen.add(id);
    order.push(id);
    for (const c of (children.get(id) ?? []).sort()) visit(c);
  };
  const roots = picked.filter((id) => !picked.some((p) => p !== id && isAncestor(ents, p, id)));
  for (const id of roots.sort()) {
    if (ents[id]!.parent !== null) throw new ApiError(400, "invalidRequest", "Select top-level objects (their parts come along).");
    visit(id);
  }
  if (order.length > limits.importMaxEntities) throw new ApiError(413, "payloadTooLarge", `Too many objects (${order.length} > ${limits.importMaxEntities}).`);

  // Deterministic id remap.
  const idMap: Record<string, string> = {};
  for (const id of order) idMap[id] = `im${h(`${importId}:${id}`, 20)}`;
  const remapParams = (p: Record<string, unknown>) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === "string" && idMap[v] ? idMap[v] : v]));

  // Dependencies by hash (+ transitive dependsOn from the source manifest).
  const nodes = new Map(source.manifest.assets.map((a) => [a.hash, a] as const));
  const need = new Set<string>();
  const queue = order.flatMap((id) => entityBlobRefs(ents[id]!));
  while (queue.length) {
    const x = queue.pop()!;
    if (need.has(x)) continue;
    need.add(x);
    for (const d of nodes.get(x)?.dependsOn ?? []) queue.push(d);
  }
  const blobs: ImportPlan["blobs"] = [];
  const assets: CommitAsset[] = [];
  let bytes = 0;
  for (const hash of [...need].sort()) {
    const node = nodes.get(hash);
    const kinds = node ? blobKindsForAsset(node.kind) : undefined;
    const hit = await source.disk.statBlob(hash, kinds);
    if (!hit) {
      // Built-in prefab / behaviour blobs resolve server-side at commit time.
      if (s.prefabs.blobFor(hash)) continue;
      throw new ApiError(409, "conflict", "A dependency of the selection is missing from its source.", { hash });
    }
    const present = await target.disk.hasBlob(hash, hit.kind);
    bytes += hit.size;
    if (bytes > limits.importMaxBytes) throw new ApiError(413, "payloadTooLarge", `Selection too large (> ${limits.importMaxBytes} bytes of assets).`);
    blobs.push({ hash, kind: hit.kind, copied: !present, bytes: hit.size });
    if (!present) assets.push({ kind: hit.kind, bytes: await readSourceBlob(source.disk, hash, hit.kind), expectedHash: hash, ...(node ? { mime: node.mime } : {}) });
  }

  // Placement: rotate roots about the selection centre, translate to the target, ground snap.
  const rootEnts = roots.map((id) => ents[id]!);
  const cx = rootEnts.reduce((a, e) => a + e.transform.position[0], 0) / rootEnts.length;
  const cz = rootEnts.reduce((a, e) => a + e.transform.position[2], 0) / rootEnts.length;
  const yaw = body.target.yawDeg ?? 0;
  const yq = yawQ(yaw);
  const c = Math.cos((yaw * Math.PI) / 180);
  const sn = Math.sin((yaw * Math.PI) / 180);
  const [tx, , tz] = body.target.position;
  const tState = target.state;
  const hf = buildTerrain(tState.terrain.descriptor, tState.terrain.edits).heightfield;
  const groundY = heightAt(hf, tx, tz);
  const moved = new Map<string, Entity>();
  let minY = Infinity;
  for (const e of rootEnts) {
    const dx = e.transform.position[0] - cx;
    const dz = e.transform.position[2] - cz;
    // Yaw about +Y: x' = x cos + z sin, z' = -x sin + z cos.
    const pos: V3 = [tx + dx * c + dz * sn, e.transform.position[1], tz - dx * sn + dz * c];
    const m = { ...e, transform: { ...e.transform, position: pos, rotation: qmul(yq, e.transform.rotation as Q) } } as Entity;
    moved.set(e.id, m);
    minY = Math.min(minY, rootBox(m).min[1]);
  }
  const lift = groundY - minY;
  for (const [id, m] of moved) moved.set(id, { ...m, transform: { ...m.transform, position: [m.transform.position[0], m.transform.position[1] + lift, m.transform.position[2]] } } as Entity);

  // Clear-area check against the target's top-level objects.
  const overlaps: string[] = [];
  const targetRoots = Object.values(tState.entities).filter((e) => e.parent === null && e.type !== "terrainFeature" && e.type !== "water" && !e.pending);
  for (const m of moved.values()) {
    const box = rootBox(m);
    const shrunk = { min: [box.min[0] + 0.05, box.min[1] + 0.05, box.min[2] + 0.05] as V3, max: [box.max[0] - 0.05, box.max[1] - 0.05, box.max[2] - 0.05] as V3 };
    for (const t of targetRoots) if (overlap(shrunk, rootBox(t)) && !overlaps.includes(t.id)) overlaps.push(t.id);
  }

  const adds: EntityContent[] = order.map((id) => {
    const e = moved.get(id) ?? ents[id]!;
    const ct = contentOf(e);
    return {
      ...ct,
      id: idMap[id]!,
      parent: e.parent ? (idMap[e.parent] ?? null) : null,
      behaviours: e.behaviours.map((b) => ({ ...b, params: remapParams(b.params as Record<string, unknown>) as typeof b.params })),
    } as EntityContent;
  });
  return {
    importId,
    source,
    rootIds: roots.map((id) => idMap[id]!),
    oldIds: order,
    idMap,
    adds,
    blobs,
    assets,
    placement: { position: [tx, groundY, tz], yawDeg: yaw, groundY, clear: overlaps.length === 0, overlaps },
    bytes,
  };
}

/** Hash-verified read of a source dependency; a corrupt stored blob is a typed refusal, not a 500 "internal". */
async function readSourceBlob(disk: WorldDisk, hash: string, kind: BlobKind): Promise<Uint8Array> {
  try {
    return await disk.getBlob(hash, kind);
  } catch (err) {
    if (err instanceof IntegrityError) throw new ApiError(500, "integrityError", "A dependency of the selection is corrupt in its source and was not copied.", { hash });
    if (err instanceof NotFoundError) throw new ApiError(409, "conflict", "A dependency of the selection is missing from its source.", { hash });
    throw err;
  }
}

function isAncestor(ents: Record<string, Entity>, anc: string, id: string): boolean {
  let p = ents[id]?.parent ?? null;
  for (let i = 0; p && i < 64; i++) {
    if (p === anc) return true;
    p = ents[p]?.parent ?? null;
  }
  return false;
}

export interface ImportRow {
  id: string;
  worldId: string;
  branchId: string;
  createdBy: string | null;
  status: ImportDto["status"];
  sourceWorldId: string;
  sourceBranchId: string;
  sourceRevision: number;
  sourceRevisionId: string | null;
  sourceReleaseId: string | null;
  sourceCreatorName: string | null;
  sourceTitle: string | null;
  entityIds: string[];
  rootIds: string[];
  detail: { idMap: Record<string, string>; blobs: ImportDto["blobs"]; placement: ImportDto["placement"]; budgets: ImportDto["budgets"]; request: ImportBody; adds: EntityContent[] };
  appliedRevision: number | null;
  operationId: string | null;
  createdAt: Date;
}

export const IMPORT_COLS = `id, world_id AS "worldId", branch_id AS "branchId", created_by AS "createdBy", status, source_world_id AS "sourceWorldId",
  source_branch_id AS "sourceBranchId", source_revision AS "sourceRevision", source_revision_id AS "sourceRevisionId", source_release_id AS "sourceReleaseId",
  source_creator_name AS "sourceCreatorName", source_title AS "sourceTitle", entity_ids AS "entityIds", root_ids AS "rootIds", detail,
  applied_revision AS "appliedRevision", operation_id AS "operationId", created_at AS "createdAt"`;

export function importDto(r: ImportRow): ImportDto {
  return {
    importId: r.id,
    status: r.status,
    worldId: r.worldId,
    branchId: r.branchId,
    source: { worldId: r.sourceWorldId, branchId: r.sourceBranchId, revision: r.sourceRevision, revisionId: r.sourceRevisionId ?? "", checkpointId: null, releaseId: r.sourceReleaseId, creatorName: r.sourceCreatorName, title: r.sourceTitle ?? "" },
    rootIds: r.rootIds,
    entityIds: Object.values(r.detail.idMap ?? {}),
    idMap: r.detail.idMap ?? {},
    blobs: r.detail.blobs ?? [],
    placement: r.detail.placement,
    budgets: r.detail.budgets,
    appliedRevision: r.appliedRevision,
    operationId: r.operationId,
    preview: r.detail.adds ?? [],
    createdAt: r.createdAt.toISOString(),
  };
}

export async function getImport(db: Db, worldId: string, importId: string): Promise<ImportRow | null> {
  const r = await db.query<ImportRow>(`SELECT ${IMPORT_COLS} FROM imports WHERE world_id = $1 AND id = $2`, [worldId, importId]);
  return r.rows[0] ?? null;
}

async function commitAdds(s: WorldServices, world: WorldRow, branchId: string, actor: { userId: string; role: Role }, p: { importId: string; label: string; adds: EntityContent[]; assets: CommitAsset[]; attribution: { worldId: string; title: string; authorName: string } | null; requireClear: boolean }): Promise<{ revision: number; operationId: string; overlaps: string[] }> {
  return withHost(s, world.id, branchId, async (host) => {
    const head = host.service.head;
    const st = host.service.state;
    // Re-check the clear area against the LIVE state (it may have changed since the preview).
    const overlaps: string[] = [];
    if (p.requireClear) {
      const live = Object.values(st.entities).filter((e) => e.parent === null && e.type !== "terrainFeature" && e.type !== "water" && !e.pending);
      for (const a of p.adds.filter((x) => x.parent === null)) {
        const box = rootBox(a);
        const shrunk = { min: [box.min[0] + 0.05, box.min[1] + 0.05, box.min[2] + 0.05] as V3, max: [box.max[0] - 0.05, box.max[1] - 0.05, box.max[2] - 0.05] as V3 };
        for (const t of live) if (overlap(shrunk, rootBox(t)) && !overlaps.includes(t.id)) overlaps.push(t.id);
      }
      if (overlaps.length) return { revision: head.revision, operationId: "", overlaps };
    }
    const operationId = `op_${p.importId.replace(/-/g, "_")}`.slice(0, 64);
    const proposal = {
      schemaVersion: 1,
      operationId,
      worldId: world.id,
      branchId,
      baseRevision: head.revision,
      label: p.label.slice(0, 140),
      reads: [],
      changes: p.adds.map((entity) => ({ op: "add", entity }) as Change),
      actor: { userId: actor.userId, role: actor.role, via: "manual" },
    } as unknown as AttributedProposal;
    if (p.attribution) host.service.addAttribution(p.attribution);
    const [r] = await host.commit([proposal], p.assets);
    if (!r || (r.status !== "committed" && r.status !== "duplicate")) {
      throw new ApiError(409, "conflict", "The import could not be applied.", { status: r?.status, ...(r && "errors" in r ? { errors: r.errors.slice(0, 10) } : {}) });
    }
    return { revision: r.revision, operationId, overlaps: [] };
  });
}

export async function startImport(db: Db, s: WorldServices, limits: BranchingLimits, input: { world: WorldRow; branchId: string; userId: string; role: Role; body: ImportBody }): Promise<ImportRow> {
  const source = await resolveSource(db, s, input.userId, input.body.source);
  if (source.worldId === input.world.id && !source.releaseId) {
    // Same world: still fine (duplicate an object from an older version), ids are remapped.
  }
  const importId = newId("imp");
  const targetDisk = s.storage.open(input.world.storageDiskId);
  const targetState = await withHost(s, input.world.id, input.branchId, async (host) => host.service.state);
  const p = await plan(s, limits, importId, source, input.body, { state: targetState, disk: targetDisk });
  const budgets = { entities: p.adds.length, bytes: p.bytes, maxEntities: limits.importMaxEntities, maxBytes: limits.importMaxBytes };
  const detail = { idMap: p.idMap, blobs: p.blobs.map((b) => ({ hash: b.hash, kind: b.kind, copied: b.copied })), placement: p.placement, budgets, request: input.body, adds: p.adds };
  await db.query(
    `INSERT INTO imports (id, world_id, branch_id, created_by, status, source_world_id, source_branch_id, source_revision, source_revision_id, source_release_id, source_creator_name, source_title, entity_ids, root_ids, detail)
     VALUES ($1, $2, $3, $4, 'preview', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [importId, input.world.id, input.branchId, input.userId, source.worldId, source.branchId, source.revision, source.revisionId, source.releaseId, source.creatorName, source.title.slice(0, 80), p.oldIds, p.rootIds, JSON.stringify(detail)],
  );
  if (input.body.mode === "apply") {
    if (!p.placement.clear) {
      await db.query(`UPDATE imports SET status = 'failed', updated_at = now() WHERE id = $1`, [importId]);
      throw new ApiError(409, "conflict", "The target area is not clear.", { overlaps: p.placement.overlaps, importId });
    }
    await applyPlanned(db, s, input.world, input.branchId, { userId: input.userId, role: input.role }, importId, p.adds, p.assets, source);
  }
  return (await getImport(db, input.world.id, importId))!;
}

async function applyPlanned(db: Db, s: WorldServices, world: WorldRow, branchId: string, actor: { userId: string; role: Role }, importId: string, adds: EntityContent[], assets: CommitAsset[], source: Pick<SourceView, "worldId" | "branchId" | "revision" | "releaseId" | "title" | "creatorName">): Promise<void> {
  const root = adds.find((a) => a.parent === null);
  const r = await commitAdds(s, world, branchId, actor, {
    importId,
    label: `Imported ${root ? `"${root.name}"` : "objects"} from "${source.title}"`,
    adds,
    assets,
    attribution: { worldId: source.worldId, title: source.title, authorName: source.creatorName ?? "Someone" },
    requireClear: true,
  });
  if (r.overlaps.length) throw new ApiError(409, "conflict", "The target area is not clear.", { overlaps: r.overlaps, importId });
  await db.tx(async (c) => {
    await c.query(`UPDATE imports SET status = 'applied', applied_revision = $2, operation_id = $3, updated_at = now() WHERE id = $1`, [importId, r.revision, r.operationId]);
    // Per-entity attribution (GET /api/worlds/:worldId/imports): every entity this import added.
    await c.query(
      `INSERT INTO entity_imports (world_id, branch_id, entity_id, import_id, source_world_id, source_branch_id, source_revision, source_release_id, source_title, imported_by, applied_revision)
       SELECT $1, $2, e, $4, $5, $6, $7, $8, $9, $10, $11 FROM unnest($3::text[]) AS e
       ON CONFLICT DO NOTHING`,
      [world.id, branchId, adds.map((a) => a.id), importId, source.worldId, source.branchId, source.revision, source.releaseId, source.title.slice(0, 80), actor.userId, r.revision],
    );
  });
}

export interface EntityImportRow {
  entityId: string;
  importId: string;
  sourceWorldId: string;
  sourceReleaseId: string | null;
  sourceTitle: string;
  sourceRevision: number;
  importedBy: string | null;
  importedByName: string | null;
  at: Date;
}

/** Per-entity import attribution of a branch, newest first. */
export async function listEntityImports(db: Db, worldId: string, branchId: string, limit = 2000): Promise<EntityImportRow[]> {
  const r = await db.query<EntityImportRow>(
    `SELECT ei.entity_id AS "entityId", ei.import_id AS "importId", ei.source_world_id AS "sourceWorldId", ei.source_release_id AS "sourceReleaseId",
            ei.source_title AS "sourceTitle", ei.source_revision AS "sourceRevision", ei.imported_by AS "importedBy", u.display_name AS "importedByName", ei.created_at AS at
     FROM entity_imports ei LEFT JOIN users u ON u.id = ei.imported_by
     WHERE ei.world_id = $1 AND ei.branch_id = $2 ORDER BY ei.created_at DESC, ei.entity_id LIMIT $3`,
    [worldId, branchId, limit],
  );
  return r.rows;
}

/** Apply a previewed import (recomputes dependency bytes from the source; re-checks the area). */
export async function applyImport(db: Db, s: WorldServices, limits: BranchingLimits, input: { world: WorldRow; row: ImportRow; userId: string; role: Role }): Promise<ImportRow> {
  if (input.row.status !== "preview") throw new ApiError(409, "conflict", `This import is ${input.row.status}.`);
  const source = await resolveSource(db, s, input.userId, input.row.detail.request.source);
  const assets: CommitAsset[] = [];
  const targetDisk = s.storage.open(input.world.storageDiskId);
  for (const b of input.row.detail.blobs) {
    if (await targetDisk.hasBlob(b.hash, b.kind as BlobKind)) continue;
    assets.push({ kind: b.kind as BlobKind, bytes: await readSourceBlob(source.disk, b.hash, b.kind as BlobKind), expectedHash: b.hash });
  }
  void limits;
  await applyPlanned(db, s, input.world, input.row.branchId, { userId: input.userId, role: input.role }, input.row.id, input.row.detail.adds, assets, source);
  return (await getImport(db, input.world.id, input.row.id))!;
}

export async function rejectImport(db: Db, row: ImportRow): Promise<void> {
  if (row.status !== "preview") throw new ApiError(409, "conflict", `This import is ${row.status}.`);
  await db.query(`UPDATE imports SET status = 'rejected', updated_at = now() WHERE id = $1`, [row.id]);
}

/** Return to the original: delete the imported roots (cascade) as a new, normal revision. */
export async function revertImport(db: Db, s: WorldServices, input: { world: WorldRow; row: ImportRow; userId: string; role: Role }): Promise<ImportRow> {
  if (input.row.status !== "applied") throw new ApiError(409, "conflict", `This import is ${input.row.status}.`);
  const operationId = `op_${input.row.id.replace(/-/g, "_")}_rv`.slice(0, 64);
  await withHost(s, input.world.id, input.row.branchId, async (host) => {
    const present = input.row.rootIds.filter((id) => host.service.state.entities[id]);
    if (present.length === 0) return;
    const proposal = {
      schemaVersion: 1,
      operationId,
      worldId: input.world.id,
      branchId: input.row.branchId,
      baseRevision: host.service.head.revision,
      label: `Removed imported objects from "${input.row.sourceTitle ?? "another world"}"`,
      reads: [],
      changes: present.map((id) => ({ op: "delete", id, cascade: true }) as Change),
      actor: { userId: input.userId, role: input.role, via: "manual" },
    } as unknown as AttributedProposal;
    const [r] = await host.commit([proposal]);
    if (!r || (r.status !== "committed" && r.status !== "duplicate")) throw new ApiError(409, "conflict", "The imported objects could not be removed.", { status: r?.status });
  });
  await db.tx(async (c) => {
    await c.query(`UPDATE imports SET status = 'reverted', revert_operation_id = $2, updated_at = now() WHERE id = $1`, [input.row.id, operationId]);
    await c.query(`DELETE FROM entity_imports WHERE import_id = $1`, [input.row.id]);
  });
  return (await getImport(db, input.world.id, input.row.id))!;
}
