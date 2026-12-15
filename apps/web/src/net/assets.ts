/**
 * Content-addressed blobs through the server's asset gateway
 * (`GET /api/assets/:worldId/:branchId/:kind/:hash`, cookie auth, immutable caching; `?revision=N`
 * serves a past revision's blobs, for visiting / comparing old versions).
 *
 * Before entities are swapped in, their dependencies are preloaded here: model GLBs (registered in
 * the RecipeStore so the mesh provider serves them by hash) and BPCM collision meshes (decoded for
 * the client physics world). Bytes are verified against their sha256 before use. Unknown kinds are
 * tried in a short, fixed order because `edit.committed` does not carry asset kinds.
 */
import { contentHashOfBytes } from "@buildparty/protocol";
import type { Entity, SnapshotAsset } from "@buildparty/protocol";
import type { RecipeStore } from "../engine/procgenMeshes";

export interface CollisionMesh {
  vertices: Float32Array;
  indices: Uint32Array;
}

const BPCM_MAGIC = 0x4d435042; // "BPCM" little-endian

export function decodeCollisionMesh(bytes: ArrayBuffer): CollisionMesh {
  const dv = new DataView(bytes);
  if (bytes.byteLength < 16 || dv.getUint32(0, true) !== BPCM_MAGIC || dv.getUint32(4, true) !== 1) throw new Error("not a BPCM v1 collision mesh");
  const nv = dv.getUint32(8, true);
  const ni = dv.getUint32(12, true);
  if (16 + nv * 12 + ni * 4 !== bytes.byteLength || ni % 3 !== 0) throw new Error("collision mesh size mismatch");
  return { vertices: new Float32Array(bytes.slice(16, 16 + nv * 12)), indices: new Uint32Array(bytes.slice(16 + nv * 12)) };
}

export function modelHashesOf(entities: Iterable<Entity>): string[] {
  const out = new Set<string>();
  for (const e of entities) {
    const m = (e.assets as { model?: string }).model;
    if (m) out.add(m);
  }
  return [...out];
}

export function collisionHashesOf(entities: Iterable<Entity>): string[] {
  const out = new Set<string>();
  for (const e of entities) {
    const s = e.collision.shape as { kind: string; mesh?: string };
    if (s.kind === "meshProxy" && s.mesh) out.add(s.mesh);
  }
  return [...out];
}

export class AssetLoader {
  readonly collision = new Map<string, CollisionMesh>();
  private readonly kinds = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<ArrayBuffer | null>>();
  readonly stats = { fetched: 0, bytes: 0, failed: 0, ms: 0 };
  private disposed = false;

  constructor(
    private readonly worldId: string,
    /** Set from the first snapshot (the ticket names the branch; the gateway URL needs it). */
    public branchId: string,
    private readonly recipes: RecipeStore,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  /** Remember gateway kinds from a snapshot's asset list. */
  noteAssets(assets: readonly SnapshotAsset[]): void {
    for (const a of assets) this.kinds.set(a.hash, a.kind);
  }

  /** Gateway URL of a blob; `revision` asks for a past revision of the branch (`?revision=N`). */
  assetUrl(kind: string, hash: string, revision?: number): string {
    const base = `/api/assets/${encodeURIComponent(this.worldId)}/${encodeURIComponent(this.branchId)}/${kind}/${encodeURIComponent(hash)}`;
    return revision !== undefined && Number.isInteger(revision) && revision > 0 ? `${base}?revision=${revision}` : base;
  }

  private async fetchBlob(hash: string, kinds: readonly string[], revision?: number): Promise<ArrayBuffer | null> {
    const known = this.kinds.get(hash);
    const order = known ? [known, ...kinds.filter((k) => k !== known)] : kinds;
    const t0 = performance.now();
    for (const kind of order) {
      if (this.disposed) return null;
      try {
        const res = await this.fetchImpl(this.assetUrl(kind, hash, revision), { credentials: "include" });
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        if ((await contentHashOfBytes(new Uint8Array(buf))) !== hash) {
          console.warn("asset hash mismatch", hash);
          continue;
        }
        this.kinds.set(hash, kind);
        this.stats.fetched++;
        this.stats.bytes += buf.byteLength;
        this.stats.ms += performance.now() - t0;
        return buf;
      } catch {
        /* next kind */
      }
    }
    this.stats.failed++;
    return null;
  }

  private once(hash: string, kinds: readonly string[], revision?: number): Promise<ArrayBuffer | null> {
    const key = revision !== undefined ? `${hash}@${revision}` : hash;
    let p = this.inflight.get(key);
    if (!p) {
      // A past version's blob may be gone from the head: ask for that revision first, then the head.
      p = revision !== undefined ? this.fetchBlob(hash, kinds, revision).then((b) => b ?? this.fetchBlob(hash, kinds)) : this.fetchBlob(hash, kinds);
      this.inflight.set(key, p);
      p.then((b) => {
        if (!b) this.inflight.delete(key); // allow a retry later
      });
    }
    return p;
  }

  /** True when every dependency of these entities is local (models registered, collision decoded). */
  ready(entities: Iterable<Entity>): boolean {
    const list = [...entities];
    return modelHashesOf(list).every((h) => this.recipes.model(h) !== undefined) && collisionHashesOf(list).every((h) => this.collision.has(h));
  }

  /**
   * Fetch every missing dependency of these entities. Resolves when done (failures leave
   * placeholders). `revision`: the entities belong to that past revision (visit / compare).
   */
  /** Remember which part-tree GLB draws each prefab recipe's parts (root: recipe + model). */
  link(entities: Iterable<Entity>): void {
    for (const e of entities) {
      const a = e.assets as { model?: string; recipe?: string; instancing?: unknown; prefab?: { params?: { part?: unknown } } };
      if (a.model && a.recipe && !a.instancing && typeof a.prefab?.params?.part !== "string") this.recipes.linkRecipeModel(a.recipe, a.model);
    }
  }

  async preload(entities: Iterable<Entity>, revision?: number): Promise<void> {
    const list = [...entities];
    this.link(list);
    const jobs: Promise<void>[] = [];
    for (const h of modelHashesOf(list)) {
      if (this.recipes.model(h)) continue;
      jobs.push(
        this.once(h, ["model", "other"], revision).then((b) => {
          if (b && !this.disposed) this.recipes.registerModel(h, b);
        }),
      );
    }
    for (const h of collisionHashesOf(list)) {
      if (this.collision.has(h)) continue;
      jobs.push(
        this.once(h, ["other", "snapshot", "model"], revision).then((b) => {
          if (!b || this.disposed) return;
          try {
            this.collision.set(h, decodeCollisionMesh(b));
          } catch (err) {
            console.warn("collision mesh rejected", h, err);
          }
        }),
      );
    }
    await Promise.all(jobs);
  }

  /** A JSON document blob (instance documents of instanced batches); null when it cannot be fetched. */
  async fetchJson(hash: string, revision?: number): Promise<unknown> {
    const b = await this.once(hash, ["snapshot", "other"], revision);
    if (!b || this.disposed) return null;
    try {
      return JSON.parse(new TextDecoder().decode(b)) as unknown;
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.inflight.clear();
    this.collision.clear();
  }
}
