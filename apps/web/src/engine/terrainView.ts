/**
 * Terrain renderer: one render entity per spatial chunk (PlayCanvas frustum-culls each by its AABB).
 * Edits rebuild only the chunks touching the dirty rectangles; settled snow cross-fades vertex
 * colours without touching geometry.
 */
import type { Heightfield } from "@buildparty/simulation";
import { pc, Resources, createMesh } from "./pc";
import { type ChunkGeometry, CHUNK_CELLS, blendSnow, buildTerrainChunk, chunkCount, chunksForDirtyRects, type TerrainColourContext } from "./terrainMesh";
import type { DirtyRect } from "./sources";

interface Chunk {
  geo: ChunkGeometry;
  mesh: pc.Mesh;
  entity: pc.Entity;
  blended: Uint8Array;
}

export class TerrainView {
  readonly root: pc.Entity;
  private readonly chunks = new Map<string, Chunk>();
  private readonly material: pc.StandardMaterial;
  private snow = 0;
  private hf: Heightfield | null = null;
  private ctx: TerrainColourContext | null = null;

  constructor(
    private readonly app: pc.AppBase,
    private readonly res: Resources,
  ) {
    this.root = new pc.Entity("terrain");
    app.root.addChild(this.root);
    this.material = res.material({ vertexColour: true, flat: false, variant: "terrain" });
  }

  get heightfield(): Heightfield | null {
    return this.hf;
  }

  get chunkTotal(): number {
    return this.chunks.size;
  }

  /** Build every chunk; yields between rows so loading progress is honest and the page stays responsive. */
  async build(hf: Heightfield, ctx: TerrainColourContext, onProgress?: (fraction: number) => void, isCancelled?: () => boolean): Promise<void> {
    this.clear();
    this.hf = hf;
    this.ctx = ctx;
    const n = chunkCount(hf);
    for (let cj = 0; cj < n; cj++) {
      for (let ci = 0; ci < n; ci++) this.buildChunk(ci, cj);
      onProgress?.((cj + 1) / n);
      await new Promise<void>((r) => setTimeout(r, 0));
      if (isCancelled?.()) return;
    }
  }

  /** Rebuild after an edit. `dirty` null = everything. Returns the number of chunks rebuilt. */
  rebuild(hf: Heightfield, dirty: readonly DirtyRect[] | null, ctx?: TerrainColourContext): number {
    this.hf = hf;
    if (ctx) this.ctx = ctx;
    const n = chunkCount(hf);
    const list: [number, number][] = dirty === null ? Array.from({ length: n * n }, (_, k) => [k % n, Math.floor(k / n)] as [number, number]) : chunksForDirtyRects(hf, dirty);
    for (const [ci, cj] of list) this.buildChunk(ci, cj);
    return list.length;
  }

  private buildChunk(ci: number, cj: number): void {
    if (!this.hf || !this.ctx) return;
    const key = `${ci},${cj}`;
    const old = this.chunks.get(key);
    if (old) this.destroyChunk(old);
    const geo = buildTerrainChunk(this.hf, ci, cj, this.ctx);
    const blended = new Uint8Array(geo.colors.length);
    blendSnow(geo.colors, geo.snowColors, this.snow, blended);
    const mesh = this.res.track(createMesh(this.app.graphicsDevice, { positions: geo.positions, normals: geo.normals, colors: blended }));
    const entity = new pc.Entity(`terrain-${key}`);
    entity.addComponent("render", { meshInstances: [new pc.MeshInstance(mesh, this.material)], castShadows: true, receiveShadows: true });
    entity.tags.add("terrain");
    this.root.addChild(entity);
    this.chunks.set(key, { geo, mesh, entity, blended });
  }

  private destroyChunk(c: Chunk): void {
    c.entity.destroy();
    this.res.release(c.mesh);
  }

  /** 0 = bare ground, 1 = fully settled snow. */
  setSnow(t: number): void {
    const v = Math.max(0, Math.min(1, t));
    if (Math.abs(v - this.snow) < 0.004) return;
    this.snow = v;
    for (const c of this.chunks.values()) {
      blendSnow(c.geo.colors, c.geo.snowColors, v, c.blended);
      c.mesh.setColors32(c.blended);
      c.mesh.update(pc.PRIMITIVE_TRIANGLES, false);
    }
  }

  get snowAmount(): number {
    return this.snow;
  }

  /** Count of chunk entities currently inside the camera frustum (debug). */
  visibleChunks(camera: pc.CameraComponent): number {
    let count = 0;
    const frustum = camera.frustum;
    const sphere = new pc.BoundingSphere();
    for (const c of this.chunks.values()) {
      const mi = c.entity.render?.meshInstances[0];
      if (!mi) continue;
      const aabb = mi.aabb;
      sphere.center.copy(aabb.center);
      sphere.radius = aabb.halfExtents.length();
      if (frustum.containsSphere(sphere) !== 0) count++;
    }
    return count;
  }

  clear(): void {
    for (const c of this.chunks.values()) this.destroyChunk(c);
    this.chunks.clear();
  }

  static readonly CHUNK_CELLS = CHUNK_CELLS;
}
