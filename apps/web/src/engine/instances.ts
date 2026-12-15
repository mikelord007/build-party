/**
 * Hardware-instanced batches (forests, rock fields): one mesh per part, one per-instance matrix
 * vertex buffer per spatial tile so the camera frustum culls whole tiles. Picking is a CPU
 * per-instance oriented-bounds test against the clean matrices.
 *
 * Per-instance tint: the RGB multiplier rides in the otherwise constant w components of the first
 * three matrix columns (m[3], m[7], m[11]). A custom `transformInstancingVS` chunk reads it, zeroes
 * those components before building the model matrix, and `litUserMainEndVS` multiplies it into the
 * vertex colour. LOD: each tile keeps one render entity per level and enables one by distance.
 */
import { rayAABB } from "@buildparty/simulation";
import { pc, Resources, createMesh } from "./pc";
import type { InstanceBatch, MeshProvider, MeshPart, Vec3 } from "./sources";
import { slotColour } from "./entities";
import type { Albedos } from "./palette";

const TILE = 96;
/** Tile-centre distances at which instanced tiles drop to LOD1 / LOD2. */
const INSTANCE_LOD_DISTANCES = [70, 150];

const TINT_INSTANCING_VS = /* glsl */ `
attribute vec4 instance_line1;
attribute vec4 instance_line2;
attribute vec4 instance_line3;
attribute vec4 instance_line4;
vec3 bpInstanceTint = vec3(1.0);
mat4 getModelMatrix() {
	bpInstanceTint = vec3(instance_line1.w, instance_line2.w, instance_line3.w);
	return matrix_model * mat4(vec4(instance_line1.xyz, 0.0), vec4(instance_line2.xyz, 0.0), vec4(instance_line3.xyz, 0.0), instance_line4);
}
`;
const TINT_MAIN_END_VS = /* glsl */ `
	#if defined(INSTANCING) && defined(VERTEX_COLOR)
		vVertexColor.rgb *= bpInstanceTint;
	#endif
`;

/** Make a material read the per-instance tint (see file header). Idempotent. */
export function enableInstanceTint(m: pc.StandardMaterial): void {
  const chunks = m.getShaderChunks(pc.SHADERLANGUAGE_GLSL);
  chunks.set("transformInstancingVS", TINT_INSTANCING_VS);
  chunks.set("litUserMainEndVS", TINT_MAIN_END_VS);
  m.shaderChunksVersion = "2.24";
  m.setAttribute("instance_line1", pc.SEMANTIC_ATTR11);
  m.setAttribute("instance_line2", pc.SEMANTIC_ATTR12);
  m.setAttribute("instance_line3", pc.SEMANTIC_ATTR14);
  m.setAttribute("instance_line4", pc.SEMANTIC_ATTR15);
  m.update();
}

interface Tile {
  /** One render entity per LOD level. */
  levels: pc.Entity[];
  lod: number;
  /** Beyond the batch's cull distance: every level disabled. */
  culled: boolean;
  /** Horizontal half-diagonal of the tile's instances (m), for distance culling. */
  reach: number;
  centre: Vec3;
  vbs: pc.VertexBuffer[];
  /** Instance indices in this tile. */
  idx: number[];
}

interface BatchRec {
  batch: InstanceBatch;
  /** Meshes per LOD level. */
  meshes: { part: MeshPart; mesh: pc.Mesh }[][];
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

  /** Tiles currently drawn at each LOD level. */
  lodHistogram(): number[] {
    const h = [0, 0, 0];
    for (const b of this.batches.values()) for (const t of b.tiles) h[t.lod] = (h[t.lod] ?? 0) + 1;
    return h;
  }

  /**
   * Debug: instances whose position lies in the camera frustum (`inView`) versus instances in tiles
   * the renderer will draw (enabled, and the mesh instance's bounds pass the same frustum test the
   * renderer's culling uses). `drawn` far below `inView` means tiles are culled wrongly.
   */
  visibility(camera: pc.CameraComponent): { inView: number; inViewDrawn: number; tilesDrawn: number; tiles: number } {
    const f = camera.frustum;
    const p = new pc.Vec3();
    let inView = 0, inViewDrawn = 0, tilesDrawn = 0, tiles = 0;
    for (const b of this.batches.values()) {
      const m = b.batch.matrices;
      for (const t of b.tiles) {
        tiles++;
        const e = t.culled ? null : t.levels[t.lod];
        const mi = e?.enabled ? e.render?.meshInstances[0] : undefined;
        const tileDrawn = !!mi && f.containsAabb(mi.aabb);
        if (tileDrawn) tilesDrawn++;
        // Distance-culled tiles are out of range on purpose: only judge tiles within draw range.
        if (t.culled) continue;
        for (const i of t.idx) {
          p.set(m[i * 16 + 12] as number, (m[i * 16 + 13] as number) + 0.3, m[i * 16 + 14] as number);
          if (!f.containsPoint(p)) continue;
          inView++;
          if (tileDrawn) inViewDrawn++;
        }
      }
    }
    return { inView, inViewDrawn, tilesDrawn, tiles };
  }

