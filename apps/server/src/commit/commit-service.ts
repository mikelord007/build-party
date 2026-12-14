import { performance } from "node:perf_hooks";
import { type BlobKind, checkBlob, contentHash, IntegrityError, WorldDisk } from "@buildparty/archil";
import {
  type AppliedOperation,
  applyProposal,
  appendOperation,
  type AssetKind,
  type AssetNode,
  type AttributedProposal,
  type ConflictReport,
  type Contributor,
  createOperationLog,
  createUndoStacks,
  createWorldState,
  type Entity,
  getLoggedOperation,
  type OperationLog,
  type OperationsFile,
  recordOperation,
  userStack,
  type RevisionManifest,
  type TerrainDescriptor,
  type UndoStacks,
  type ValidationError,
  type WorldState,
} from "@buildparty/protocol";
import { createId } from "@buildparty/protocol";
import type { Db } from "../db/db.js";
import { type AdvanceHeadHooks, advanceHead } from "../db/repos/heads.js";
import type { Logger } from "../log/logger.js";
import {
  bucketOf,
  type ChunkTable,
  chunkBlob,
  chunkList,
  descriptorBlob,
  type EncodedBlob,
  environmentBlob,
  heightsBlob,
  loadWorldState,
  metaBlob,
  rulesBlob,
} from "../world/codec.js";
import type { ServerPrefabs } from "../world/prefabs.js";
import { builtinBehaviourBlob, type GraphReport, type StateRef, stateBlobRefs, verifyRevisionGraph } from "./graph.js";

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export interface CommitTimings {
  at: number;
  operationId: string;
  revision: number;
  /** Conflict detection + validation + apply against the authoritative state. */
  validateMs: number;
  /** Content-addressed blob writes (chunks, docs, terrain, assets). */
  blobsMs: number;
  /** Immutable manifest + operations file. */
  manifestMs: number;
  /** advanceHead transaction (CAS + fencing + operation + outbox). */
  dbMs: number;
  totalMs: number;
  blobsWritten: number;
  bytesWritten: number;
}

/** What the `operations` table stores for an operation (returned verbatim to duplicates). */
export interface StoredCommitResult {
  revision: number;
  revisionId: string;
  manifestHash: string;
  operation: AppliedOperation;
}

export type OpResult =
  | ({ status: "committed"; outboxId: number; timings: CommitTimings } & StoredCommitResult)
  | ({ status: "duplicate" } & StoredCommitResult)
  | { status: "invalid"; operationId: string; errors: ValidationError[] }
  | { status: "conflict"; operationId: string; report: ConflictReport }
  | { status: "rateLimited"; operationId: string; retryAfterMs: number }
  | { status: "fenced"; operationId: string }
  | { status: "failed"; operationId: string; message: string };

export interface CommitAsset {
  kind: BlobKind;
  bytes: Uint8Array;
  /** When given, the bytes must hash to this (`sha256:<hex>`). */
  expectedHash?: string;
  mime?: string;
}

export interface CommitInput {
  worldId: string;
  branchId: string;
  proposals: AttributedProposal[];
  /** New blobs the proposals reference (models, textures, behaviours...). Stored before the manifest. */
  assets?: CommitAsset[];
  /** Writer-lease fencing token of the caller. */
  fencingToken: number;
  /** Test seam passed to advanceHead (e.g. throw to simulate a crash before COMMIT). */
  hooks?: AdvanceHeadHooks;
}

export interface CommitServiceOptions {
  db: Db;
  disk: WorldDisk;
  worldId: string;
  branchId: string;
  logger?: Logger | undefined;
  prefabs?: ServerPrefabs | undefined;
  /** Per-user edit rate limit (commits). Default 20/s, burst 40. */
  userRate?: { perSec: number; burst: number };
  /** Revisions whose operations are preloaded into the in-memory log on open (default 50). */
  preloadOperations?: number;
}

// Keyed by string: tolerant of blob kinds added to @buildparty/archil after this map.
const ASSET_KIND_FOR_BLOB: Record<string, AssetKind> = {
  object: "snapshot",
  terrain: "heightfield",
  model: "model",
  texture: "texture",
  audio: "audio",
  animation: "model",
  behaviour: "behaviour",
  recipe: "recipe",
  preview: "thumbnail",
  // BPCM collision meshes (protocol has no dedicated asset kind; served via kind "other").
  collision: "other",
};

const MIME_FOR_BLOB: Record<string, string> = {
  object: "application/json",
  terrain: "application/octet-stream",
  model: "model/gltf-binary",
  texture: "image/ktx2",
  audio: "audio/ogg",
  animation: "model/gltf-binary",
  behaviour: "application/json",
  recipe: "application/json",
  preview: "image/png",
  collision: "application/octet-stream",
};

class TokenBucket {
  private tokens: number;
  private last = Date.now();
  constructor(
    private readonly perSec: number,
    private readonly burst: number,
  ) {
    this.tokens = burst;
  }
  take(): number {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.perSec);
    this.last = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - this.tokens) / this.perSec) * 1000);
  }
}

