/**
 * Fork World: an independent, writable copy of a world at an exact saved version.
 *
 * Storage: a provider BRANCH of the source disk cut from the save's checkpoint (`fromBranch` when
 * the source is itself a fork). Branch identity is proven before anything uses it
 * (`WorldDisk.branchFromSave`: the saved manifest hash reads back from the branch, a marker written
 * to the branch reads back from it, and the parent does NOT see the marker), so writes can never
 * silently land on the parent's root. The fork then gets its OWN world id, base revision (same
 * content, new manifest naming the fork), world.json, database head, membership (forker = owner),
 * room, jobs, saves and history. Nothing is written to the parent: the parent's files stay
 * byte-identical and its live sessions are untouched.
 */
import { createId, type RevisionManifest, type WorldIndex } from "@buildparty/protocol";
import { WorldDisk } from "@buildparty/archil";
import type { ForkResultDto } from "@buildparty/protocol";
import type { Db, Queryable } from "../db/db.js";
import type { WorldRow } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import type { WorldServices } from "../services.js";
import { formatDiskLocator } from "../storage/disk-storage.js";
import { type BranchingLimits, capExceeded, countToday, newId, storageOf } from "./common.js";
import { createNamedSave, getSave } from "./saves.js";

export const MAIN = "main";

export interface DerivedWorldInput {
  /** New world id. */
  worldId: string;
  title: string;
  description: string;
  ownerId: string;
  /** Disk/branch the derived world lives on (already holding every blob of `base`). */
  disk: WorldDisk;
  storage: { provider: string; locator: string; region: string | null };
  /** Content to adopt as the derived world's first revision. */
  base: RevisionManifest;
  knownHashes: string[];
  attribution: RevisionManifest["attribution"];
  authorship: RevisionManifest["authorship"];
  lineage: {
    kind: "fork" | "remix";
    sourceWorldId: string;
    sourceBranchId: string;
    sourceRevision: number;
    sourceRevisionId: string;
    sourceReleaseId: string | null;
    sourceCheckpointId: string | null;
    storageMode: "branch" | "copy";
  };
  label: string;
  timings: Record<string, number>;
}

/**
 * Adopt `base` as revision `base.revision` of a NEW world on `disk`: immutable manifest naming the
 * new world (same snapshots / terrain / assets — nothing is copied), world.json, then the database
 * rows (world, main branch head, revision, owner membership, lineage) in one transaction.
 */