  /** Per frame: pick each tile's LOD by distance from the camera (10% hysteresis); cull far small things. */
  update(camPos: Vec3): void {
    for (const b of this.batches.values()) {
      const cull = b.batch.cullDistance ?? null;
      for (const t of b.tiles) {
        const d = Math.hypot(t.centre[0] - camPos[0], t.centre[2] - camPos[2]);
        if (cull !== null) {
          const far = d - t.reach > cull * (t.culled ? 0.95 : 1.05);
          if (far !== t.culled) {
            t.culled = far;
            for (let i = 0; i < t.levels.length; i++) (t.levels[i] as pc.Entity).enabled = !far && i === t.lod;
          }
          if (far) continue;
        }
        if (t.levels.length < 2) continue;
        let want = 0;
        for (let i = 0; i < t.levels.length - 1; i++) {
          const base = INSTANCE_LOD_DISTANCES[i] ?? 300;
          if (d > base * (t.lod > i ? 0.9 : 1.1)) want = i + 1;
        }
        if (want !== t.lod) {
          (t.levels[t.lod] as pc.Entity).enabled = false;
          (t.levels[want] as pc.Entity).enabled = true;
          t.lod = want;
        }
      }
    }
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
    const resolved = await this.provider.resolve({
      ...(batch.entityId ? { entityId: batch.entityId } : {}),
      entityType: batch.entityType,
      name: batch.name ?? batch.entityType,
      assets: batch.assets,
      bounds: batch.bounds,
      material: batch.material,
      tags: [],
      instancePrototype: true,
    });
    if (this.disposed || this.batches.get(batch.batchId) !== rec || rec.token !== token) return;
    if (resolved.kind !== "mesh") {
      if (resolved.kind === "glb") console.warn("instanced batches need typed-array meshes; GLB batches are not drawn", batch.batchId);
      return;
    }
    const device = this.app.graphicsDevice;
    const levelData = [resolved.data, ...(resolved.lods ?? []).map((l) => l.data)];
    rec.meshes = levelData.map((data) =>
      data.parts.map((part) => ({
        part,
        mesh: this.res.track(createMesh(device, { positions: part.positions, ...(part.normals ? { normals: part.normals } : {}), ...(part.colors ? { colors: part.colors } : {}), ...(part.indices ? { indices: part.indices } : {}) })),
      })),
    );
    // Bucket instances into tiles.
    const buckets = new Map<string, number[]>();
    const count = batch.matrices.length / 16;
    const tile = batch.tileSize ?? TILE;
    for (let i = 0; i < count; i++) {
      const x = batch.matrices[i * 16 + 12] as number, z = batch.matrices[i * 16 + 14] as number;
      const k = `${Math.floor(x / tile)},${Math.floor(z / tile)}`;
      let arr = buckets.get(k);
      if (!arr) buckets.set(k, (arr = []));
      arr.push(i);
    }
    const format = pc.VertexFormat.getDefaultInstancingFormat(device);
    const b = batch.bounds;
    // Radius of the prototype's bounds about its pivot (bounds need not be centred on it).
    const r = Math.hypot(Math.max(Math.abs(b.min[0]), Math.abs(b.max[0])), Math.max(Math.abs(b.min[1]), Math.abs(b.max[1])), Math.max(Math.abs(b.min[2]), Math.abs(b.max[2])));
    const tints = batch.tints;
    const tintsF = batch.tintsF;
    for (const idx of buckets.values()) {
      const data = new Float32Array(idx.length * 16);
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      idx.forEach((i, k) => {
        data.set(batch.matrices.subarray(i * 16, i * 16 + 16), k * 16);
        // Tint (linearised: it multiplies the decoded vertex colour) in the w slots.
        for (let c = 0; c < 3; c++) {
          const v = tintsF ? (tintsF[i * 3 + c] as number) : tints ? (tints[i * 3 + c] as number) / 255 : 1;
          data[k * 16 + c * 4 + 3] = Math.pow(v, 2.2);
        }
        const sx = Math.hypot(batch.matrices[i * 16] as number, batch.matrices[i * 16 + 1] as number, batch.matrices[i * 16 + 2] as number);
        const sy = Math.hypot(batch.matrices[i * 16 + 4] as number, batch.matrices[i * 16 + 5] as number, batch.matrices[i * 16 + 6] as number);
        const sz = Math.hypot(batch.matrices[i * 16 + 8] as number, batch.matrices[i * 16 + 9] as number, batch.matrices[i * 16 + 10] as number);
        const s = Math.max(sx, sy, sz) * r + 0.05;
        for (let d = 0; d < 3; d++) {
          const c = batch.matrices[i * 16 + 12 + d] as number;
          lo[d] = Math.min(lo[d] as number, c - s);
          hi[d] = Math.max(hi[d] as number, c + s);
        }
      });
      const aabb = new pc.BoundingBox();
      aabb.setMinMax(new pc.Vec3(lo[0], lo[1], lo[2]), new pc.Vec3(hi[0], hi[1], hi[2]));
      const vbs: pc.VertexBuffer[] = [];
      const levels = rec.meshes.map((meshes, li) => {
        const mis = meshes.map(({ part, mesh }) => {
          const vb = this.res.track(new pc.VertexBuffer(device, format, idx.length, { data }));
          vbs.push(vb);
          const mi = new pc.MeshInstance(mesh, this.material(batch, part));
          mi.setInstancing(vb, true);
          return mi;
        });
        const entity = new pc.Entity(`instances:${batch.batchId}:lod${li}`);
        entity.addComponent("render", { meshInstances: mis, castShadows: (batch.castShadows ?? true) && li < 2, receiveShadows: true });
        // The tile's world-space bounds (the entity sits at the origin, so local = world). This must
        // go through the render component AFTER it takes the mesh instances: its meshInstances setter
        // calls setCustomAabb(component.customAabb), and that null reset the bounds to the single
        // source mesh at the world origin, so frustum culling dropped every tile as soon as the
        // origin left the view (scenery vanishing when the camera turned), and shadow fitting used
        // the same wrong bounds.
        entity.render!.customAabb = aabb;
        entity.enabled = li === 0;
        this.root.addChild(entity);
        return entity;
      });
      const centre: Vec3 = [((lo[0] as number) + (hi[0] as number)) / 2, ((lo[1] as number) + (hi[1] as number)) / 2, ((lo[2] as number) + (hi[2] as number)) / 2];
      const reach = Math.hypot((hi[0] as number) - (lo[0] as number), (hi[2] as number) - (lo[2] as number)) / 2;
      rec.tiles.push({ levels, lod: 0, culled: false, reach, centre, vbs, idx });
    }
  }

