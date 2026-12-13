/**
 * Hardware-instanced batches (forests, rock fields): one mesh per part, one per-instance matrix
 * vertex buffer per spatial tile so the camera frustum culls whole tiles. Picking is a CPU
 * per-instance oriented-bounds test.
 */
import { rayAABB } from "@buildparty/simulation";
import { pc, Resources, createMesh } from "./pc";
import type { InstanceBatch, MeshProvider, MeshPart, Vec3 } from "./sources";
import { slotColour } from "./entities";
import type { Albedos } from "./palette";

const TILE = 96;

interface Tile {
  entity: pc.Entity;
  vbs: pc.VertexBuffer[];
}

interface BatchRec {
  batch: InstanceBatch;
  meshes: { part: MeshPart; mesh: pc.Mesh }[];
  tiles: Tile[];
  inverses: Float32Array;
  token: number;
}

export interface InstancePick {
  batchId: string;
  index: number;
  name: string;
  distance: number;
  point: Vec3;
  normal: Vec3;
}

export class InstanceView {
  readonly root: pc.Entity;
  private readonly batches = new Map<string, BatchRec>();
  private disposed = false;

  constructor(
    private readonly app: pc.AppBase,
    private readonly res: Resources,
    private readonly provider: MeshProvider,
    private readonly albedos: () => Albedos,
  ) {
    this.root = new pc.Entity("instances");
    app.root.addChild(this.root);
  }

  get count(): number {
    let n = 0;
    for (const b of this.batches.values()) n += b.batch.matrices.length / 16;
    return n;
  }

  get drawTiles(): number {
    let n = 0;
    for (const b of this.batches.values()) n += b.tiles.length;
    return n;
  }

  batch(id: string): InstanceBatch | undefined {
    return this.batches.get(id)?.batch;
  }

  setAll(batches: readonly InstanceBatch[]): void {
    for (const id of [...this.batches.keys()]) this.remove(id);
    for (const b of batches) void this.set(b);
  }