/** Index of the first change of `p` that mentions `hash` (for the missing-reference error). */
function changeIndexOf(p: AttributedProposal, hash: string): number {
  const i = p.changes.findIndex((c) => JSON.stringify(c).includes(hash));
  return Math.max(0, i);
}

function touchedIds(applied: AppliedOperation): Set<string> {
  const ids = new Set<string>();
  for (const r of applied.records) {
    switch (r.op) {
      case "add":
        ids.add(r.entity.id);
        break;
      case "delete":
        for (const e of r.entities) ids.add(e.id);
        break;
      case "set":
      case "move":
      case "behaviour.attach":
      case "behaviour.detach":
        ids.add(r.id);
        break;
      default:
        break;
    }
  }
  return ids;
}

interface DocHashes {
  environment: string | null;
  rules: string | null;
  descriptor: string | null;
  heights: string | null;
  meta: string | null;
}

/**
 * The trusted commit service for ONE branch: the only code path that publishes revisions.
 *
 * `commit()` runs, per proposal and strictly in order through a single async queue:
 *  1. idempotency (in-memory log, then the `operations` table) and the per-user rate limit;
 *  2. validation + conflict detection + apply against the authoritative in-memory WorldState;
 *  3. content-addressed blob writes (only changed entity chunks / docs / terrain + new assets;
 *     `putBlob` hashes the bytes itself, supplied assets are checked against `expectedHash`);
 *  4. the immutable `operations.json` + `manifest.json` for the new revision (unchanged hashes are
 *     carried over), WITHOUT touching `world.json`;
 *  5. `advanceHead`: CAS on the head + fencing token + operation row + outbox row in one
 *     transaction. Only after it commits is the in-memory state replaced and the result returned
 *     for broadcast.
 * A failure at any step leaves the database head (the source of truth) and the in-memory state
 * untouched; blobs or a manifest written before the failure are unreferenced orphans
 * (reported by `findOrphans` / `reconcile`, never served).
 */