  private material(batch: InstanceBatch, part: MeshPart): pc.StandardMaterial {
    const colour = part.vertexColourOnly ? "#FFFFFF" : slotColour(batch.material, part.slot, this.albedos(), part.defaultColour);
    const m = this.res.material({ colour, vertexColour: Boolean(part.colors), finish: part.finish === "glowing" ? "glowing" : part.finish ?? "matte", variant: "instanced-tint" });
    if (!(m as unknown as { __bpTint?: boolean }).__bpTint) {
      enableInstanceTint(m);
      (m as unknown as { __bpTint?: boolean }).__bpTint = true;
    }
    return m;
  }

  remove(batchId: string): void {
    const rec = this.batches.get(batchId);
    if (!rec) return;
    this.destroyRec(rec);
    this.batches.delete(batchId);
  }

  private destroyRec(rec: BatchRec): void {
    for (const t of rec.tiles) {
      for (const e of t.levels) e.destroy();
      for (const vb of t.vbs) this.res.release(vb);
    }
    rec.tiles = [];
    for (const level of rec.meshes) for (const m of level) this.res.release(m.mesh);
    rec.meshes = [];
  }

  pick(origin: Vec3, dir: Vec3, maxDist: number): InstancePick | null {
    let best: InstancePick | null = null;
    const o = new pc.Vec3(), d = new pc.Vec3(), lo = new pc.Vec3(), ld = new pc.Vec3();
    const inv = new pc.Mat4(), fwd = new pc.Mat4();
    for (const rec of this.batches.values()) {
      if (rec.batch.pickable === false) continue;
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
