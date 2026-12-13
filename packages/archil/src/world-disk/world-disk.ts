/**
 * WorldDisk: the Build Party world layout on top of any StorageProvider (one disk + branch).
 *
 *   world.json                               WorldIndex (exportable; rebuildable from revisions/)
 *   revisions/<revisionId>/manifest.json     immutable RevisionManifest (canonical JSON)
 *   revisions/<revisionId>/operations.json   OperationsFile (canonical JSON)
 *   objects|terrain|models|textures|audio|animations|behaviours|recipes|previews|collision/<hex>.<ext>
 *   releases/<releaseId>/manifest.json       ReleaseManifest (scrubbed)
 *   saves/<checkpointId>.json                named save: provider checkpoint <-> logical revision
 *   branch.json                              branch identity marker (written on every branch we create)
 *
 * Write order for a revision: blobs -> operations.json -> manifest.json (the commit point) -> world.json.
 * A crash anywhere leaves a consistent disk: stray blobs are reported by findOrphans(), a missing
 * head is recovered by rebuildIndex().
 */
import {
  canonicalJson,
  Checkpoint,
  OperationsFile,
  ReleaseManifest,
  RevisionManifest,
  WorldIndex,
  type AuthorVia,
  type BranchHead,
} from "@buildparty/protocol";
import { AlreadyExistsError, ConflictError, IntegrityError, InvalidError, NotFoundError, StorageError, UnsupportedError } from "../core/errors.js";
import { contentHash, hashHex, toBytes, utf8, type ContentHash } from "../core/hash.js";
import { assertName, normalizeKey } from "../core/paths.js";
import type { BranchInfo, CallOptions, CheckpointTimings, DiskRef, StorageProvider } from "../core/types.js";
import { BLOB_KIND_NAMES, BLOB_KINDS, blobKeys, blobLookupKinds, blobKindsForAsset, checkBlob, parseBlobKey, type BlobKind, type BlobLimits } from "./blob-kinds.js";
import { BlobCache, type BlobCacheOptions } from "./cache.js";

export const WORLD_INDEX_KEY = "world.json";
export const BRANCH_MARKER_KEY = "branch.json";
const MAX_JSON_DOC_BYTES = 8 * 1024 * 1024;

export class MissingDependenciesError extends InvalidError {
  override readonly name: string = "MissingDependenciesError";
  constructor(readonly missing: string[]) {
    super(`revision references ${missing.length} missing blob(s): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}`);
  }
}

export interface PutBlobResult {
  hash: ContentHash;
  kind: BlobKind;
  key: string;
  size: number;
  mime: string;
  /** false when the blob already existed (idempotent). */
  created: boolean;
}

export interface WriteRevisionResult {
  revisionId: string;
  manifestHash: ContentHash;
  operationsHash: ContentHash;
  manifestKey: string;
  /** false when an identical revision already existed. */
  created: boolean;
  /** world.json head advanced. */
  indexUpdated: boolean;
}

export interface VerifyReport {
  revisionId: string;
  ok: boolean;
  manifestHash?: ContentHash;
  files: { key: string; expected: string; actual?: string; ok: boolean; missing: boolean }[];
  errors: string[];
}

export interface ExportedFile {
  key: string;
  /** Content hash of the file bytes. */
  hash: ContentHash;
  size: number;
  role: "revision-manifest" | "release-manifest" | "release-revision" | "blob";
  kind?: BlobKind;
}

export interface SaveRecord {
  schemaVersion: 1;
  kind: "save";
  checkpoint: Checkpoint;
  /** Hash of revisions/<revisionId>/manifest.json at save time. */
  manifestHash: ContentHash;
  provider: {
    provider: "local" | "archil";
    diskId: string;
    branch: string | null;
    checkpointName: string;
    createdAt: string;
    timings?: CheckpointTimings;
  };
}

export interface BranchMarker {
  schemaVersion: 1;
  kind: "branch";
  branch: string;
  fromCheckpoint: string;
  fromBranch: string | null;
  revisionId: string;
  manifestHash: ContentHash;
  createdAt: string;
}

export interface WorldDiskOptions {
  cache?: BlobCacheOptions | false;
  limits?: BlobLimits;
}

const enc = (doc: unknown) => toBytes(canonicalJson(doc));

function parseWith<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } }, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) {
    const first = r.error.issues.slice(0, 3).map((i) => `${i.path.map(String).join(".") || "$"}: ${i.message}`);
    throw new InvalidError(`${what} failed schema validation: ${first.join("; ")}`);
  }
  return r.data;
}

function parseJson(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(utf8(bytes));
  } catch {
    throw new IntegrityError(`${what} is not valid JSON`);
  }
}

function revisionDir(revisionId: string): string {
  assertName("revision", revisionId);
  return `revisions/${revisionId}`;
}

export interface WriteRevisionOptions extends CallOptions {
  updateIndex?: boolean;
  /**
   * Hashes the caller already knows are stored on THIS disk/branch (typically every reference of
   * the parent revision, which was verified when it was written). Only references NOT in this set
   * (and not already seen by this instance) are checked, each with targeted `stat`s.
   */
  knownHashes?: Iterable<string>;
  /**
   * `incremental` (default): targeted `stat`s for unknown references only (bounded concurrency).
   * `full`: list every blob folder and resolve every reference (strict; ignores `knownHashes` and
   * the in-memory presence set).
   */
  verifyDependencies?: "incremental" | "full";
  /** Concurrent `stat`s for incremental verification (default 8). */
  concurrency?: number;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

export class WorldDisk {
  readonly cache: BlobCache | undefined;
  /**
   * Blobs this instance has seen stored on its disk/branch (hex -> kinds): filled by putBlob,
   * getBlob, statBlob/locateBlob hits, blobIndex and successful verification. Sound because blobs
   * are content-addressed, immutable and never deleted by Build Party. Per instance (and so per
   * branch: `onBranch` starts empty). `forgetPresence()` clears it.
   */
  private readonly present = new Map<string, Set<BlobKind>>();

