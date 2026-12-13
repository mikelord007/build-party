import { ContentHash, createId } from "@buildparty/protocol";
import type pg from "pg";
import type { Db, Queryable } from "../db.js";

// ---------------------------------------------------------------------------------------------
// Writer lease (one room process per world/branch may advance the head)
// ---------------------------------------------------------------------------------------------

export type AcquireLeaseResult =
  | { acquired: true; fencingToken: number; expiresAt: Date }
  | { acquired: false; holderId: string | null; expiresAt: Date | null; reason: "held" | "branchNotFound" };

/**
 * Acquire the writer lease for a branch when it is free, expired, or already ours. Every acquisition
 * increments the fencing token (monotonic per branch), so anything still holding an older token is
 * fenced off from `advanceHead`. Times use the database clock.
 */
export async function acquireWriterLease(
  q: Queryable,
  a: { worldId: string; branchId: string; holderId: string; ttlMs: number },
): Promise<AcquireLeaseResult> {
  const r = await q.query<{ fencingToken: number; expiresAt: Date }>(
    `UPDATE world_branches
       SET lease_holder = $3, lease_fencing_token = lease_fencing_token + 1,
           lease_expires_at = now() + ($4::bigint * interval '1 millisecond'), updated_at = now()
     WHERE world_id = $1 AND id = $2
       AND (lease_holder IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= now() OR lease_holder = $3)
     RETURNING lease_fencing_token AS "fencingToken", lease_expires_at AS "expiresAt"`,
    [a.worldId, a.branchId, a.holderId, a.ttlMs],
  );
  if (r.rows[0]) return { acquired: true, ...r.rows[0] };
  const cur = await q.query<{ holderId: string | null; expiresAt: Date | null }>(
    `SELECT lease_holder AS "holderId", lease_expires_at AS "expiresAt" FROM world_branches WHERE world_id = $1 AND id = $2`,
    [a.worldId, a.branchId],
  );
  if (!cur.rows[0]) return { acquired: false, holderId: null, expiresAt: null, reason: "branchNotFound" };
  return { acquired: false, ...cur.rows[0], reason: "held" };
}

/**
 * Extend our lease. Succeeds only while the token is still the current one (nobody took over), even
 * if the TTL lapsed in between; `advanceHead` additionally requires an unexpired lease.
 */
export async function renewWriterLease(
  q: Queryable,
  a: { worldId: string; branchId: string; holderId: string; fencingToken: number; ttlMs: number },
): Promise<{ renewed: true; expiresAt: Date } | { renewed: false }> {
  const r = await q.query<{ expiresAt: Date }>(
    `UPDATE world_branches SET lease_expires_at = now() + ($5::bigint * interval '1 millisecond')
     WHERE world_id = $1 AND id = $2 AND lease_holder = $3 AND lease_fencing_token = $4
     RETURNING lease_expires_at AS "expiresAt"`,
    [a.worldId, a.branchId, a.holderId, a.fencingToken, a.ttlMs],
  );
  return r.rows[0] ? { renewed: true, expiresAt: r.rows[0].expiresAt } : { renewed: false };
}

