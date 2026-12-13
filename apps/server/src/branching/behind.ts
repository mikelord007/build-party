/**
 * "Behind the world" additions for branching: storage provenance (local vs cloud, branch), the
 * fork/remix ancestry chain with exact versions, checkpoint timings of recent saves, alternatives
 * fan-out sandboxes, and releases. Ancestors the caller cannot open are redacted (no id/title).
 */
import type { AppContext } from "../context.js";
import type { WorldRow } from "../db/repos/worlds.js";
import { resolveWorldAccess } from "../worlds/authorize.js";
import { storageOf } from "./common.js";

export interface BehindBranchingDto {
  worldId: string;
  branchId: string;
  provenance: {
    storage: "local" | "archil";
    label: string;
    diskLocator: string;
    providerBranch: string | null;
    /** How this world's storage was made: original disk, provider branch of a parent disk, or a copy. */
    storageMode: "origin" | "branch" | "copy";
  };
  ancestry: Array<{
    kind: "fork" | "remix";
    redacted: boolean;
    worldId: string | null;
    title: string;
    sourceRevision: number;
    sourceRevisionId: string | null;
    sourceCheckpointId: string | null;
    sourceReleaseId: string | null;
    storageMode: string | null;
    timings: Record<string, number> | null;
    at: string;
  }>;
  saves: Array<{ saveId: string; label: string | null; kind: string; revision: number; provider: string | null; providerCheckpoint: string | null; timings: Record<string, number> | null; createdAt: string }>;
  forks: { children: number };
  alternatives: Array<{ setId: string; kind: string; status: string; provider: string; fanout: Record<string, unknown>; variants: number; createdAt: string }>;
  releases: Array<{ releaseId: string; title: string; revision: number; visibility: string; remixAllowed: boolean; playCount: number; fileCount: number | null; totalBytes: number | null; format: string | null; publishedAt: string; unpublishedAt: string | null }>;
  storageOperations: unknown[];
}

export async function behindBranching(ctx: AppContext, world: WorldRow, branchId: string, userId: string): Promise<BehindBranchingDto> {
  const db = ctx.db;
  const st = storageOf(world);
  const ancestry: BehindBranchingDto["ancestry"] = [];
  let cur = world.id;
  let ownMode: string | null = null;
  const seen = new Set<string>([cur]);
  for (let i = 0; i < 32; i++) {
    const r = await db.query<{ source: string; kind: "fork" | "remix"; rev: number; rid: string | null; cp: string | null; rel: string | null; mode: string | null; timings: Record<string, number> | null; at: Date }>(
      `SELECT source_world_id AS source, kind, source_revision AS rev, source_revision_id AS rid, source_checkpoint_id AS cp, source_release_id AS rel,
              storage_mode AS mode, timings, created_at AS at FROM lineage WHERE child_world_id = $1 LIMIT 1`,
      [cur],
    );
    const l = r.rows[0];
    if (!l) break;
    if (i === 0) ownMode = l.mode;
    const access = await resolveWorldAccess(db, l.source, userId);
    const t = access ? await db.query<{ title: string }>(`SELECT title FROM worlds WHERE id = $1`, [l.source]) : null;
    ancestry.push({
      kind: l.kind,
      redacted: !access,
      worldId: access ? l.source : null,
      title: access ? (t?.rows[0]?.title ?? "World") : "Private world",
      sourceRevision: l.rev,
      sourceRevisionId: access ? l.rid : null,
      sourceCheckpointId: access ? l.cp : null,
      sourceReleaseId: l.rel,
      storageMode: l.mode,
      timings: i === 0 ? l.timings : null,
      at: l.at.toISOString(),
    });
    if (seen.has(l.source)) break;
    seen.add(l.source);
    cur = l.source;
  }

  const saves = await db.query<{ id: string; name: string | null; kind: string; revision: number; provider: string | null; pc: string | null; timings: Record<string, number> | null; at: Date }>(
    `SELECT id, name, kind, revision, provider, provider_checkpoint AS pc, timings, created_at AS at FROM checkpoints
     WHERE world_id = $1 AND branch_id = $2 AND manifest_hash IS NOT NULL ORDER BY created_at DESC LIMIT 10`,
    [world.id, branchId],
  );
  const forks = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM lineage l JOIN worlds w ON w.id = l.child_world_id WHERE l.source_world_id = $1 AND w.deleted_at IS NULL`, [world.id]);
  const alts = await db.query<{ id: string; kind: string; status: string; provider: string; fanout: Record<string, unknown>; n: number; at: Date }>(
    `SELECT id, kind, status, provider, fanout, jsonb_array_length(variants)::int AS n, created_at AS at FROM alternative_sets
     WHERE world_id = $1 AND branch_id = $2 AND created_by = $3 ORDER BY created_at DESC LIMIT 5`,
    [world.id, branchId, userId],
  );
  const rels = await db.query<{ id: string; title: string; revision: number; visibility: string; remix: string; play: string; files: number | null; bytes: string | null; format: string | null; at: Date; un: Date | null }>(
    `SELECT id, title, revision, visibility, remix, play_count AS play, file_count AS files, total_bytes AS bytes, format, published_at AS at, unpublished_at AS un
     FROM releases WHERE world_id = $1 ORDER BY published_at DESC LIMIT 10`,
    [world.id],
  );
  const s = ctx.services;
  return {
    worldId: world.id,
    branchId,
    provenance: {
      storage: st.provider,
      label: st.provider === "archil" ? (st.branch ? `Cloud disk (Archil), branch ${st.branch}` : "Cloud disk (Archil)") : "Local disk on this server (not Archil)",
      diskLocator: world.storageDiskId,
      providerBranch: st.branch,
      storageMode: ownMode === "branch" ? "branch" : ownMode === "copy" ? "copy" : "origin",
    },
    ancestry,
    saves: saves.rows.map((r) => ({ saveId: r.id, label: r.name, kind: r.kind, revision: r.revision, provider: r.provider, providerCheckpoint: r.pc, timings: r.timings, createdAt: r.at.toISOString() })),
    forks: { children: forks.rows[0]?.n ?? 0 },
    alternatives: alts.rows.map((r) => ({ setId: r.id, kind: r.kind, status: r.status, provider: r.provider, fanout: r.fanout, variants: r.n, createdAt: r.at.toISOString() })),
    releases: rels.rows.map((r) => ({
      releaseId: r.id,
      title: r.title,
      revision: r.revision,
      visibility: r.visibility,
      remixAllowed: r.remix !== "none",
      playCount: Number(r.play),
      fileCount: r.files,
      totalBytes: r.bytes === null ? null : Number(r.bytes),
      format: r.format,
      publishedAt: r.at.toISOString(),
      unpublishedAt: r.un ? r.un.toISOString() : null,
    })),
    storageOperations: s ? s.storage.recorder.tail(40, world.storageDiskId) : [],
  };
}