  constructor(
    readonly storage: StorageProvider,
    readonly ref: DiskRef,
    private readonly opts: WorldDiskOptions = {},
  ) {
    this.cache = opts.cache === false ? undefined : new BlobCache(opts.cache ?? {});
  }

  private markPresent(hex: string, kind: BlobKind): void {
    let set = this.present.get(hex);
    if (!set) this.present.set(hex, (set = new Set()));
    set.add(kind);
  }

  private knownPresent(hex: string, kinds: readonly BlobKind[]): boolean {
    const set = this.present.get(hex);
    return Boolean(set && kinds.some((k) => set.has(k)));
  }

  /** Drop the in-memory verified-present set (e.g. after out-of-band deletions). */
  forgetPresence(): void {
    this.present.clear();
  }

  /** Same storage + options, different branch. */
  onBranch(branch: string | undefined): WorldDisk {
    return new WorldDisk(this.storage, branch ? { diskId: this.ref.diskId, branch } : { diskId: this.ref.diskId }, this.opts);
  }

  // -------------------------------------------------------------------------------- blobs
  /**
   * Store a content-addressed blob. With create-only writes (Archil `If-None-Match: *`, local hard
   * link) the happy path is ONE round trip; only when the key already exists do we `stat` it, and
   * an existing object of the wrong size (a truncated/corrupt earlier write) is replaced. Without
   * create-only support: stat, then write.
   */
  async putBlob(kind: BlobKind, data: Uint8Array | string, o: CallOptions & { mime?: string } = {}): Promise<PutBlobResult> {
    const bytes = toBytes(data);
    const { ext, mime } = checkBlob(kind, bytes, { ...(o.mime ? { mime: o.mime } : {}), ...(this.opts.limits ? { limits: this.opts.limits } : {}) });
    const hash = contentHash(bytes);
    const key = `${BLOB_KINDS[kind].dir}/${hashHex(hash)}.${ext}`;
    const result = (created: boolean): PutBlobResult => {
      if (created) this.cache?.set(hashHex(hash), bytes);
      this.markPresent(hashHex(hash), kind);
      return { hash, kind, key, size: bytes.byteLength, mime, created };
    };
    const callOpts: CallOptions = { ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) };
    if (this.storage.capabilities.conditionalCreate) {
      try {
        await this.storage.write(this.ref, key, bytes, { ...callOpts, contentType: mime, ifAbsent: true });
        return result(true);
      } catch (e) {
        if (!(e instanceof StorageError && e.code === "AlreadyExists")) throw e;
      }
      // Exists (identical writer won a race, or an earlier import): content-addressed, so it is ours
      // unless its size is wrong.
      const existing = await this.storage.stat(this.ref, key, callOpts);
      if (existing && existing.size === bytes.byteLength) return result(false);
      await this.storage.write(this.ref, key, bytes, { ...callOpts, contentType: mime });
      return result(true);
    }
    const existing = await this.storage.stat(this.ref, key, callOpts);
    if (existing && existing.size === bytes.byteLength) return result(false);
    try {
      await this.storage.write(this.ref, key, bytes, { ...callOpts, contentType: mime });
    } catch (e) {
      if (!(e instanceof StorageError && e.code === "AlreadyExists")) throw e;
      return result(false);
    }
    return result(true);
  }

  /**
   * Key of a stored blob, or null. Checks only `kinds` (all kinds when omitted). All candidate keys
   * are probed concurrently; the first kind/format in order wins.
   */
  async locateBlob(hash: string, kinds: readonly BlobKind[] = BLOB_KIND_NAMES, o?: CallOptions): Promise<{ key: string; kind: BlobKind } | null> {
    const hit = await this.statBlob(hash, kinds, o);
    return hit ? { key: hit.key, kind: hit.kind } : null;
  }

  /** Like `locateBlob`, with the stored size. One concurrent round of `stat` calls. */
  async statBlob(hash: string, kinds: readonly BlobKind[] = BLOB_KIND_NAMES, o?: CallOptions): Promise<{ key: string; kind: BlobKind; size: number } | null> {
    const candidates = kinds.flatMap((kind) => blobKeys(kind, hash).map((key) => ({ key, kind })));
    const stats = await Promise.all(candidates.map((c) => this.storage.stat(this.ref, c.key, o)));
    for (let i = 0; i < candidates.length; i++) {
      const st = stats[i];
      if (st) {
        this.markPresent(hashHex(hash), candidates[i]!.kind);
        return { ...candidates[i]!, size: st.size };
      }
    }
    return null;
  }

  /** `kind` given: that kind (plus legacy locations, e.g. collision meshes under terrain/). */
  async hasBlob(hash: string, kind?: BlobKind, o?: CallOptions): Promise<boolean> {
    return (await this.locateBlob(hash, kind ? blobLookupKinds(kind) : BLOB_KIND_NAMES, o)) !== null;
  }

  /** Read a blob and verify its sha256 (cache hits were verified on fill). */
  async getBlob(hash: string, kind?: BlobKind, o?: CallOptions): Promise<Uint8Array> {
    const hex = hashHex(hash);
    const hit = this.cache?.get(hex);
    if (hit) return hit;
    const loc = await this.locateBlob(hash, kind ? blobLookupKinds(kind) : BLOB_KIND_NAMES, o);
    if (!loc) throw new NotFoundError(`blob sha256:${hex.slice(0, 12)}… not found${kind ? ` as ${kind}` : ""}`);
    const bytes = await this.storage.read(this.ref, loc.key, o);
    const actual = contentHash(bytes);
    if (actual !== `sha256:${hex}`) throw new IntegrityError(`blob ${loc.key} is corrupt: content hash ${actual.slice(0, 19)}… does not match its name`);
    this.cache?.set(hex, bytes);
    this.markPresent(hex, loc.kind);
    return bytes;
  }