  async set(batch: InstanceBatch): Promise<void> {
    const prev = this.batches.get(batch.batchId);
    const token = (prev?.token ?? 0) + 1;
    if (prev) this.destroyRec(prev);
    const inverses = new Float32Array(batch.matrices.length);
    const m = new pc.Mat4();
    for (let i = 0; i < batch.matrices.length / 16; i++) {
      m.set(Array.from(batch.matrices.subarray(i * 16, i * 16 + 16)));
      m.invert();
      inverses.set(m.data, i * 16);
    }
    const rec: BatchRec = { batch, meshes: [], tiles: [], inverses, token };
    this.batches.set(batch.batchId, rec);
    const resolved = await this.provider.resolve({ entityType: batch.entityType, name: batch.name ?? batch.entityType, assets: batch.assets, bounds: batch.bounds, material: batch.material, tags: [] });
    if (this.disposed || this.batches.get(batch.batchId) !== rec || rec.token !== token) return;
    if (resolved.kind !== "mesh") {
      console.warn("instanced batches need typed-array meshes; GLB batches are not drawn", batch.batchId);
      return;
    }
    const device = this.app.graphicsDevice;
    rec.meshes = resolved.data.parts.map((part) => ({
      part,
      mesh: this.res.track(createMesh(device, { positions: part.positions, ...(part.normals ? { normals: part.normals } : {}), ...(part.colors ? { colors: part.colors } : {}), ...(part.indices ? { indices: part.indices } : {}) })),
    }));
    // Bucket instances into tiles.
    const buckets = new Map<string, number[]>();
    const count = batch.matrices.length / 16;
    for (let i = 0; i < count; i++) {
      const x = batch.matrices[i * 16 + 12] as number, z = batch.matrices[i * 16 + 14] as number;
      const k = `${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;
      let arr = buckets.get(k);
      if (!arr) buckets.set(k, (arr = []));
      arr.push(i);
    }
    const format = pc.VertexFormat.getDefaultInstancingFormat(device);
    const b = batch.bounds;
    const r = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
    for (const idx of buckets.values()) {
      const data = new Float32Array(idx.length * 16);
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      idx.forEach((i, k) => {
        data.set(batch.matrices.subarray(i * 16, i * 16 + 16), k * 16);
        const sx = Math.hypot(batch.matrices[i * 16] as number, batch.matrices[i * 16 + 1] as number, batch.matrices[i * 16 + 2] as number);
        const sy = Math.hypot(batch.matrices[i * 16 + 4] as number, batch.matrices[i * 16 + 5] as number, batch.matrices[i * 16 + 6] as number);
        const s = Math.max(sx, sy, 1) * r;
        for (let d = 0; d < 3; d++) {
          const c = batch.matrices[i * 16 + 12 + d] as number;
          lo[d] = Math.min(lo[d] as number, c - s);
          hi[d] = Math.max(hi[d] as number, c + s);
        }
      });
      const aabb = new pc.BoundingBox();
      aabb.setMinMax(new pc.Vec3(lo[0], lo[1], lo[2]), new pc.Vec3(hi[0], hi[1], hi[2]));
      const vbs: pc.VertexBuffer[] = [];
      const mis = rec.meshes.map(({ part, mesh }) => {
        const vb = this.res.track(new pc.VertexBuffer(device, format, idx.length, { data }));
        vbs.push(vb);
        const colour = part.vertexColourOnly ? "#FFFFFF" : slotColour(batch.material, part.slot, this.albedos());
        const mi = new pc.MeshInstance(mesh, this.res.material({ colour, vertexColour: Boolean(part.colors), finish: part.finish ?? "matte", variant: "instanced" }));
        mi.setInstancing(vb, true);
        mi.setCustomAabb(aabb);
        return mi;
      });
      const entity = new pc.Entity(`instances:${batch.batchId}`);
      entity.addComponent("render", { meshInstances: mis, castShadows: batch.castShadows ?? true, receiveShadows: true });
      this.root.addChild(entity);
      rec.tiles.push({ entity, vbs });
    }
  }

  remove(batchId: string): void {
    const rec = this.batches.get(batchId);
    if (!rec) return;
    this.destroyRec(rec);
    this.batches.delete(batchId);
  }

  private destroyRec(rec: BatchRec): void {
    for (const t of rec.tiles) {
      t.entity.destroy();
      for (const vb of t.vbs) this.res.release(vb);
    }
    rec.tiles = [];
    for (const m of rec.meshes) this.res.release(m.mesh);
    rec.meshes = [];
  }

  pick(origin: Vec3, dir: Vec3, maxDist: number): InstancePick | null {
    let best: InstancePick | null = null;
    const o = new pc.Vec3(), d = new pc.Vec3(), lo = new pc.Vec3(), ld = new pc.Vec3();
    const inv = new pc.Mat4(), fwd = new pc.Mat4();
    for (const rec of this.batches.values()) {
      const n = rec.batch.matrices.length / 16;
      for (let i = 0; i < n; i++) {
        const tx = rec.batch.matrices[i * 16 + 12] as number, tz = rec.batch.matrices[i * 16 + 14] as number;
        // Quick reject: distance from ray to instance centre in XZ.
        const px = tx - origin[0], pz = tz - origin[2];
        const along = px * dir[0] + pz * dir[2];
        if (along < -10 || along > maxDist + 10) continue;
        const lat = Math.abs(px * dir[2] - pz * dir[0]) / (Math.hypot(dir[0], dir[2]) || 1);
        if (lat > 12) continue;
        inv.set(Array.from(rec.inverses.subarray(i * 16, i * 16 + 16)));
        o.set(origin[0], origin[1], origin[2]);
        d.set(dir[0], dir[1], dir[2]);
        inv.transformPoint(o, lo);
        inv.transformVector(d, ld);
        const hit = rayAABB([lo.x, lo.y, lo.z], [ld.x, ld.y, ld.z], rec.batch.bounds);
        if (!hit) continue;
        fwd.set(Array.from(rec.batch.matrices.subarray(i * 16, i * 16 + 16)));
        const wp = fwd.transformPoint(new pc.Vec3(hit.point[0], hit.point[1], hit.point[2]), new pc.Vec3());
        const dist = Math.hypot(wp.x - origin[0], wp.y - origin[1], wp.z - origin[2]);
        if (dist > maxDist || (best && dist >= best.distance)) continue;
        const wn = fwd.transformVector(new pc.Vec3(hit.normal[0], hit.normal[1], hit.normal[2]), new pc.Vec3()).normalize();
        best = { batchId: rec.batch.batchId, index: i, name: rec.batch.name ?? rec.batch.entityType, distance: dist, point: [wp.x, wp.y, wp.z], normal: [wn.x, wn.y, wn.z] };
      }
    }
    return best;
  }

  /** World position of one instance. */
  instancePosition(batchId: string, index: number): Vec3 | null {
    const rec = this.batches.get(batchId);
    if (!rec || index * 16 >= rec.batch.matrices.length) return null;
    const m = rec.batch.matrices;
    return [m[index * 16 + 12] as number, m[index * 16 + 13] as number, m[index * 16 + 14] as number];
  }

  dispose(): void {
    this.disposed = true;
    for (const id of [...this.batches.keys()]) this.remove(id);
    this.root.destroy();
  }
}