export async function createDerivedWorld(db: Db, d: DerivedWorldInput): Promise<{ revision: number; revisionId: string; manifestHash: string }> {
  const revisionId = createId("revision");
  const createdAt = new Date().toISOString();
  const manifest: RevisionManifest = {
    ...d.base,
    worldId: d.worldId,
    branchId: MAIN,
    revisionId,
    parentRevisionId: null,
    operationIds: [],
    attribution: d.attribution,
    authorship: d.authorship,
    createdAt,
    checksums: {},
  };
  const written = await d.disk.writeRevision(
    manifest,
    { schemaVersion: 1, kind: "operations", worldId: d.worldId, branchId: MAIN, fromRevision: manifest.revision, toRevision: manifest.revision, operations: [] },
    { updateIndex: false, knownHashes: d.knownHashes },
  );
  const index: WorldIndex = {
    schemaVersion: 1,
    kind: "world",
    worldId: d.worldId,
    title: d.title,
    description: d.description,
    ownerId: d.ownerId,
    createdAt,
    defaultBranch: MAIN,
    branches: [{ branchId: MAIN, head: { revision: manifest.revision, revisionId }, createdFrom: null }],
    lineage: {
      kind: d.lineage.kind,
      source: {
        worldId: d.lineage.sourceWorldId,
        branchId: d.lineage.sourceBranchId,
        revision: d.lineage.sourceRevision,
        revisionId: d.lineage.sourceRevisionId,
        ...(d.lineage.sourceReleaseId ? { releaseId: d.lineage.sourceReleaseId } : {}),
      },
      createdBy: d.ownerId,
      createdAt,
    },
  };
  await d.disk.writeWorldIndex(index);
  // Re-read before the world becomes visible: the adopted manifest must come back from THIS disk/branch.
  const back = await d.disk.readRevision(revisionId);
  if (back.manifestHash !== written.manifestHash) throw new Error("derived world manifest did not read back identically");

  await db.tx(async (c) => {
    await c.query(
      `INSERT INTO worlds (id, title, description, owner_id, start_empty, storage_provider, storage_disk_id, storage_region) VALUES ($1, $2, $3, $4, false, $5, $6, $7)`,
      [d.worldId, d.title, d.description, d.ownerId, d.storage.provider, d.storage.locator, d.storage.region],
    );
    await c.query(
      `INSERT INTO world_branches (world_id, id, name, head_revision, head_revision_id, head_manifest_hash, source_checkpoint_id, created_by)
       VALUES ($1, $2, 'Main', $3, $4, $5, $6, $7)`,
      [d.worldId, MAIN, manifest.revision, revisionId, written.manifestHash, d.lineage.sourceCheckpointId, d.ownerId],
    );
    await c.query(
      `INSERT INTO revisions (world_id, branch_id, number, id, manifest_hash, parent_number, operation_ids, author_id, label) VALUES ($1, $2, $3, $4, $5, NULL, '{}', $6, $7)`,
      [d.worldId, MAIN, manifest.revision, revisionId, written.manifestHash, d.ownerId, d.label.slice(0, 140)],
    );
    await c.query(`INSERT INTO memberships (world_id, user_id, role, granted_by) VALUES ($1, $2, 'owner', $2)`, [d.worldId, d.ownerId]);
    await c.query(
      `INSERT INTO lineage (child_world_id, child_branch_id, kind, source_world_id, source_branch_id, source_revision, source_revision_id, source_release_id, created_by, source_checkpoint_id, storage_mode, storage_locator, timings)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        d.worldId,
        MAIN,
        d.lineage.kind,
        d.lineage.sourceWorldId,
        d.lineage.sourceBranchId,
        d.lineage.sourceRevision,
        d.lineage.sourceRevisionId,
        d.lineage.sourceReleaseId,
        d.ownerId,
        d.lineage.sourceCheckpointId,
        d.lineage.storageMode,
        d.storage.locator,
        JSON.stringify(d.timings),
      ],
    );
  });
  return { revision: manifest.revision, revisionId, manifestHash: written.manifestHash };
}

export async function forksToday(q: Queryable, userId: string): Promise<number> {
  return countToday(q, `SELECT count(*)::int AS n FROM lineage WHERE created_by = $1 AND created_at > now() - interval '1 day'`, [userId]);
}

/** Fork `source` (branch `branchId`) from a named save, or auto-save the head first. */
export async function forkWorld(
  db: Db,
  s: WorldServices,
  limits: BranchingLimits,
  input: { source: WorldRow; branchId: string; saveId?: string | undefined; title?: string | undefined; userId: string },
): Promise<ForkResultDto> {
  const t: Record<string, number> = {};
  const mark = async <T>(k: string, f: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    try {
      return await f();
    } finally {
      t[k] = Math.round(performance.now() - t0);
    }
  };
  if ((await forksToday(db, input.userId)) >= limits.forksPerDay) throw capExceeded("forks", limits.forksPerDay);
  const { source, branchId } = input;
  let save = input.saveId ? await getSave(db, source.id, input.saveId) : null;
  if (input.saveId && (!save || save.branchId !== branchId)) throw new ApiError(404, "notFound", "That save does not exist.");
  if (!save) {
    const created = await mark("autoSave", () => createNamedSave(db, s, { world: source, branchId, label: "Auto-save before fork", userId: input.userId, via: "manual", kind: "checkpoint" }));
    save = created.row;
  }
  const sourceDisk = s.storage.open(source.storageDiskId);
  const st = storageOf(source);
  const branchName = newId("bpf");
  const { disk } = await mark("branchCreateAndVerify", () => sourceDisk.branchFromSave(save!.id, branchName));
  const { manifest: base, manifestHash: baseHash } = await mark("readBase", () => disk.readRevision(save!.revisionId));
  if (baseHash !== save.manifestHash) throw new ApiError(500, "integrityError", "The fork does not contain the saved version.");
  const worldId = createId("world");
  const title = (input.title ?? `${source.title} (fork)`).slice(0, 80);
  const locator = formatDiskLocator(st.diskId, branchName);
  const adopted = await mark("adopt", () =>
    createDerivedWorld(db, {
      worldId,
      title,
      description: source.description,
      ownerId: input.userId,
      disk,
      storage: { provider: source.storageProvider, locator, region: source.storageRegion },
      base,
      knownHashes: WorldDisk.manifestRefs(base).map((r) => r.hash),
      attribution: base.attribution,
      authorship: base.authorship,
      lineage: {
        kind: "fork",
        sourceWorldId: source.id,
        sourceBranchId: branchId,
        sourceRevision: save!.revision,
        sourceRevisionId: save!.revisionId,
        sourceReleaseId: null,
        sourceCheckpointId: save!.id,
        storageMode: "branch",
      },
      label: `Forked from "${source.title}" at revision ${save!.revision}`,
      timings: t,
    }),
  );
  return {
    worldId,
    branchId: MAIN,
    revision: adopted.revision,
    revisionId: adopted.revisionId,
    manifestHash: adopted.manifestHash,
    kind: "fork",
    storage: { provider: st.provider, mode: "branch", branch: branchName },
    source: { worldId: source.id, branchId, revision: save.revision, revisionId: save.revisionId, checkpointId: save.id, releaseId: null },
    timings: t,
  };
}