  /** One listing per blob directory: hex -> stored keys. */
  async blobIndex(o?: CallOptions): Promise<Map<string, { key: string; kind: BlobKind; size: number }[]>> {
    const out = new Map<string, { key: string; kind: BlobKind; size: number }[]>();
    const dirs = [...new Set(BLOB_KIND_NAMES.map((k) => BLOB_KINDS[k].dir))];
    const lists = await Promise.all(dirs.map((d) => this.storage.list(this.ref, `${d}/`, { ...o, recursive: true })));
    for (const l of lists) {
      for (const obj of l.objects) {
        const p = parseBlobKey(obj.key);
        if (!p) continue;
        const arr = out.get(p.hex) ?? [];
        arr.push({ key: obj.key, kind: p.kind, size: obj.size });
        this.markPresent(p.hex, p.kind);
        out.set(p.hex, arr);
      }
    }
    return out;
  }

  // ------------------------------------------------------------------------- documents
  private async readDoc(key: string, o?: CallOptions): Promise<{ bytes: Uint8Array; value: unknown }> {
    const bytes = await this.storage.read(this.ref, key, { ...o, maxBytes: MAX_JSON_DOC_BYTES });
    return { bytes, value: parseJson(bytes, key) };
  }

  private async readDocIfExists(key: string, o?: CallOptions): Promise<{ bytes: Uint8Array; value: unknown } | null> {
    try {
      return await this.readDoc(key, o);
    } catch (e) {
      if (e instanceof StorageError && e.code === "NotFound") return null;
      throw e;
    }
  }

  /**
   * Write an immutable document: idempotent when identical, Conflict when different. Uses
   * create-only writes where the provider supports them (race-free), else check-then-write.
   */
  private async writeImmutable(key: string, bytes: Uint8Array, o?: CallOptions): Promise<boolean> {
    const same = (other: Uint8Array) => Buffer.compare(Buffer.from(other), Buffer.from(bytes)) === 0;
    if (this.storage.capabilities.conditionalCreate) {
      // Create-only put first: ONE round trip when the document is new (the common case); only on
      // AlreadyExists do we read it back to tell "identical" (idempotent) from "different" (Conflict).
      try {
        await this.storage.write(this.ref, key, bytes, { ...o, contentType: "application/json", ifAbsent: true });
        return true;
      } catch (e) {
        if (!(e instanceof StorageError && e.code === "AlreadyExists")) throw e;
        const now = await this.storage.read(this.ref, key, { ...o, maxBytes: MAX_JSON_DOC_BYTES });
        if (same(now)) return false;
        throw new ConflictError(`${key} already exists with different content (immutable)`);
      }
    }
    const existing = await this.storage.read(this.ref, key, { ...o, maxBytes: MAX_JSON_DOC_BYTES }).catch((e) => {
      if (e instanceof StorageError && e.code === "NotFound") return null;
      throw e;
    });
    if (existing) {
      if (same(existing)) return false;
      throw new ConflictError(`${key} already exists with different content (immutable)`);
    }
    await this.storage.writeAtomic(this.ref, key, bytes, { ...o, contentType: "application/json" });
    return true;
  }

  // ------------------------------------------------------------------------- revisions
  /** Every blob hash a manifest references, with the blob kinds that may hold it. */
  static manifestRefs(m: RevisionManifest): { hash: string; kinds: BlobKind[]; from: string }[] {
    const refs: { hash: string; kinds: BlobKind[]; from: string }[] = [];
    m.snapshots.entities.forEach((e, i) => refs.push({ hash: e.hash, kinds: ["object"], from: `snapshots.entities[${i}]` }));
    refs.push({ hash: m.snapshots.environment, kinds: ["object"], from: "snapshots.environment" });
    refs.push({ hash: m.snapshots.rules, kinds: ["object"], from: "snapshots.rules" });
    refs.push({ hash: m.terrain.descriptor, kinds: ["object"], from: "terrain.descriptor" });
    refs.push({ hash: m.terrain.heights, kinds: ["terrain"], from: "terrain.heights" });
    m.assets.forEach((a, i) => {
      refs.push({ hash: a.hash, kinds: blobKindsForAsset(a.kind), from: `assets[${i}]` });
      a.dependsOn.forEach((d, j) => refs.push({ hash: d, kinds: [...BLOB_KIND_NAMES], from: `assets[${i}].dependsOn[${j}]` }));
    });
    return refs;
  }

  private resolveRefs(refs: { hash: string; kinds: BlobKind[] }[], index: Map<string, { key: string; kind: BlobKind; size: number }[]>): { found: Map<string, { key: string; kind: BlobKind }>; missing: string[] } {
    const found = new Map<string, { key: string; kind: BlobKind }>();
    const missing: string[] = [];
    for (const r of refs) {
      const hex = hashHex(r.hash);
      const hit = index.get(hex)?.find((x) => r.kinds.includes(x.kind));
      if (hit) found.set(`${hex}|${r.kinds.join(",")}`, hit);
      else if (!missing.includes(r.hash)) missing.push(r.hash);
    }
    return { found, missing };
  }