/** Give the lease up (graceful room shutdown). The token is kept so the next holder gets token + 1. */
export async function releaseWriterLease(q: Queryable, a: { worldId: string; branchId: string; holderId: string; fencingToken: number }): Promise<boolean> {
  const r = await q.query(
    `UPDATE world_branches SET lease_holder = NULL, lease_expires_at = NULL
     WHERE world_id = $1 AND id = $2 AND lease_holder = $3 AND lease_fencing_token = $4`,
    [a.worldId, a.branchId, a.holderId, a.fencingToken],
  );
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------------------------
// Head advance (compare-and-swap + fencing + idempotency + transactional outbox)
// ---------------------------------------------------------------------------------------------

export interface AdvanceHeadInput {
  worldId: string;
  branchId: string;
  /** The head the caller built on. */
  expectedRevision: number;
  /** Must be expectedRevision + 1. */
  newRevision: number;
  /** Hash of the immutable revision manifest already written to the world disk. */
  manifestHash: string;
  /** Defaults to a fresh `rev_...` id. */
  revisionId?: string;
  operation: {
    /** Idempotency key: applying the same operation id twice returns the first result. */
    operationId: string;
    authorId: string | null;
    label?: string;
    /** JSON result returned to duplicates (e.g. the applied operation summary). */
    result: unknown;
    /** Every operation folded into this revision (defaults to [operationId]). */
    operationIds?: string[];
    thumbnailHash?: string | null;
  };
  /** Room notification, written in the same transaction. */
  outboxEvent: { topic: string; payload: unknown };
  /** Writer-lease fencing token held by the caller. */
  fencingToken: number;
}

export interface HeadPointer {
  revision: number;
  revisionId: string | null;
  manifestHash: string | null;
}

export type AdvanceHeadResult =
  | { status: "ok"; head: HeadPointer & { revisionId: string; manifestHash: string }; outboxId: number }
  | { status: "conflict"; currentHead: HeadPointer }
  | { status: "fenced"; currentFencingToken: number; leaseHolder: string | null; leaseExpired: boolean }
  | { status: "duplicate"; revision: number; originalResult: unknown }
  | { status: "branchNotFound" };

export interface AdvanceHeadHooks {
  /** Test seam: runs after every row is written, just before COMMIT (throw to simulate a crash). */
  beforeCommit?: (client: pg.PoolClient) => Promise<void>;
}

/**
 * The only way a branch head moves. One transaction:
 * 1. lock the branch row (serialises concurrent advances);
 * 2. if the operation id was already applied → `duplicate` with the original result;
 * 3. if the fencing token is not the current, unexpired lease → `fenced`;
 * 4. if the head is not `expectedRevision` → `conflict` with the current head;
 * 5. insert revision + operation + outbox rows and move the head.
 * Anything that throws rolls the whole thing back, so the outbox never announces a revision that
 * does not exist, and a revision never exists without its outbox row.
 */
export async function advanceHead(db: Db, input: AdvanceHeadInput, hooks: AdvanceHeadHooks = {}): Promise<AdvanceHeadResult> {
  if (input.newRevision !== input.expectedRevision + 1) {
    throw new Error(`advanceHead: newRevision (${input.newRevision}) must be expectedRevision + 1 (${input.expectedRevision + 1})`);
  }
  ContentHash.parse(input.manifestHash);
  if (input.operation.thumbnailHash) ContentHash.parse(input.operation.thumbnailHash);

  return db.tx(async (c) => {
    const b = await c.query<{
      headRevision: number;
      headRevisionId: string | null;
      headManifestHash: string | null;
      leaseHolder: string | null;
      token: number;
      leaseValid: boolean;
    }>(
      `SELECT head_revision AS "headRevision", head_revision_id AS "headRevisionId", head_manifest_hash AS "headManifestHash",
              lease_holder AS "leaseHolder", lease_fencing_token AS token,
              (lease_holder IS NOT NULL AND lease_expires_at > now()) AS "leaseValid"
       FROM world_branches WHERE world_id = $1 AND id = $2 FOR UPDATE`,
      [input.worldId, input.branchId],
    );
    const branch = b.rows[0];
    if (!branch) return { status: "branchNotFound" } as const;

    const dup = await c.query<{ revisionNumber: number; result: unknown }>(
      `SELECT revision_number AS "revisionNumber", result FROM operations WHERE world_id = $1 AND branch_id = $2 AND operation_id = $3`,
      [input.worldId, input.branchId, input.operation.operationId],
    );
    if (dup.rows[0]) return { status: "duplicate", revision: dup.rows[0].revisionNumber, originalResult: dup.rows[0].result } as const;

    if (branch.token !== input.fencingToken || !branch.leaseValid) {
      return { status: "fenced", currentFencingToken: branch.token, leaseHolder: branch.leaseHolder, leaseExpired: !branch.leaseValid } as const;
    }
    if (branch.headRevision !== input.expectedRevision) {
      return {
        status: "conflict",
        currentHead: { revision: branch.headRevision, revisionId: branch.headRevisionId, manifestHash: branch.headManifestHash },
      } as const;
    }

    const revisionId = input.revisionId ?? createId("revision");
    const operationIds = input.operation.operationIds ?? [input.operation.operationId];
    await c.query(
      `INSERT INTO revisions (world_id, branch_id, number, id, manifest_hash, parent_number, operation_ids, author_id, label, thumbnail_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        input.worldId,
        input.branchId,
        input.newRevision,
        revisionId,
        input.manifestHash,
        input.expectedRevision === 0 ? null : input.expectedRevision,
        operationIds,
        input.operation.authorId,
        input.operation.label ?? "",
        input.operation.thumbnailHash ?? null,
      ],
    );
    await c.query(
      `INSERT INTO operations (world_id, branch_id, operation_id, revision_number, author_id, result) VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.worldId, input.branchId, input.operation.operationId, input.newRevision, input.operation.authorId, JSON.stringify(input.operation.result ?? null)],
    );
    const ob = await c.query<{ id: number }>(
      `INSERT INTO outbox (world_id, branch_id, topic, payload, revision_number) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [input.worldId, input.branchId, input.outboxEvent.topic, JSON.stringify(input.outboxEvent.payload ?? null), input.newRevision],
    );
    await c.query(
      `UPDATE world_branches SET head_revision = $3, head_revision_id = $4, head_manifest_hash = $5, updated_at = now()
       WHERE world_id = $1 AND id = $2`,
      [input.worldId, input.branchId, input.newRevision, revisionId, input.manifestHash],
    );
    await c.query(`UPDATE worlds SET updated_at = now() WHERE id = $1`, [input.worldId]);
    if (hooks.beforeCommit) await hooks.beforeCommit(c);
    return {
      status: "ok",
      head: { revision: input.newRevision, revisionId, manifestHash: input.manifestHash },
      outboxId: ob.rows[0]!.id,
    } as const;
  });
}

// ---------------------------------------------------------------------------------------------
// Outbox consumption (rooms / notifier)
// ---------------------------------------------------------------------------------------------

export interface OutboxRow {
  id: number;
  worldId: string;
  branchId: string;
  topic: string;
  payload: unknown;
  revisionNumber: number | null;
  createdAt: Date;
}

export async function listPendingOutbox(q: Queryable, limit = 100): Promise<OutboxRow[]> {
  const r = await q.query<OutboxRow>(
    `SELECT id, world_id AS "worldId", branch_id AS "branchId", topic, payload, revision_number AS "revisionNumber", created_at AS "createdAt"
     FROM outbox WHERE delivered_at IS NULL ORDER BY id LIMIT $1`,
    [limit],
  );
  return r.rows;
}

export async function markOutboxDelivered(q: Queryable, ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  await q.query(`UPDATE outbox SET delivered_at = now(), attempts = attempts + 1 WHERE id = ANY($1::bigint[]) AND delivered_at IS NULL`, [ids]);
}
