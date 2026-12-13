/**
 * Named saves: pin the committed revision, flush the branch writer, take a provider checkpoint of
 * the world disk (or branch) and record which logical revision (and exact manifest hash) it holds.
 */
import type { SaveRecord } from "@buildparty/archil";
import type { SaveDto } from "@buildparty/protocol";
import type { Queryable } from "../db/db.js";
import type { WorldRow } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import type { WorldServices } from "../services.js";
import { newId, thumbnailUrl, withHost } from "./common.js";

export interface SaveRow {
  id: string;
  worldId: string;
  branchId: string;
  revision: number;
  revisionId: string;
  kind: "named_save" | "checkpoint";
  name: string;
  note: string | null;
  createdBy: string | null;
  authorName: string | null;
  createdVia: string;
  manifestHash: string | null;
  provider: string | null;
  providerCheckpoint: string | null;
  storageLocator: string | null;
  thumbnailHash: string | null;
  revisionThumbnail: string | null;
  timings: SaveDto["timings"];
  createdAt: Date;
}

export const SAVE_COLS = `c.id, c.world_id AS "worldId", c.branch_id AS "branchId", c.revision, c.revision_id AS "revisionId", c.kind, c.name, c.note,
  c.created_by AS "createdBy", u.display_name AS "authorName", c.created_via AS "createdVia", c.manifest_hash AS "manifestHash", c.provider,
  c.provider_checkpoint AS "providerCheckpoint", c.storage_locator AS "storageLocator", c.thumbnail_hash AS "thumbnailHash",
  v.thumbnail_hash AS "revisionThumbnail", c.timings, c.created_at AS "createdAt"`;

export const SAVE_FROM = `checkpoints c LEFT JOIN users u ON u.id = c.created_by LEFT JOIN revisions v ON v.world_id = c.world_id AND v.branch_id = c.branch_id AND v.number = c.revision`;

export function saveDto(r: SaveRow): SaveDto {
  const thumb = r.thumbnailHash ?? r.revisionThumbnail;
  return {
    saveId: r.id,
    worldId: r.worldId,
    branchId: r.branchId,
    revision: r.revision,
    revisionId: r.revisionId,
    manifestHash: r.manifestHash ?? "",
    label: r.name,
    note: r.note,
    kind: r.kind,
    author: r.createdBy ? { userId: r.createdBy, displayName: r.authorName ?? "Someone" } : null,
    thumbnail: thumb ? { hash: thumb, url: thumbnailUrl(r.worldId, r.branchId, r.revision) } : null,
    provider: r.provider === "archil" ? "archil" : "local",
    createdAt: r.createdAt.toISOString(),
    timings: r.timings ?? null,
  };
}

export async function getSave(q: Queryable, worldId: string, saveId: string): Promise<SaveRow | null> {
  const r = await q.query<SaveRow>(`SELECT ${SAVE_COLS} FROM ${SAVE_FROM} WHERE c.world_id = $1 AND c.id = $2 AND c.manifest_hash IS NOT NULL`, [worldId, saveId]);
  return r.rows[0] ?? null;
}

export interface CreatedSave {
  row: SaveRow;
  record: SaveRecord;
  ms: number;
}

/**
 * Create a named save of `world`/`branchId`. Without `revision`, the head is pinned AFTER the
 * branch writer drained (every accepted edit is durable and included).
 */
export async function createNamedSave(
  db: Queryable,
  s: WorldServices,
  input: { world: WorldRow; branchId: string; revision?: number | undefined; label: string; note?: string | undefined; userId: string; via: "manual" | "agent"; kind: "named_save" | "checkpoint"; thumbnail?: string | undefined },
): Promise<CreatedSave> {
  const t0 = performance.now();
  const { world, branchId } = input;
  let pinned: { revision: number; revisionId: string };
  if (input.revision === undefined) {
    pinned = await withHost(s, world.id, branchId, async (h) => {
      const head = h.service.head;
      if (!head.revisionId || head.revision < 1) throw new ApiError(409, "conflict", "This world has no committed revision yet.");
      return { revision: head.revision, revisionId: head.revisionId };
    });
  } else {
    const r = await db.query<{ id: string }>(`SELECT id FROM revisions WHERE world_id = $1 AND branch_id = $2 AND number = $3`, [world.id, branchId, input.revision]);
    const id = r.rows[0]?.id;
    if (!id) throw new ApiError(404, "revisionNotFound", "That revision does not exist.");
    pinned = { revision: input.revision, revisionId: id };
  }
  if (input.thumbnail) {
    const ok = await s.storage.open(world.storageDiskId).hasBlob(input.thumbnail, "preview");
    if (!ok) throw new ApiError(400, "invalidRequest", "Upload the thumbnail first (unknown thumbnail hash).");
  }
  const disk = s.storage.open(world.storageDiskId);
  const saveId = newId("sv");
  let record: SaveRecord;
  try {
    record = await disk.createSave({ checkpointId: saveId, name: input.label, revisionId: pinned.revisionId, createdBy: input.userId, createdVia: input.via, ...(input.note ? { note: input.note } : {}) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/checkpoint support/i.test(msg)) throw new ApiError(503, "storageUnavailable", "Named saves are not available on this storage right now.");
    throw err;
  }
  await db.query(
    `INSERT INTO checkpoints (id, world_id, branch_id, revision, revision_id, kind, name, note, created_by, created_via, manifest_hash, provider, provider_checkpoint, storage_locator, thumbnail_hash, timings)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      saveId,
      world.id,
      branchId,
      pinned.revision,
      pinned.revisionId,
      input.kind,
      input.label,
      input.note ?? null,
      input.userId,
      input.via,
      record.manifestHash,
      record.provider.provider,
      record.provider.checkpointName,
      world.storageDiskId,
      input.thumbnail ?? null,
      record.provider.timings ? JSON.stringify(record.provider.timings) : null,
    ],
  );
  const row = await getSave(db, world.id, saveId);
  return { row: row!, record, ms: Math.round(performance.now() - t0) };
}