  /**
   * References of `manifest` that are not stored on this disk. Incremental (default): skips
   * `knownHashes` and blobs this instance already saw, then targeted `stat`s per remaining
   * reference with bounded concurrency — never a folder listing. Full: one listing per blob folder.
   */
  async missingDependencies(manifest: RevisionManifest, o: Pick<WriteRevisionOptions, "knownHashes" | "verifyDependencies" | "concurrency" | "signal" | "timeoutMs"> = {}): Promise<string[]> {
    const call: CallOptions = { ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) };
    const refs = WorldDisk.manifestRefs(manifest);
    if (o.verifyDependencies === "full") return this.resolveRefs(refs, await this.blobIndex(call)).missing;
    const known = new Set<string>();
    for (const h of o.knownHashes ?? []) known.add(hashHex(h));
    const todo = new Map<string, { hash: string; kinds: BlobKind[] }>();
    for (const r of refs) {
      const hex = hashHex(r.hash);
      if (known.has(hex) || this.knownPresent(hex, r.kinds)) continue;
      const k = `${hex}|${r.kinds.join(",")}`;
      if (!todo.has(k)) todo.set(k, { hash: r.hash, kinds: r.kinds });
    }
    // Two phases: kind-specific references first; a hash referenced with "any kind" (dependsOn)
    // is then usually already known present and costs nothing (instead of a stat per kind).
    const all = [...todo.values()];
    const specific = all.filter((r) => r.kinds.length < BLOB_KIND_NAMES.length);
    const limit = Math.max(1, Math.min(32, o.concurrency ?? 8));
    const missing: string[] = [];
    const check = async (items: { hash: string; kinds: BlobKind[] }[]) => {
      const found = await mapLimit(items, limit, (r) => (this.knownPresent(hashHex(r.hash), r.kinds) ? Promise.resolve(true) : this.statBlob(r.hash, r.kinds, call).then((x) => x !== null)));
      items.forEach((r, i) => {
        if (!found[i] && !missing.includes(r.hash)) missing.push(r.hash);
      });
    };
    await check(specific);
    await check(all.filter((r) => r.kinds.length >= BLOB_KIND_NAMES.length));
    return missing;
  }

  /**
   * Validate (protocol schemas), verify every referenced blob exists on THIS disk (incrementally by
   * default, see `missingDependencies`), then write operations.json and the immutable
   * manifest.json (commit point, create-only), then advance world.json.
   * Single-entity edit with `knownHashes` = parent references: 1 `stat` per new blob (0 if this
   * instance stored it), 2 create-only puts, world.json read + write.
   */
  async writeRevision(manifestInput: unknown, operationsInput: unknown, o: WriteRevisionOptions = {}): Promise<WriteRevisionResult> {
    let manifest = parseWith(RevisionManifest, manifestInput, "revision manifest");
    const operations = parseWith(OperationsFile, operationsInput, "operations file");
    if (operations.worldId !== manifest.worldId || operations.branchId !== manifest.branchId) throw new InvalidError("operations file belongs to a different world/branch");
    if (operations.toRevision !== manifest.revision) throw new InvalidError(`operations.toRevision ${operations.toRevision} != manifest.revision ${manifest.revision}`);
    const opIds = new Set(operations.operations.map((x) => x.operationId));
    const unknownOps = manifest.operationIds.filter((id) => !opIds.has(id));
    if (unknownOps.length) throw new InvalidError(`manifest lists operations missing from operations.json: ${unknownOps.slice(0, 3).join(", ")}`);

    const opsBytes = enc(operations);
    const operationsHash = contentHash(opsBytes);
    const declared = manifest.checksums["operations.json"];
    if (declared !== undefined && declared !== operationsHash) throw new IntegrityError("manifest.checksums['operations.json'] does not match the operations file");
    if (declared === undefined) manifest = { ...manifest, checksums: { ...manifest.checksums, "operations.json": operationsHash } };

    const dir = revisionDir(manifest.revisionId);
    const manifestBytes = enc(manifest);
    const manifestHash = contentHash(manifestBytes);
    const call: CallOptions = { ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) };
    const missing = await this.missingDependencies(manifest, o);
    if (missing.length) throw new MissingDependenciesError(missing);
    // operations.json, then manifest.json LAST (the commit point). Both are create-only puts: no
    // pre-read; an existing document is read back only on AlreadyExists (idempotent vs Conflict).
    await this.writeImmutable(`${dir}/operations.json`, opsBytes, call);
    let created: boolean;
    try {
      created = await this.writeImmutable(`${dir}/manifest.json`, manifestBytes, call);
    } catch (e) {
      if (e instanceof ConflictError) throw new ConflictError(`revision ${manifest.revisionId} already exists with different content (immutable)`);
      throw e;
    }
    let indexUpdated = false;
    if (o.updateIndex !== false) indexUpdated = await this.advanceHead(manifest, o);
    return { revisionId: manifest.revisionId, manifestHash, operationsHash, manifestKey: `${dir}/manifest.json`, created, indexUpdated };
  }

  private async advanceHead(m: RevisionManifest, o?: CallOptions): Promise<boolean> {
    const idx = await this.readWorldIndex(o).catch((e) => {
      if (e instanceof StorageError && e.code === "NotFound") return null;
      throw e;
    });
    if (!idx || idx.worldId !== m.worldId) return false;
    const branches = idx.branches.map((b) => ({ ...b }));
    const cur = branches.find((b) => b.branchId === m.branchId);
    if (cur && cur.head.revision >= m.revision) return false;
    if (cur) cur.head = { revision: m.revision, revisionId: m.revisionId };
    else branches.push({ branchId: m.branchId, head: { revision: m.revision, revisionId: m.revisionId }, createdFrom: null });
    await this.writeWorldIndex({ ...idx, branches }, o);
    return true;
  }

  async readRevision(revisionId: string, o?: CallOptions): Promise<{ manifest: RevisionManifest; manifestHash: ContentHash; operations: OperationsFile | null }> {
    const dir = revisionDir(revisionId);
    const doc = await this.readDoc(`${dir}/manifest.json`, o);
    const manifest = parseWith(RevisionManifest, doc.value, `${dir}/manifest.json`);
    if (manifest.revisionId !== revisionId) throw new IntegrityError(`${dir}/manifest.json names revision ${manifest.revisionId}`);
    const opsDoc = await this.readDocIfExists(`${dir}/operations.json`, o);
    let operations: OperationsFile | null = null;
    if (opsDoc) {
      const want = manifest.checksums["operations.json"];
      if (want && contentHash(opsDoc.bytes) !== want) throw new IntegrityError(`${dir}/operations.json does not match the manifest checksum`);
      operations = parseWith(OperationsFile, opsDoc.value, `${dir}/operations.json`);
    }
    return { manifest, manifestHash: contentHash(doc.bytes), operations };
  }

  /** Revision ids that have a committed manifest.json. */
  async listRevisions(o?: CallOptions): Promise<string[]> {
    const l = await this.storage.list(this.ref, "revisions/", { ...o, recursive: true });
    const ids = new Set<string>();
    for (const obj of l.objects) {
      const m = /^revisions\/([A-Za-z0-9_-]{1,100})\/manifest\.json$/.exec(obj.key);
      if (m) ids.add(m[1]!);
    }
    return [...ids].sort();
  }

  // ------------------------------------------------------------------------- index
  async readWorldIndex(o?: CallOptions): Promise<WorldIndex> {
    const doc = await this.readDoc(WORLD_INDEX_KEY, o);
    return parseWith(WorldIndex, doc.value, WORLD_INDEX_KEY);
  }

  async writeWorldIndex(index: unknown, o?: CallOptions): Promise<WorldIndex> {
    const idx = parseWith(WorldIndex, index, WORLD_INDEX_KEY);
    await this.storage.writeAtomic(this.ref, WORLD_INDEX_KEY, toBytes(`${JSON.stringify(idx, null, 2)}\n`), { ...o, contentType: "application/json" });
    return idx;
  }

  /**
   * Recover world.json heads by scanning revisions/: per branch, the highest revision whose
   * manifest validates and whose operations.json matches its checksum. Fields that cannot be
   * derived (title, owner, ...) come from the existing index or `base`.
   */
  async rebuildIndex(base?: Omit<WorldIndex, "branches">, o?: CallOptions): Promise<{ index: WorldIndex; scanned: number; skipped: { revisionId: string; reason: string }[] }> {
    const existing = await this.readWorldIndex(o).catch(() => null);
    const meta = existing ?? base;
    if (!meta) throw new NotFoundError("world.json is missing and no base index fields were supplied");
    const heads = new Map<string, { revision: number; revisionId: string }>();
    const skipped: { revisionId: string; reason: string }[] = [];
    const ids = await this.listRevisions(o);
    for (const id of ids) {
      try {
        const { manifest, operations } = await this.readRevision(id, o);
        if (manifest.worldId !== meta.worldId) throw new IntegrityError(`belongs to world ${manifest.worldId}`);
        if (manifest.checksums["operations.json"] && !operations) throw new IntegrityError("operations.json missing");
        const cur = heads.get(manifest.branchId);
        if (!cur || manifest.revision > cur.revision) heads.set(manifest.branchId, { revision: manifest.revision, revisionId: manifest.revisionId });
      } catch (e) {
        skipped.push({ revisionId: id, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    const prior = new Map((existing?.branches ?? []).map((b) => [b.branchId, b] as const));
    const branches: BranchHead[] = [];
    const names = new Set([...prior.keys(), ...heads.keys(), meta.defaultBranch]);
    for (const name of names) {
      const h = heads.get(name);
      branches.push({
        branchId: name,
        head: h ? { revision: h.revision, revisionId: h.revisionId } : { revision: 0, revisionId: null },
        createdFrom: prior.get(name)?.createdFrom ?? null,
      });
    }
    const index = await this.writeWorldIndex({ ...meta, branches }, o);
    return { index, scanned: ids.length, skipped };
  }

  // ------------------------------------------------------------------------- integrity
  /** Recompute the hashes of a revision's manifest, sibling files and every dependency. */
  async verifyRevision(revisionId: string, o?: CallOptions): Promise<VerifyReport> {
    const report: VerifyReport = { revisionId, ok: false, files: [], errors: [] };
    let manifest: RevisionManifest;
    try {
      const doc = await this.readDoc(`${revisionDir(revisionId)}/manifest.json`, o);
      manifest = parseWith(RevisionManifest, doc.value, "manifest");
      report.manifestHash = contentHash(doc.bytes);
      if (canonicalJson(manifest) !== utf8(doc.bytes)) report.errors.push("manifest.json is not in canonical form");
    } catch (e) {
      report.errors.push(`manifest: ${e instanceof Error ? e.message : String(e)}`);
      return report;
    }
    for (const [rel, expected] of Object.entries(manifest.checksums)) {
      const key = `${revisionDir(revisionId)}/${normalizeKey(rel)}`;
      const v = await this.storage.verify(this.ref, key, expected, o);
      report.files.push({ key, expected, ...(v.actual ? { actual: v.actual } : {}), ok: v.ok, missing: v.missing });
    }
    const index = await this.blobIndex(o);
    const seen = new Set<string>();
    for (const r of WorldDisk.manifestRefs(manifest)) {
      const hex = hashHex(r.hash);
      if (seen.has(`${hex}|${r.kinds.join(",")}`)) continue;
      seen.add(`${hex}|${r.kinds.join(",")}`);
      const hit = index.get(hex)?.find((x) => r.kinds.includes(x.kind));
      if (!hit) {
        report.files.push({ key: `(${r.from})`, expected: r.hash, ok: false, missing: true });
        continue;
      }
      const v = await this.storage.verify(this.ref, hit.key, r.hash, o);
      if (!v.ok) {
        this.cache?.delete(hex);
        this.present.get(hex)?.delete(hit.kind);
      } else this.markPresent(hex, hit.kind);
      report.files.push({ key: hit.key, expected: r.hash, ...(v.actual ? { actual: v.actual } : {}), ok: v.ok, missing: v.missing });
    }
    report.ok = report.errors.length === 0 && report.files.every((f) => f.ok);
    return report;
  }

  /**
   * Blobs referenced by no revision manifest and no release. REPORT ONLY — never deletes
   * (checkpoints may still reference them, and deletion policy belongs to the caller).
   */
  async findOrphans(o?: CallOptions): Promise<{ key: string; kind: BlobKind; hash: ContentHash; size: number }[]> {
    const referenced = new Set<string>();
    for (const id of await this.listRevisions(o)) {
      try {
        const { manifest } = await this.readRevision(id, o);
        for (const r of WorldDisk.manifestRefs(manifest)) referenced.add(hashHex(r.hash));
      } catch {
        /* unreadable revision: its blobs are reported as orphans; verifyRevision explains why */
      }
    }
    for (const rel of await this.listReleases(o)) {
      if (rel.thumbnail) referenced.add(hashHex(rel.thumbnail));
    }
    const out: { key: string; kind: BlobKind; hash: ContentHash; size: number }[] = [];
    for (const [hex, entries] of await this.blobIndex(o)) {
      if (referenced.has(hex)) continue;
      for (const e of entries) out.push({ key: e.key, kind: e.kind, hash: `sha256:${hex}`, size: e.size });
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  // ------------------------------------------------------------------------- releases
  async writeRelease(release: unknown, o?: CallOptions): Promise<{ key: string; hash: ContentHash; created: boolean }> {
    const rel = parseWith(ReleaseManifest, release, "release manifest");
    const { manifest } = await this.readRevision(rel.revisionId, o);
    if (manifest.worldId !== rel.worldId || manifest.revision !== rel.revision) throw new InvalidError("release does not match its revision (world / revision number)");
    if (rel.thumbnail && !(await this.hasBlob(rel.thumbnail, "preview", o))) throw new MissingDependenciesError([rel.thumbnail]);
    assertName("release", rel.releaseId);
    const key = `releases/${rel.releaseId}/manifest.json`;
    const bytes = enc(rel);
    const created = await this.writeImmutable(key, bytes, o);
    return { key, hash: contentHash(bytes), created };
  }

  async listReleases(o?: CallOptions): Promise<ReleaseManifest[]> {
    const l = await this.storage.list(this.ref, "releases/", { ...o, recursive: true });
    const out: ReleaseManifest[] = [];
    for (const obj of l.objects) {
      if (!/^releases\/[A-Za-z0-9_-]+\/manifest\.json$/.test(obj.key)) continue;
      const doc = await this.readDoc(obj.key, o);
      out.push(parseWith(ReleaseManifest, doc.value, obj.key));
    }
    return out;
  }

  /**
   * Files a release of `revisionId` consists of: the revision manifest, every blob reachable from
   * it (transitively through `dependsOn`), and optionally the release manifest + its thumbnail.
   * NOTHING else: no operations.json (edit history carries actors/jobs), no saves, chat logs,
   * private notes, drafts or worker logs — whatever else lives on the disk.
   */
  async exportRelease(revisionId: string, o: CallOptions & { releaseId?: string } = {}): Promise<ExportedFile[]> {
    const { manifest, manifestHash } = await this.readRevision(revisionId, o);
    const files: ExportedFile[] = [];
    const manifestKey = `${revisionDir(revisionId)}/manifest.json`;
    const mstat = await this.storage.stat(this.ref, manifestKey, o);
    files.push({ key: manifestKey, hash: manifestHash, size: mstat?.size ?? 0, role: "revision-manifest" });
    const index = await this.blobIndex(o);
    const refs = WorldDisk.manifestRefs(manifest);
    if (o.releaseId) {
      assertName("release", o.releaseId);
      const key = `releases/${o.releaseId}/manifest.json`;
      const doc = await this.readDoc(key, o);
      const rel = parseWith(ReleaseManifest, doc.value, key);
      if (rel.revisionId !== revisionId) throw new InvalidError(`release ${o.releaseId} is for revision ${rel.revisionId}`);
      files.push({ key, hash: contentHash(doc.bytes), size: doc.bytes.byteLength, role: "release-manifest" });
      if (rel.thumbnail) refs.push({ hash: rel.thumbnail, kinds: ["preview"], from: "release.thumbnail" });
    }
    const { found, missing } = this.resolveRefs(refs, index);
    if (missing.length) throw new MissingDependenciesError(missing);
    const keys = new Set<string>();
    for (const [, hit] of found) {
      if (keys.has(hit.key)) continue;
      keys.add(hit.key);
      const p = parseBlobKey(hit.key)!;
      const size = index.get(p.hex)?.find((x) => x.key === hit.key)?.size ?? 0;
      files.push({ key: hit.key, hash: `sha256:${p.hex}`, size, role: "blob", kind: hit.kind });
    }
    return files;
  }

  /**
   * Copy a release's files into another disk (cross-owner remix into a NEW disk). Every byte is
   * re-hashed on read; blobs go through putBlob (idempotent); manifests are written immutably.
   */
  async copyReleaseTo(target: WorldDisk, revisionId: string, o: CallOptions & { releaseId?: string } = {}): Promise<{ copied: string[]; skipped: string[] }> {
    if (target.ref.diskId === this.ref.diskId) throw new InvalidError("copyReleaseTo needs a different disk (remixes go into a new disk)");
    const files = await this.exportRelease(revisionId, o);
    const copied: string[] = [];
    const skipped: string[] = [];
    for (const f of files) {
      if (f.role === "blob") {
        const bytes = await this.getBlob(f.hash, f.kind, o);
        const r = await target.putBlob(f.kind!, bytes, o);
        if (r.hash !== f.hash) throw new IntegrityError(`copy of ${f.key} changed its hash`);
        (r.created ? copied : skipped).push(f.key);
      }
    }
    // Manifests last: the target only sees a revision once all its blobs are there.
    for (const f of files) {
      if (f.role === "blob") continue;
      const bytes = await this.storage.read(this.ref, f.key, o);
      if (contentHash(bytes) !== f.hash) throw new IntegrityError(`${f.key} changed while copying`);
      const created = await target.writeImmutable(f.key, bytes, o);
      (created ? copied : skipped).push(f.key);
    }
    return { copied, skipped };
  }

  // ------------------------------------------------------------- scrubbed releases (additive)
  /**
   * A scrubbed release is self-contained under `releases/<releaseId>/`: `revision.json` (a revision
   * manifest whose private ids were pseudonymised and whose snapshot docs were rewritten
   * accordingly) and `manifest.json` (the public ReleaseManifest), plus the content-addressed blobs
   * the scrubbed revision references. The draft revision it was made from is NOT part of it.
   */
  static releaseRevisionKey(releaseId: string): string {
    assertName("release", releaseId);
    return `releases/${releaseId}/revision.json`;
  }

  /** Write the scrubbed revision of a release (immutable; every referenced blob must exist). */
  async writeReleaseRevision(releaseId: string, manifestInput: unknown, o: CallOptions = {}): Promise<{ key: string; hash: ContentHash; created: boolean }> {
    const manifest = parseWith(RevisionManifest, manifestInput, "release revision manifest");
    const missing = await this.missingDependencies(manifest, { ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) });
    if (missing.length) throw new MissingDependenciesError(missing);
    const key = WorldDisk.releaseRevisionKey(releaseId);
    const bytes = enc(manifest);
    const created = await this.writeImmutable(key, bytes, o);
    return { key, hash: contentHash(bytes), created };
  }

  async readReleaseRevision(releaseId: string, o?: CallOptions): Promise<{ manifest: RevisionManifest; manifestHash: ContentHash }> {
    const key = WorldDisk.releaseRevisionKey(releaseId);
    const doc = await this.readDoc(key, o);
    return { manifest: parseWith(RevisionManifest, doc.value, key), manifestHash: contentHash(doc.bytes) };
  }

  /** Write the public ReleaseManifest of a scrubbed release (checked against its revision.json). */
  async writeScrubbedRelease(release: unknown, o?: CallOptions): Promise<{ key: string; hash: ContentHash; created: boolean }> {
    const rel = parseWith(ReleaseManifest, release, "release manifest");
    const { manifest } = await this.readReleaseRevision(rel.releaseId, o);
    if (manifest.worldId !== rel.worldId || manifest.revision !== rel.revision || manifest.revisionId !== rel.revisionId) throw new InvalidError("release does not match its scrubbed revision");
    if (rel.thumbnail && !(await this.hasBlob(rel.thumbnail, "preview", o))) throw new MissingDependenciesError([rel.thumbnail]);
    const key = `releases/${rel.releaseId}/manifest.json`;
    const bytes = enc(rel);
    const created = await this.writeImmutable(key, bytes, o);
    return { key, hash: contentHash(bytes), created };
  }

  async readReleaseManifest(releaseId: string, o?: CallOptions): Promise<{ release: ReleaseManifest; hash: ContentHash }> {
    assertName("release", releaseId);
    const key = `releases/${releaseId}/manifest.json`;
    const doc = await this.readDoc(key, o);
    return { release: parseWith(ReleaseManifest, doc.value, key), hash: contentHash(doc.bytes) };
  }

  /**
   * Every file of a scrubbed release: `revision.json`, `manifest.json` and each blob reachable from
   * the scrubbed revision (plus the thumbnail). Nothing else on the disk is included.
   */
  async exportScrubbedRelease(releaseId: string, o: CallOptions = {}): Promise<ExportedFile[]> {
    const { manifest, manifestHash } = await this.readReleaseRevision(releaseId, o);
    const revKey = WorldDisk.releaseRevisionKey(releaseId);
    const files: ExportedFile[] = [];
    const rstat = await this.storage.stat(this.ref, revKey, o);
    files.push({ key: revKey, hash: manifestHash, size: rstat?.size ?? 0, role: "release-revision" });
    const relKey = `releases/${releaseId}/manifest.json`;
    const relDoc = await this.readDoc(relKey, o);
    const rel = parseWith(ReleaseManifest, relDoc.value, relKey);
    files.push({ key: relKey, hash: contentHash(relDoc.bytes), size: relDoc.bytes.byteLength, role: "release-manifest" });
    const refs = WorldDisk.manifestRefs(manifest);
    if (rel.thumbnail) refs.push({ hash: rel.thumbnail, kinds: ["preview"], from: "release.thumbnail" });
    const seen = new Set<string>();
    const missing: string[] = [];
    await mapLimit(refs, 8, async (r) => {
      const k = `${hashHex(r.hash)}|${r.kinds.join(",")}`;
      if (seen.has(k)) return;
      seen.add(k);
      const hit = await this.statBlob(r.hash, r.kinds, o);
      if (!hit) {
        missing.push(r.hash);
        return;
      }
      if (files.some((f) => f.key === hit.key)) return;
      files.push({ key: hit.key, hash: `sha256:${hashHex(r.hash)}`, size: hit.size, role: "blob", kind: hit.kind });
    });
    if (missing.length) throw new MissingDependenciesError(missing);
    return files;
  }

  /**
   * Copy a scrubbed release into ANOTHER disk (cross-owner remix into a new disk): only the files
   * of `exportScrubbedRelease`, every byte re-hashed; blobs first, the release documents last.
   */
  async copyScrubbedReleaseTo(target: WorldDisk, releaseId: string, o: CallOptions = {}): Promise<{ copied: string[]; skipped: string[]; files: ExportedFile[] }> {
    if (target.ref.diskId === this.ref.diskId) throw new InvalidError("copyScrubbedReleaseTo needs a different disk (remixes go into a new disk)");
    const files = await this.exportScrubbedRelease(releaseId, o);
    const copied: string[] = [];
    const skipped: string[] = [];
    await mapLimit(
      files.filter((f) => f.role === "blob"),
      8,
      async (f) => {
        const bytes = await this.getBlob(f.hash, f.kind, o);
        const r = await target.putBlob(f.kind!, bytes, o);
        if (r.hash !== f.hash) throw new IntegrityError(`copy of ${f.key} changed its hash`);
        (r.created ? copied : skipped).push(f.key);
      },
    );
    for (const f of files) {
      if (f.role === "blob") continue;
      const bytes = await this.storage.read(this.ref, f.key, o);
      if (contentHash(bytes) !== f.hash) throw new IntegrityError(`${f.key} changed while copying`);
      const created = await target.writeImmutable(f.key, bytes, o);
      (created ? copied : skipped).push(f.key);
    }
    return { copied, skipped, files };
  }

  // ------------------------------------------------------------------------- saves / branches
  /**
   * Named save: flush, take a provider checkpoint, and record which logical revision (and exact
   * manifest hash) it captures in saves/<checkpointId>.json.
   */
  async createSave(input: { checkpointId: string; name: string; revisionId: string; createdBy: string; createdVia: AuthorVia; note?: string }, o?: CallOptions): Promise<SaveRecord> {
    if (!this.storage.capabilities.checkpoints) throw new UnsupportedError(`${this.storage.provider} storage has no checkpoint support configured`);
    assertName("checkpoint", input.checkpointId);
    const saveKey = `saves/${input.checkpointId}.json`;
    if (await this.storage.exists(this.ref, saveKey, o)) throw new AlreadyExistsError(`save ${input.checkpointId} already exists`);
    const { manifest, manifestHash } = await this.readRevision(input.revisionId, o);
    await this.storage.flush(this.ref, o);
    const info = await this.storage.createCheckpoint(this.ref, input.checkpointId, o);
    const checkpoint = parseWith(
      Checkpoint,
      {
        schemaVersion: 1,
        kind: "checkpoint",
        checkpointId: input.checkpointId,
        worldId: manifest.worldId,
        branchId: manifest.branchId,
        revision: manifest.revision,
        revisionId: manifest.revisionId,
        name: input.name,
        ...(input.note !== undefined ? { note: input.note } : {}),
        createdBy: input.createdBy,
        createdVia: input.createdVia,
        createdAt: info.createdAt,
      },
      "checkpoint record",
    );
    const record: SaveRecord = {
      schemaVersion: 1,
      kind: "save",
      checkpoint,
      manifestHash,
      provider: {
        provider: this.storage.provider,
        diskId: this.ref.diskId,
        branch: this.ref.branch ?? null,
        checkpointName: info.name,
        createdAt: info.createdAt,
        ...(info.timings ? { timings: info.timings } : {}),
      },
    };
    await this.writeImmutable(saveKey, enc(record), o);
    return record;
  }

  async readSave(checkpointId: string, o?: CallOptions): Promise<SaveRecord> {
    assertName("checkpoint", checkpointId);
    const doc = await this.readDoc(`saves/${checkpointId}.json`, o);
    const rec = doc.value as SaveRecord;
    if (rec?.kind !== "save" || rec.schemaVersion !== 1) throw new IntegrityError(`saves/${checkpointId}.json is not a save record`);
    parseWith(Checkpoint, rec.checkpoint, "save checkpoint");
    return rec;
  }

  async listSaves(o?: CallOptions): Promise<SaveRecord[]> {
    const l = await this.storage.list(this.ref, "saves/", { ...o, recursive: true });
    const out: SaveRecord[] = [];
    for (const obj of l.objects) {
      const m = /^saves\/([A-Za-z0-9_-]+)\.json$/.exec(obj.key);
      if (m) out.push(await this.readSave(m[1]!, o));
    }
    return out;
  }

  /**
   * Create a provider branch from a save's checkpoint and PROVE the new branch is what we think:
   *  1. the save's revision manifest reads back from the branch with the exact recorded hash;
   *  2. a branch marker written to the branch reads back from the branch;
   *  3. the parent (root or source branch) does NOT see that marker — so writes are not silently
   *     landing on root (Archil: the SDK Disk object is root-only; branches go through `{disk}.{branch}`).
   */
  async branchFromSave(checkpointId: string, branchName: string, o?: CallOptions): Promise<{ branch: BranchInfo; disk: WorldDisk; marker: BranchMarker }> {
    assertName("branch", branchName);
    const save = await this.readSave(checkpointId, o);
    if (save.provider.diskId !== this.ref.diskId) throw new InvalidError("save belongs to another disk");
    const fromBranch = save.provider.branch ?? undefined;
    const branch = await this.storage.createBranch(this.ref.diskId, branchName, {
      fromCheckpoint: save.provider.checkpointName,
      ...(fromBranch ? { fromBranch } : {}),
      ...(o?.signal ? { signal: o.signal } : {}),
      ...(o?.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    });
    if (branch.ref.branch !== branchName) throw new IntegrityError(`provider created branch ${branch.ref.branch}, expected ${branchName}`);
    const disk = this.onBranch(branchName);
    const parent = this.onBranch(fromBranch);

    const { manifestHash } = await disk.readRevision(save.checkpoint.revisionId, o);
    if (manifestHash !== save.manifestHash) throw new IntegrityError(`branch ${branchName} does not contain revision ${save.checkpoint.revisionId} as saved (manifest hash differs)`);

    const marker: BranchMarker = {
      schemaVersion: 1,
      kind: "branch",
      branch: branchName,
      fromCheckpoint: save.provider.checkpointName,
      fromBranch: fromBranch ?? null,
      revisionId: save.checkpoint.revisionId,
      manifestHash: save.manifestHash,
      createdAt: branch.createdAt,
    };
    const markerBytes = enc(marker);
    await this.storage.writeAtomic(disk.ref, BRANCH_MARKER_KEY, markerBytes, { ...o, contentType: "application/json" });
    const back = await this.storage.read(disk.ref, BRANCH_MARKER_KEY, o);
    if (Buffer.compare(Buffer.from(back), Buffer.from(markerBytes)) !== 0) throw new IntegrityError(`branch marker did not read back from ${branchName}`);
    const parentMarker = await parent.readDocIfExists(BRANCH_MARKER_KEY, o);
    if (parentMarker && (parentMarker.value as Partial<BranchMarker>)?.branch === branchName) {
      throw new IntegrityError(`writes to branch ${branchName} landed on its parent (${fromBranch ?? "root"}): refusing to use it`);
    }
    return { branch, disk, marker };
  }

  async readBranchMarker(o?: CallOptions): Promise<BranchMarker | null> {
    const doc = await this.readDocIfExists(BRANCH_MARKER_KEY, o);
    return doc ? (doc.value as BranchMarker) : null;
  }
}