// --- branching: attribution list merge (dedupe by world + author, stable order, schema-bounded strings).
function mergeAttribution(a: RevisionManifest["attribution"], b: RevisionManifest["attribution"]): RevisionManifest["attribution"] {
  const out: RevisionManifest["attribution"] = [];
  const seen = new Set<string>();
  for (const x of [...a, ...b]) {
    const k = `${x.worldId}|${x.authorName}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ worldId: x.worldId, title: x.title.slice(0, 80), authorName: x.authorName.slice(0, 40) });
  }
  return out;
}
// --- end branching

/** Entries per list kept in the persisted undo / redo stacks. */
export const UNDO_PERSIST_DEPTH = 50;

interface PersistedUndo {
  undo: Array<{ label: string; groupId?: string; operationIds: string[] }>;
  redo: Array<{ label: string; groupId?: string; operationIds: string[] }>;
  ops: Record<string, string>;
}

export class CommitService {
  readonly worldId: string;
  readonly branchId: string;
  readonly disk: WorldDisk;
  private readonly db: Db;
  private readonly logger: Logger | undefined;
  private readonly prefabs: ServerPrefabs | undefined;
  private _state: WorldState;
  private _head: { revision: number; revisionId: string | null; manifestHash: string | null };
  /** Manifest of the head revision: its refs are known to exist on disk, so writeRevision skips re-checking them. */
  private headManifest: RevisionManifest | null = null;
  private chunks: ChunkTable;
  private docs: DocHashes;
  private known = new Map<string, AssetNode>();
  /** Hashes untouched entities still reference but that are stored nowhere (warned once). */
  private unresolvable = new Set<string>();
  private authorship = new Map<string, Contributor>();
  // --- branching: upstream credit added to the NEXT committed manifest (imports), then carried forward.
  private pendingAttribution: RevisionManifest["attribution"] = [];
  /** Credit an upstream world in the next commit (e.g. an imported object's original creator). */
  addAttribution(entry: RevisionManifest["attribution"][number]): void {
    this.pendingAttribution = mergeAttribution(this.pendingAttribution, [entry]);
  }
  // --- end branching
  private names = new Map<string, string>();
  private log: OperationLog = createOperationLog(5_000);
  private results = new Map<string, StoredCommitResult>();
  private byRevision = new Map<number, StoredCommitResult>();
  private deleted = new Map<string, Entity>();
  private _undo: UndoStacks = createUndoStacks();
  /** operationId -> revisionId, for operations referenced by undo stacks (persisted with them). */
  private opRevision = new Map<string, string>();
  /** Per-user serialised writes of the persisted undo stack (latest wins, never out of order). */
  private undoWrites = new Map<string, Promise<void>>();
  private queue: Promise<unknown> = Promise.resolve();
  private buckets = new Map<string, TokenBucket>();
  private readonly userRate: { perSec: number; burst: number };
  readonly timings: CommitTimings[] = [];
  private closed = false;
  /** Closed because the writer lease was lost: later commits report "fenced", not "failed". */
  private fencedOut = false;

  private constructor(o: CommitServiceOptions, state: WorldState, head: CommitService["_head"], chunks: ChunkTable, docs: DocHashes) {
    this.db = o.db;
    this.disk = o.disk;
    this.worldId = o.worldId;
    this.branchId = o.branchId;
    this.logger = o.logger;
    this.prefabs = o.prefabs;
    this.userRate = o.userRate ?? { perSec: 20, burst: 40 };
    this._state = state;
    this._head = head;
    this.chunks = chunks;
    this.docs = docs;
  }

  // -------------------------------------------------------------------------------- loading

  /**
   * Load the branch: DB head (authoritative) -> manifest (hash verified against the DB) -> entity
   * chunks / environment / rules / terrain / meta blobs (each hash verified) -> WorldState.
   * `initialTerrain` is used only for a branch still at revision 0 (being created).
   */
  static async open(o: CommitServiceOptions & { initialTerrain?: TerrainDescriptor }): Promise<CommitService> {
    const b = await o.db.query<{ headRevision: number; headRevisionId: string | null; headManifestHash: string | null }>(
      `SELECT head_revision AS "headRevision", head_revision_id AS "headRevisionId", head_manifest_hash AS "headManifestHash"
       FROM world_branches WHERE world_id = $1 AND id = $2`,
      [o.worldId, o.branchId],
    );
    const head = b.rows[0];
    if (!head) throw new Error(`branch ${o.worldId}/${o.branchId} not found`);
    if (head.headRevision === 0 || !head.headRevisionId || !head.headManifestHash) {
      const state = createWorldState({ worldId: o.worldId, branchId: o.branchId, ...(o.initialTerrain ? { terrain: o.initialTerrain } : {}) });
      return new CommitService(o, state, { revision: 0, revisionId: null, manifestHash: null }, new Map(), {
        environment: null,
        rules: null,
        descriptor: null,
        heights: null,
        meta: null,
      });
    }
    const { manifest, manifestHash } = await o.disk.readRevision(head.headRevisionId);
    if (manifestHash !== head.headManifestHash) {
      throw new IntegrityError(`manifest of ${head.headRevisionId} hashes to ${manifestHash}, database head says ${head.headManifestHash}`);
    }
    const { state, chunks } = await loadWorldState(o.disk, manifest);
    const svc = new CommitService(o, state, { revision: head.headRevision, revisionId: head.headRevisionId, manifestHash }, chunks, {
      environment: manifest.snapshots.environment,
      rules: manifest.snapshots.rules,
      descriptor: manifest.terrain.descriptor,
      heights: manifest.terrain.heights,
      meta: manifest.snapshots.meta ?? null,
    });
    svc.headManifest = manifest;
    for (const a of manifest.assets) svc.known.set(a.hash, a);
    for (const c of manifest.authorship) {
      svc.authorship.set(c.userId, c);
      svc.names.set(c.userId, c.displayName);
    }
    await svc.preload(o.preloadOperations ?? 50);
    await svc.restoreUndo();
    return svc;
  }

  /** Load recent operations so duplicates, undo of recent edits and resync work after a restart. */
  private async preload(n: number): Promise<void> {
    if (n <= 0) return;
    const r = await this.db.query<{ number: number; id: string; manifestHash: string }>(
      `SELECT number, id, manifest_hash AS "manifestHash" FROM revisions WHERE world_id = $1 AND branch_id = $2 ORDER BY number DESC LIMIT $3`,
      [this.worldId, this.branchId, n],
    );
    const rows = r.rows.reverse();
    const docs = await Promise.all(rows.map((row) => this.disk.readRevision(row.id).catch(() => null)));
    rows.forEach((row, i) => {
      const ops = docs[i]?.operations?.operations ?? [];
      for (const op of ops) {
        const stored: StoredCommitResult = { revision: row.number, revisionId: row.id, manifestHash: row.manifestHash, operation: op };
        this.log = appendOperation(this.log, op);
        this.results.set(op.operationId, stored);
        this.byRevision.set(row.number, stored);
        this._undo = recordOperation(this._undo, op);
        this.opRevision.set(op.operationId, row.id);
      }
    });
  }

  // -------------------------------------------------------------------------- undo persistence

  /** Undo/redo depth of one user on this branch (sent in `world.snapshot`). */
  undoDepth(userId: string): { undo: number; redo: number; undoLabel: string | null; redoLabel: string | null } {
    const s = userStack(this._undo, userId);
    return { undo: s.undo.length, redo: s.redo.length, undoLabel: s.undo[s.undo.length - 1]?.label ?? null, redoLabel: s.redo[s.redo.length - 1]?.label ?? null };
  }

  /**
   * Restore persisted per-user stacks (written after every commit; bounded to the last
   * {@link UNDO_PERSIST_DEPTH} entries per list). They replace what the preload window rebuilt, and
   * operations they reference that fell outside that window are read back from their revisions.
   */
  private async restoreUndo(): Promise<void> {
    let rows: Array<{ userId: string; stack: PersistedUndo }>;
    try {
      const r = await this.db.query<{ userId: string; stack: PersistedUndo }>(`SELECT user_id AS "userId", stack FROM undo_stacks WHERE world_id = $1 AND branch_id = $2`, [this.worldId, this.branchId]);
      rows = r.rows;
    } catch (err) {
      this.logger?.warn("undo stacks not restored", { err, worldId: this.worldId, branchId: this.branchId });
      return;
    }
    const need = new Map<string, Set<string>>(); // revisionId -> missing operation ids
    for (const { stack } of rows) {
      for (const e of [...(stack.undo ?? []), ...(stack.redo ?? [])])
        for (const id of e.operationIds) {
          if (getLoggedOperation(this.log, id)) continue;
          const rev = stack.ops?.[id];
          if (!rev) continue;
          (need.get(rev) ?? need.set(rev, new Set()).get(rev)!).add(id);
        }
    }
    const revs = [...need.keys()].slice(0, 200);
    const docs = await Promise.all(revs.map((id) => this.disk.readRevision(id).catch(() => null)));
    revs.forEach((rid, i) => {
      for (const op of docs[i]?.operations?.operations ?? []) {
        if (!need.get(rid)!.has(op.operationId)) continue;
        this.log = appendOperation(this.log, op);
        this.opRevision.set(op.operationId, rid);
      }
    });
    let users = { ...this._undo.users };
    for (const { userId, stack } of rows) {
      const keep = (list: PersistedUndo["undo"]) => (list ?? []).filter((e) => Array.isArray(e.operationIds) && e.operationIds.length > 0).slice(-UNDO_PERSIST_DEPTH);
      users = { ...users, [userId]: { undo: keep(stack.undo), redo: keep(stack.redo) } };
      for (const [op, rev] of Object.entries(stack.ops ?? {})) if (!this.opRevision.has(op)) this.opRevision.set(op, rev);
    }
    this._undo = { ...this._undo, users };
  }

  /** Persist one user's stack after a commit (fire-and-forget; failures are logged, never fatal). */
  private persistUndo(userId: string, revision: number): void {
    const s = userStack(this._undo, userId);
    const undo = s.undo.slice(-UNDO_PERSIST_DEPTH);
    const redo = s.redo.slice(-UNDO_PERSIST_DEPTH);
    const ops: Record<string, string> = {};
    for (const e of [...undo, ...redo]) for (const id of e.operationIds) {
      const rev = this.opRevision.get(id);
      if (rev) ops[id] = rev;
    }
    const stack: PersistedUndo = { undo: undo.map((e) => ({ ...e, operationIds: [...e.operationIds] })), redo: redo.map((e) => ({ ...e, operationIds: [...e.operationIds] })), ops };
    const prev = this.undoWrites.get(userId) ?? Promise.resolve();
    const next = prev
      .then(() =>
        this.db.query(
          `INSERT INTO undo_stacks (world_id, branch_id, user_id, stack, revision) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (world_id, branch_id, user_id) DO UPDATE SET stack = EXCLUDED.stack, revision = EXCLUDED.revision, updated_at = now()
           WHERE undo_stacks.revision <= EXCLUDED.revision`,
          [this.worldId, this.branchId, userId, JSON.stringify(stack), revision],
        ),
      )
      .then(
        () => undefined,
        (err: unknown) => this.logger?.warn("undo stack not persisted", { err: String(err), worldId: this.worldId, branchId: this.branchId }),
      );
    this.undoWrites.set(userId, next);
    void next.then(() => {
      if (this.undoWrites.get(userId) === next) this.undoWrites.delete(userId);
    });
  }

  /** Wait for pending undo-stack writes (tests, graceful close). */
  async flushUndo(): Promise<void> {
    await Promise.all([...this.undoWrites.values()]);
  }

  get state(): WorldState {
    return this._state;
  }
  get head(): { revision: number; revisionId: string | null; manifestHash: string | null } {
    return { ...this._head };
  }
  get undoStacks(): UndoStacks {
    return this._undo;
  }
  get operationLog(): OperationLog {
    return this.log;
  }
  get heightsHash(): string | null {
    return this.docs.heights;
  }

  /** Blobs referenced by the current head (manifest refs + assets), for snapshots and the gateway. */
  headBlobs(): { hash: string; kind: AssetKind; bytes: number }[] {
    const out: { hash: string; kind: AssetKind; bytes: number }[] = [];
    for (const c of this.chunks.values()) out.push({ hash: c.hash, kind: "snapshot", bytes: 0 });
    for (const [k, h] of Object.entries(this.docs)) {
      if (!h) continue;
      out.push({ hash: h, kind: k === "heights" ? "heightfield" : "snapshot", bytes: 0 });
    }
    for (const a of this.known.values()) if (!out.some((o) => o.hash === a.hash)) out.push({ hash: a.hash, kind: a.kind, bytes: a.bytes });
    return out;
  }

  /** Referenced asset nodes of the head (models, recipes, behaviours...), excluding snapshot docs. */
  headAssets(): AssetNode[] {
    return [...this.known.values()].filter((a) => a.kind !== "snapshot");
  }

  /** The committed operation that produced `revision`, if still in memory. */
  operationAt(revision: number): StoredCommitResult | undefined {
    return this.byRevision.get(revision);
  }

  /** Operations (revision order) after `fromRevision`, or null when any is no longer in memory. */
  operationsSince(fromRevision: number): StoredCommitResult[] | null {
    const out: StoredCommitResult[] = [];
    for (let r = fromRevision + 1; r <= this._head.revision; r++) {
      const op = this.byRevision.get(r);
      if (!op) return null;
      out.push(op);
    }
    return out;
  }

  lookupDeleted = (id: string): Entity | undefined => this.deleted.get(id);

  // -------------------------------------------------------------------------------- commit

  /** Commit proposals in order (stops at the first that does not commit). Serialised per branch. */
  commit(input: CommitInput): Promise<OpResult[]> {
    if (input.worldId !== this.worldId || input.branchId !== this.branchId) {
      return Promise.reject(new Error(`commit for ${input.worldId}/${input.branchId} sent to ${this.worldId}/${this.branchId}`));
    }
    const run = async (): Promise<OpResult[]> => {
      const results: OpResult[] = [];
      let assets = input.assets ?? [];
      for (const p of input.proposals) {
        const r = await this.commitOne(p, assets, input.fencingToken, input.hooks);
        assets = []; // supplied assets are stored with the first proposal
        results.push(r);
        if (r.status !== "committed" && r.status !== "duplicate") break;
      }
      return results;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Wait for queued commits to finish (graceful shutdown). */
  async drain(): Promise<void> {
    await this.queue.catch(() => undefined);
    await this.flushUndo();
  }

  private async findStored(operationId: string): Promise<StoredCommitResult | null> {
    const mem = this.results.get(operationId);
    if (mem) return mem;
    const r = await this.db.query<{ result: StoredCommitResult | null }>(
      `SELECT result FROM operations WHERE world_id = $1 AND branch_id = $2 AND operation_id = $3`,
      [this.worldId, this.branchId, operationId],
    );
    const row = r.rows[0]?.result;
    return row && typeof row === "object" && "operation" in row ? row : null;
  }

  private takeToken(p: AttributedProposal): number {
    const key = `${p.actor.userId}:${p.actor.via}`;
    let b = this.buckets.get(key);
    if (!b) {
      b = new TokenBucket(this.userRate.perSec, this.userRate.burst);
      this.buckets.set(key, b);
    }
    return b.take();
  }

  private async displayName(userId: string): Promise<string> {
    const cached = this.names.get(userId);
    if (cached) return cached;
    const r = await this.db.query<{ displayName: string }>(`SELECT display_name AS "displayName" FROM users WHERE id = $1`, [userId]);
    const name = r.rows[0]?.displayName ?? "Someone";
    this.names.set(userId, name);
    return name;
  }

  private async commitOne(p: AttributedProposal, assets: CommitAsset[], fencingToken: number, hooks?: AdvanceHeadHooks): Promise<OpResult> {
    if (this.closed) return this.fencedOut ? { status: "fenced", operationId: p.operationId } : { status: "failed", operationId: p.operationId, message: "branch closed" };
    const t0 = performance.now();
    const prior = getLoggedOperation(this.log, p.operationId) ? this.results.get(p.operationId) : await this.findStored(p.operationId);
    if (prior) return { status: "duplicate", ...prior };
    const wait = this.takeToken(p);
    if (wait > 0) return { status: "rateLimited", operationId: p.operationId, retryAfterMs: wait };

    // 1. validate + conflicts + apply against the authoritative state.
    const base = this._state;
    const r = applyProposal(base, p, {
      ...(this.prefabs ? { prefabs: this.prefabs.resolve } : {}),
      lookupDeleted: this.lookupDeleted,
      timestamp: Date.now(),
    });
    if (!r.ok) {
      return r.kind === "invalid" ? { status: "invalid", operationId: p.operationId, errors: r.errors } : { status: "conflict", operationId: p.operationId, report: r.report };
    }
    const next = r.state;
    const applied = r.applied;
    const t1 = performance.now();

    try {
      // 2. blobs: changed chunks / docs / terrain, supplied assets, prefab-built models.
      const toWrite: EncodedBlob[] = [];
      const extra: { kind: BlobKind; bytes: Uint8Array; hash: string; mime?: string | undefined }[] = [];
      const chunks: ChunkTable = new Map(this.chunks);
      for (const b of new Set([...touchedIds(applied)].map(bucketOf))) {
        const c = chunkBlob(next, b);
        if (c) {
          chunks.set(b, { hash: c.blob.hash, count: c.count });
          if (this.chunks.get(b)?.hash !== c.blob.hash) toWrite.push(c.blob);
        } else chunks.delete(b);
      }
      const docs: DocHashes = { ...this.docs };
      const env = environmentBlob(next.environment);
      if (env.hash !== docs.environment) toWrite.push(env), (docs.environment = env.hash);
      const rules = rulesBlob(next.rules);
      if (rules.hash !== docs.rules) toWrite.push(rules), (docs.rules = rules.hash);
      const desc = descriptorBlob(next.terrain.descriptor);
      const terrainChanged = desc.hash !== docs.descriptor || next.terrain.edits !== base.terrain.edits || docs.heights === null;
      if (desc.hash !== docs.descriptor) toWrite.push(desc), (docs.descriptor = desc.hash);
      if (terrainChanged) {
        const h = heightsBlob(next.terrain.descriptor, next.terrain.edits);
        if (h.hash !== docs.heights) toWrite.push(h), (docs.heights = h.hash);
      }
      const meta = metaBlob(next);
      if ((meta?.hash ?? null) !== docs.meta) {
        if (meta) toWrite.push(meta);
        docs.meta = meta?.hash ?? null;
      }
      for (const a of assets) {
        const hash = contentHash(a.bytes);
        if (a.expectedHash !== undefined && a.expectedHash !== hash) {
          return { status: "invalid", operationId: p.operationId, errors: [{ code: "typeMismatch", changeIndex: 0, field: "assets", message: `asset bytes hash to ${hash}, expected ${a.expectedHash}` }] };
        }
        // Format / size check BEFORE anything is written, so a bad asset cannot leave orphan blobs.
        try {
          checkBlob(a.kind, a.bytes, a.mime ? { mime: a.mime } : {});
        } catch (err) {
          return { status: "invalid", operationId: p.operationId, errors: [{ code: "typeMismatch", changeIndex: 0, field: "assets", message: `not a valid ${a.kind} blob: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) }] };
        }
        extra.push({ kind: a.kind, bytes: a.bytes, hash, mime: a.mime });
      }
      // Referenced blobs: EVERY blob the new state points at must be in the revision's asset graph
      // (release export / copy follow only the manifest). Sources, in order: supplied assets,
      // nodes already known (head manifest + earlier commits), prefab-built blobs, built-in
      // behaviour descriptors, then blobs already stored on the disk by other paths (orchestrator
      // `attachBehaviour`, template expansion, asset uploads, earlier revisions after a restart).
      const known = new Map(this.known);
      const node = (hash: string, kind: string, bytes: number, mime?: string): AssetNode => ({ hash, kind: ASSET_KIND_FOR_BLOB[kind] ?? "other", bytes, mime: mime ?? MIME_FOR_BLOB[kind] ?? "application/octet-stream", dependsOn: [] });
      for (const x of extra) known.set(x.hash, node(x.hash, x.kind, x.bytes.byteLength, x.mime));
      const touched = new Set([...touchedIds(applied)].filter((id) => next.entities[id] !== undefined));
      const terrainTouched = next.terrain.descriptor !== base.terrain.descriptor;
      const lookups: StateRef[] = [];
      const queued = new Set<string>();
      for (const ref of stateBlobRefs(next)) {
        const h = ref.hash;
        if (known.has(h) || queued.has(h)) continue;
        const isNew = ref.entityId === null ? terrainTouched : touched.has(ref.entityId);
        if (!isNew && this.unresolvable.has(h)) continue;
        const pb = this.prefabs?.blobFor(h);
        if (pb) {
          extra.push({ kind: pb.kind, bytes: pb.bytes, hash: h });
          known.set(h, node(h, pb.kind, pb.bytes.byteLength));
          continue;
        }
        const bb = ref.field === "behaviours" ? builtinBehaviourBlob(h) : null;
        if (bb) {
          extra.push({ kind: "behaviour", bytes: bb, hash: h, mime: "application/json" });
          known.set(h, node(h, "behaviour", bb.byteLength, "application/json"));
          continue;
        }
        queued.add(h);
        lookups.push(ref);
      }
      const found = await Promise.all(lookups.map((r) => this.disk.statBlob(r.hash, r.kinds).catch(() => null)));
      const missing: StateRef[] = [];
      lookups.forEach((r, i) => {
        const st = found[i];
        if (st) {
          known.set(r.hash, node(r.hash, st.kind, st.size));
          this.unresolvable.delete(r.hash);
        } else missing.push(r);
      });
      const newlyMissing = missing.filter((r) => (r.entityId === null ? terrainTouched : touched.has(r.entityId)));
      if (newlyMissing.length > 0) {
        // Refuse rather than publish a revision whose graph cannot carry what it references.
        return {
          status: "invalid",
          operationId: p.operationId,
          errors: newlyMissing.slice(0, 20).map((r) => ({ code: "missingReference" as const, changeIndex: changeIndexOf(p, r.hash), kind: r.field === "behaviours" ? ("behaviour" as const) : ("path" as const), ref: r.hash })),
        };
      }
      for (const r of missing) {
        // Legacy: an untouched entity already pointed at a blob that is not stored anywhere.
        if (this.unresolvable.has(r.hash)) continue;
        this.unresolvable.add(r.hash);
        this.logger?.warn("world state references a blob that is not stored; it cannot be part of the revision graph", { worldId: this.worldId, branchId: this.branchId, entityId: r.entityId, field: r.field, hash: r.hash });
      }
      let bytesWritten = 0;
      let blobsWritten = 0;
      const writes: Promise<void>[] = [];
      for (const b of toWrite) writes.push(this.disk.putBlob(b.kind, b.bytes).then((x) => void (x.created && ((blobsWritten += 1), (bytesWritten += x.size)))));
      for (const x of extra) {
        writes.push(
          this.disk.putBlob(x.kind, x.bytes, x.mime ? { mime: x.mime } : {}).then((res) => {
            if (res.hash !== x.hash) throw new IntegrityError(`stored ${x.kind} blob hashed to ${res.hash}, expected ${x.hash}`);
            if (res.created) (blobsWritten += 1), (bytesWritten += res.size);
          }),
        );
      }
      await Promise.all(writes);
      const t2 = performance.now();

      // 3. immutable manifest + operations file.
      const referenced = new Set<string>();
      for (const r of stateBlobRefs(next)) if (known.has(r.hash)) referenced.add(r.hash);
      const assetNodes: AssetNode[] = [...referenced].sort().map((h) => known.get(h) as AssetNode);
      if (docs.meta) assetNodes.unshift({ hash: docs.meta, kind: "snapshot", bytes: meta?.bytes.byteLength ?? 0, mime: "application/json", dependsOn: [] });
      const authorship = new Map(this.authorship);
      const prev = authorship.get(p.actor.userId);
      const displayName = await this.displayName(p.actor.userId);
      authorship.set(p.actor.userId, {
        userId: p.actor.userId,
        displayName,
        manualOperations: (prev?.manualOperations ?? 0) + (p.actor.via === "manual" ? 1 : 0),
        agentOperations: (prev?.agentOperations ?? 0) + (p.actor.via === "agent" ? 1 : 0),
      });
      const revisionId = createId("revision");
      const manifest: RevisionManifest = {
        schemaVersion: 1,
        kind: "revision",
        worldId: this.worldId,
        branchId: this.branchId,
        revisionId,
        revision: applied.revision,
        parentRevisionId: this._head.revisionId,
        operationIds: [applied.operationId],
        snapshots: {
          entities: chunkList(chunks),
          environment: docs.environment as string,
          rules: docs.rules as string,
          ...(docs.meta ? { meta: docs.meta } : {}),
        },
        terrain: { descriptor: docs.descriptor as string, heights: docs.heights as string },
        assets: assetNodes,
        generatorSeeds: { terrain: next.terrain.descriptor.seed },
        // --- branching: upstream credit (forks, remixes, imports) is carried forward, never dropped.
        attribution: mergeAttribution(this.headManifest?.attribution ?? [], this.pendingAttribution),
        // --- end branching
        authorship: [...authorship.values()].sort((a, b) => (a.userId < b.userId ? -1 : 1)),
        createdAt: new Date().toISOString(),
        checksums: {},
      };
      const ops: OperationsFile = {
        schemaVersion: 1,
        kind: "operations",
        worldId: this.worldId,
        branchId: this.branchId,
        fromRevision: this._head.revision,
        toRevision: applied.revision,
        operations: [applied],
      };
      const knownHashes = this.headManifest ? WorldDisk.manifestRefs(this.headManifest).map((r) => r.hash) : [];
      const written = await this.disk.writeRevision(manifest, ops, { updateIndex: false, knownHashes });
      const t3 = performance.now();

      // 4. CAS head + fencing + operation + outbox in one transaction.
      const stored: StoredCommitResult = { revision: applied.revision, revisionId, manifestHash: written.manifestHash, operation: applied };
      const adv = await advanceHead(
        this.db,
        {
          worldId: this.worldId,
          branchId: this.branchId,
          expectedRevision: this._head.revision,
          newRevision: applied.revision,
          manifestHash: written.manifestHash,
          revisionId,
          operation: { operationId: applied.operationId, authorId: p.actor.userId, label: applied.label, result: stored },
          outboxEvent: { topic: "edit.committed", payload: { operationId: applied.operationId, revision: applied.revision, manifestHash: written.manifestHash } },
          fencingToken,
        },
        hooks,
      );
      const t4 = performance.now();
      if (adv.status === "duplicate") {
        const orig = adv.originalResult as StoredCommitResult;
        return { status: "duplicate", ...orig };
      }
      if (adv.status === "fenced") return { status: "fenced", operationId: p.operationId };
      if (adv.status !== "ok") {
        this.logger?.error("advanceHead refused a commit from the lease holder", { status: adv.status, worldId: this.worldId, branchId: this.branchId });
        return { status: "fenced", operationId: p.operationId };
      }

      // 5. durable: publish in memory.
      for (const r2 of applied.records) if (r2.op === "delete") for (const e of r2.entities) this.rememberDeleted(e);
      this._state = next;
      this._head = { revision: applied.revision, revisionId, manifestHash: written.manifestHash };
      this.headManifest = manifest;
      this.chunks = chunks;
      this.docs = docs;
      this.known = known;
      this.authorship = authorship;
      this.pendingAttribution = []; // --- branching
      this.log = appendOperation(this.log, applied);
      this._undo = recordOperation(this._undo, applied);
      this.opRevision.set(applied.operationId, revisionId);
      if (this.opRevision.size > 10_000) this.opRevision.delete(this.opRevision.keys().next().value as string);
      this.persistUndo(applied.actor.userId, applied.revision);
      this.results.set(applied.operationId, stored);
      this.byRevision.set(applied.revision, stored);
      if (this.byRevision.size > 2_000) this.byRevision.delete(Math.min(...this.byRevision.keys()));
      if (this.results.size > 5_000) this.results.delete(this.results.keys().next().value as string);
      const timings: CommitTimings = {
        at: Date.now(),
        operationId: applied.operationId,
        revision: applied.revision,
        validateMs: t1 - t0,
        blobsMs: t2 - t1,
        manifestMs: t3 - t2,
        dbMs: t4 - t3,
        totalMs: t4 - t0,
        blobsWritten,
        bytesWritten,
      };
      this.timings.push(timings);
      if (this.timings.length > 200) this.timings.shift();
      return { status: "committed", ...stored, outboxId: adv.outboxId, timings };
    } catch (err) {
      this.logger?.error("commit failed; nothing was published", { err, worldId: this.worldId, branchId: this.branchId, operationId: p.operationId });
      return { status: "failed", operationId: p.operationId, message: err instanceof Error ? err.message : String(err) };
    }
  }

  private rememberDeleted(e: Entity): void {
    this.deleted.set(e.id, e);
    if (this.deleted.size > 1_000) this.deleted.delete(this.deleted.keys().next().value as string);
  }

  // -------------------------------------------------------------------------------- history

  /** Read-only snapshot of an earlier revision (hash-verified against the DB). */
  async loadRevision(revision: number): Promise<{ state: WorldState; manifest: RevisionManifest; manifestHash: string; revisionId: string }> {
    const r = await this.db.query<{ id: string; manifestHash: string }>(
      `SELECT id, manifest_hash AS "manifestHash" FROM revisions WHERE world_id = $1 AND branch_id = $2 AND number = $3`,
      [this.worldId, this.branchId, revision],
    );
    const row = r.rows[0];
    if (!row) throw Object.assign(new Error(`revision ${revision} not found`), { code: "notFound" });
    const { manifest, manifestHash } = await this.disk.readRevision(row.id);
    if (manifestHash !== row.manifestHash) throw new IntegrityError(`manifest of revision ${revision} does not match the database`);
    const { state } = await loadWorldState(this.disk, manifest);
    return { state, manifest, manifestHash, revisionId: row.id };
  }

  /**
   * Startup reconciliation: the DB head is authoritative. Verifies the head manifest exists and
   * hashes to the DB value; reports disk revisions the DB never adopted (a crash between manifest
   * write and DB commit) without deleting them; re-syncs `world.json`'s head pointer.
   */
  async reconcile(): Promise<{ ok: boolean; head: number; manifestHash: string | null; unreferenced: { revisionId: string; revision: number }[]; indexSynced: boolean; errors: string[] }> {
    const errors: string[] = [];
    const head = this._head;
    if (head.revisionId) {
      const v = await this.verifyRevision(head.revisionId).catch((e: unknown) => ({ ok: false, errors: [String(e)], disk: { manifestHash: undefined } }));
      if (!v.ok) errors.push(...v.errors);
      const mh = v.disk.manifestHash;
      if (mh !== undefined && mh !== head.manifestHash) errors.push(`head manifest hash ${mh} != database ${head.manifestHash}`);
    }
    const known = await this.db.query<{ id: string }>(`SELECT id FROM revisions WHERE world_id = $1 AND branch_id = $2`, [this.worldId, this.branchId]);
    const adopted = new Set(known.rows.map((r) => r.id));
    const unreferenced: { revisionId: string; revision: number }[] = [];
    for (const id of await this.disk.listRevisions()) {
      if (adopted.has(id)) continue;
      const doc = await this.disk.readRevision(id).catch(() => null);
      if (doc && doc.manifest.branchId === this.branchId) unreferenced.push({ revisionId: id, revision: doc.manifest.revision });
    }
    if (unreferenced.length > 0) this.logger?.warn("world disk holds revisions the database never adopted (left in place)", { worldId: this.worldId, count: unreferenced.length });
    let indexSynced = false;
    try {
      indexSynced = await this.syncWorldIndex();
    } catch (err) {
      errors.push(`world.json: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: errors.length === 0, head: head.revision, manifestHash: head.manifestHash, unreferenced, indexSynced, errors };
  }

  /**
   * Integrity + graph completeness of a revision of this branch's disk: archil's hash checks plus
   * "every blob the state references is listed by the manifest" (see `verifyRevisionGraph`).
   */
  verifyRevision(revisionId: string): Promise<GraphReport> {
    return verifyRevisionGraph(this.disk, revisionId);
  }

  /** Point `world.json`'s branch head at the database head (the disk index is advisory). */
  async syncWorldIndex(): Promise<boolean> {
    const head = this._head;
    const idx = await this.disk.readWorldIndex();
    const branches = idx.branches.map((b) => (b.branchId === this.branchId ? { ...b, head: { revision: head.revision, revisionId: head.revisionId } } : b));
    if (!branches.some((b) => b.branchId === this.branchId)) branches.push({ branchId: this.branchId, head: { revision: head.revision, revisionId: head.revisionId }, createdFrom: null });
    if (JSON.stringify(branches) === JSON.stringify(idx.branches)) return false;
    await this.disk.writeWorldIndex({ ...idx, branches });
    return true;
  }

  /** Blobs on the disk no revision references (report only). */
  findOrphans(): ReturnType<WorldDisk["findOrphans"]> {
    return this.disk.findOrphans();
  }

  close(o: { leaseLost?: boolean } = {}): void {
    this.closed = true;
    if (o.leaseLost) this.fencedOut = true;
  }
}
