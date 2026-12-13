/**
 * Entity renderer: protocol `Entity` → PlayCanvas node hierarchy. Each entity owns a transform node
 * (parented by `entity.parent`) and a visual child built from the MeshProvider (typed-array parts
 * with material slots, or GLB bytes). Recolouring swaps cached materials, never geometry.
 * Visibility: the `hidden` tag (or opacity 0) hides an entity. Ghost style is used for previews
 * (spec 10.7: 55% opacity, dashed outline drawn by the overlay layer).
 */
import type { Entity, Material } from "@buildparty/protocol";
import { rayAABB } from "@buildparty/simulation";
import { pc, Resources, createMesh, type MaterialSpec } from "./pc";
import type { MeshData, MeshPart, MeshProvider, MeshRequest, ResolvedMesh, Vec3 } from "./sources";
import { type Albedos, mixHex } from "./palette";

export interface EntityPick {
  id: string;
  distance: number;
  point: Vec3;
  normal: Vec3;
}

interface GpuParts {
  parts: { part: MeshPart; mesh: pc.Mesh }[];
  refs: number;
}

interface GlbEntry {
  asset: pc.Asset;
  ready: Promise<pc.Asset>;
  refs: number;
}

interface Rec {
  data: Entity;
  node: pc.Entity;
  visual: pc.Entity | null;
  meshKey: string | null;
  kind: "mesh" | "glb" | null;
  ghost: boolean;
  token: number;
  preview: boolean;
}

const SLOT_FALLBACK: Record<string, (a: Albedos, base: string) => string> = {
  wallColour: (_a, base) => base,
  roofColour: (a) => a.roof,
  trimColour: (a) => a.woodDark,
  doorColour: (a) => a.woodDark,
  windowColour: () => "#FFD27A",
  floorColour: (a) => a.stone,
  accentColour: (_a, base) => mixHex(base, "#FFFFFF", 0.25),
  detailColour: (_a, base) => mixHex(base, "#000000", 0.2),
  foliageColour: (a) => a.leaf,
  trunkColour: (a) => a.wood,
  bodyColour: (_a, base) => base,
  skinColour: () => "#F2C9A0",
  hairColour: (a) => a.woodDark,
  clothColour: (_a, base) => base,
  metalColour: (a) => a.metal,
  glowColour: () => "#FFD27A",
};

export function slotColour(material: Material, slot: string, albedos: Albedos): string {
  if (slot === "baseColour") return material.baseColour;
  const own = (material as unknown as Record<string, string | undefined>)[slot];
  if (own) return own;
  const fb = SLOT_FALLBACK[slot];
  return fb ? fb(albedos, material.baseColour) : material.baseColour;
}

export function meshRequestFor(e: Pick<Entity, "type" | "name" | "assets" | "bounds" | "material" | "tags">): MeshRequest {
  return { entityType: e.type, name: e.name, assets: e.assets, bounds: e.bounds, material: e.material, tags: e.tags };
}

export function isHidden(e: Pick<Entity, "tags" | "material">): boolean {
  return e.tags.includes("hidden") || e.material.opacity <= 0.001;
}

const tmpMat = new pc.Mat4();
const tmpInv = new pc.Mat4();
const tmpV = new pc.Vec3();
const tmpV2 = new pc.Vec3();

export class EntityView {
  readonly root: pc.Entity;
  private readonly recs = new Map<string, Rec>();
  private readonly gpu = new Map<string, GpuParts>();
  private readonly glbs = new Map<string, GlbEntry>();
  private disposed = false;
  private pending = 0;
  /** Fires when an entity's visual is (re)built: used to refresh outlines. */
  onVisual: ((id: string) => void) | null = null;

  constructor(
    private readonly app: pc.AppBase,
    private readonly res: Resources,
    private readonly provider: MeshProvider,
    private readonly albedos: () => Albedos,
  ) {
    this.root = new pc.Entity("entities");
    app.root.addChild(this.root);
  }

  get size(): number {
    return this.recs.size;
  }

  get pendingLoads(): number {
    return this.pending;
  }

  ids(): string[] {
    return [...this.recs.keys()].filter((id) => !this.recs.get(id)?.preview);
  }

  get(id: string): Entity | undefined {
    return this.recs.get(id)?.data;
  }

  node(id: string): pc.Entity | undefined {
    return this.recs.get(id)?.node;
  }

  /** The render entity of an entity (for outlines). */
  visual(id: string): pc.Entity | null {
    return this.recs.get(id)?.visual ?? null;
  }

  all(): Entity[] {
    return [...this.recs.values()].filter((r) => !r.preview).map((r) => r.data);
  }

  setAll(entities: readonly Entity[]): void {
    for (const id of [...this.recs.keys()]) if (!this.recs.get(id)?.preview) this.remove(id);
    for (const e of entities) this.add(e);
  }

  add(e: Entity, preview = false): void {
    if (this.recs.has(e.id)) {
      this.update(e);
      return;
    }
    const node = new pc.Entity(`entity:${e.name}`);
    const rec: Rec = { data: e, node, visual: null, meshKey: null, kind: null, ghost: preview, token: 0, preview };
    this.recs.set(e.id, rec);
    this.applyTransform(rec);
    this.attach(rec);
    // Re-parent children that arrived before this entity.
    for (const other of this.recs.values()) {
      if (other !== rec && other.data.parent === e.id && other.node.parent !== node) {
        other.node.reparent(node);
        this.applyTransform(other);
      }
    }
    node.enabled = !isHidden(e);
    void this.buildVisual(rec);
  }

  update(e: Entity): void {
    const rec = this.recs.get(e.id);
    if (!rec) {
      this.add(e);
      return;
    }
    const prev = rec.data;
    rec.data = e;
    if (prev.parent !== e.parent) this.attach(rec);
    this.applyTransform(rec);
    rec.node.enabled = !isHidden(e);
    const key = this.provider.keyFor(meshRequestFor(e));
    if (key !== rec.meshKey) void this.buildVisual(rec);
    else this.applyMaterials(rec);
  }

  remove(id: string): void {
    const rec = this.recs.get(id);
    if (!rec) return;
    // Children fall back to the root (the source will normally remove or re-parent them too).
    for (const child of this.recs.values()) {
      if (child.data.parent === id) {
        child.node.reparent(this.root);
        this.applyTransform(child);
      }
    }
    this.releaseVisual(rec);
    rec.node.destroy();
    this.recs.delete(id);
  }

  /** Ghost previews (agent proposals before apply). Ids are kept separate from real entities. */
  setPreview(entities: readonly Entity[]): void {
    for (const [id, rec] of [...this.recs]) if (rec.preview) this.remove(id);
    for (const e of entities) this.add({ ...e, id: `preview:${e.id}` as Entity["id"], parent: e.parent ? (`preview:${e.parent}` as Entity["id"]) : null }, true);
  }

  setGhost(id: string, ghost: boolean): void {
    const rec = this.recs.get(id);
    if (!rec || rec.ghost === ghost) return;
    rec.ghost = ghost;
    this.applyMaterials(rec);
  }

  private attach(rec: Rec): void {
    const parent = rec.data.parent ? this.recs.get(rec.data.parent)?.node : undefined;
    const target = parent ?? this.root;
    if (rec.node.parent !== target) {
      if (rec.node.parent) rec.node.reparent(target);
      else target.addChild(rec.node);
    }
  }

  private applyTransform(rec: Rec): void {
    const t = rec.data.transform;
    rec.node.setLocalPosition(t.position[0], t.position[1], t.position[2]);
    rec.node.setLocalRotation(new pc.Quat(t.rotation[0], t.rotation[1], t.rotation[2], t.rotation[3]));
    rec.node.setLocalScale(t.scale[0], t.scale[1], t.scale[2]);
  }

  /** Override a node transform temporarily (gizmo drag) without touching entity data. */
  setTemporaryTransform(id: string, t: Entity["transform"] | null): void {
    const rec = this.recs.get(id);
    if (!rec) return;
    if (!t) {
      this.applyTransform(rec);
      return;
    }
    rec.node.setLocalPosition(t.position[0], t.position[1], t.position[2]);
    rec.node.setLocalRotation(new pc.Quat(t.rotation[0], t.rotation[1], t.rotation[2], t.rotation[3]));
    rec.node.setLocalScale(t.scale[0], t.scale[1], t.scale[2]);
  }

  private async buildVisual(rec: Rec): Promise<void> {
    const token = ++rec.token;
    const req = meshRequestFor(rec.data);
    const key = this.provider.keyFor(req);
    let resolved: ResolvedMesh;
    this.pending++;
    try {
      resolved = await this.provider.resolve(req);
    } catch (err) {
      console.warn("mesh resolve failed", rec.data.name, err);
      return;
    } finally {
      this.pending--;
    }
    if (this.disposed || token !== rec.token || !this.recs.has(rec.data.id)) return;
    if (resolved.kind === "mesh") {
      this.releaseVisual(rec);
      const gpu = this.acquireParts(resolved.cacheKey, resolved.data);
      const visual = new pc.Entity("visual");
      const mis = gpu.parts.map(({ part, mesh }) => new pc.MeshInstance(mesh, this.partMaterial(rec, part)));
      visual.addComponent("render", { meshInstances: mis, castShadows: !rec.preview, receiveShadows: true });
      rec.node.addChild(visual);
      rec.visual = visual;
      rec.meshKey = key;
      rec.kind = "mesh";
      (visual as unknown as { __cacheKey: string }).__cacheKey = resolved.cacheKey;
    } else {
      let entry: GlbEntry;
      try {
        entry = this.acquireGlb(resolved.cacheKey, resolved.bytes);
        await entry.ready;
      } catch (err) {
        console.warn("GLB load failed", rec.data.name, err);
        return;
      }
      if (this.disposed || token !== rec.token || !this.recs.has(rec.data.id)) {
        this.releaseGlb(resolved.cacheKey);
        return;
      }
      this.releaseVisual(rec);
      const container = entry.asset.resource as pc.ContainerResource;
      const visual = container.instantiateRenderEntity({ castShadows: !rec.preview, receiveShadows: true });
      visual.name = "visual";
      this.adoptGlbMaterials(visual, rec);
      if (resolved.fitToBounds) this.fitGlb(visual, rec.data.bounds);
      rec.node.addChild(visual);
      rec.visual = visual;
      rec.meshKey = key;
      rec.kind = "glb";
      (visual as unknown as { __cacheKey: string }).__cacheKey = resolved.cacheKey;
    }
    this.onVisual?.(rec.data.id);
  }

  private adoptGlbMaterials(visual: pc.Entity, rec: Rec): void {
    const renders = visual.findComponents("render") as pc.RenderComponent[];
    for (const r of renders) {
      for (const mi of r.meshInstances) {
        const hasColour = mi.mesh?.vertexBuffer?.format.elements.some((el) => el.name === pc.SEMANTIC_COLOR);
        if (hasColour) mi.material = this.res.material(this.specFor(rec, { colour: "#FFFFFF", vertexColour: true }));
      }
    }
  }

  private fitGlb(visual: pc.Entity, bounds: Entity["bounds"]): void {
    const renders = visual.findComponents("render") as pc.RenderComponent[];
    const box = new pc.BoundingBox();
    let first = true;
    for (const r of renders) {
      for (const mi of r.meshInstances) {
        if (!mi.mesh) continue;
        if (first) box.copy(mi.mesh.aabb);
        else box.add(mi.mesh.aabb);
        first = false;
      }
    }
    if (first) return;
    const size = box.halfExtents;
    const tx = (bounds.max[0] - bounds.min[0]) / 2, ty = (bounds.max[1] - bounds.min[1]) / 2, tz = (bounds.max[2] - bounds.min[2]) / 2;
    const s = Math.min(tx / (size.x || 1), ty / (size.y || 1), tz / (size.z || 1));
    visual.setLocalScale(s, s, s);
    const c = box.center;
    const bc = [(bounds.min[0] + bounds.max[0]) / 2, bounds.min[1], (bounds.min[2] + bounds.max[2]) / 2];
    visual.setLocalPosition((bc[0] as number) - c.x * s, (bc[1] as number) - (c.y - size.y) * s, (bc[2] as number) - c.z * s);
  }

  private specFor(rec: Rec, base: MaterialSpec): MaterialSpec {
    const m = rec.data.material;
    const opacity = rec.ghost ? 0.55 : m.opacity;
    return { ...base, ...(opacity < 1 ? { opacity, depthWrite: false } : {}), ...(rec.ghost ? { variant: "ghost" } : {}) };
  }

  private partMaterial(rec: Rec, part: MeshPart): pc.StandardMaterial {
    const colour = part.vertexColourOnly ? "#FFFFFF" : slotColour(rec.data.material, part.slot, this.albedos());
    const finish = part.finish ?? (rec.data.material.metalness > 0.5 || rec.data.material.roughness < 0.3 ? "shiny" : "matte");
    const glowing = part.finish === "glowing" || (rec.data.material.emissive !== undefined && part.slot === "baseColour");
    return this.res.material(this.specFor(rec, { colour, vertexColour: Boolean(part.colors), finish: glowing ? "glowing" : finish }));
  }

  private applyMaterials(rec: Rec): void {
    if (!rec.visual) return;
    if (rec.kind === "mesh") {
      const key = (rec.visual as unknown as { __cacheKey: string }).__cacheKey;
      const gpu = this.gpu.get(key);
      const mis = rec.visual.render?.meshInstances ?? [];
      gpu?.parts.forEach(({ part }, i) => {
        const mi = mis[i];
        if (mi) mi.material = this.partMaterial(rec, part);
      });
    } else if (rec.kind === "glb") {
      this.adoptGlbMaterials(rec.visual, rec);
    }
  }

  private acquireParts(key: string, data: MeshData): GpuParts {
    let g = this.gpu.get(key);
    if (!g) {
      const device = this.app.graphicsDevice;
      g = {
        refs: 0,
        parts: data.parts.map((part) => ({
          part,
          mesh: this.res.track(createMesh(device, { positions: part.positions, ...(part.normals ? { normals: part.normals } : {}), ...(part.colors ? { colors: part.colors } : {}), ...(part.indices ? { indices: part.indices } : {}) })),
        })),
      };
      this.gpu.set(key, g);
    }
    g.refs++;
    return g;
  }

  private releaseParts(key: string): void {
    const g = this.gpu.get(key);
    if (!g) return;
    g.refs--;
    if (g.refs <= 0) {
      for (const p of g.parts) this.res.release(p.mesh);
      this.gpu.delete(key);
    }
  }

  private acquireGlb(key: string, bytes: ArrayBuffer): GlbEntry {
    let e = this.glbs.get(key);
    if (!e) {
      const asset = new pc.Asset(`glb:${key}`, "container", { url: `glb-${encodeURIComponent(key)}.glb`, filename: "model.glb", contents: bytes } as unknown as { url: string; filename: string });
      const ready = new Promise<pc.Asset>((resolve, reject) => {
        asset.once("load", () => resolve(asset));
        asset.once("error", (err: unknown) => reject(err));
      });
      this.app.assets.add(asset);
      this.app.assets.load(asset);
      e = { asset, ready, refs: 0 };
      this.glbs.set(key, e);
    }
    e.refs++;
    return e;
  }

  private releaseGlb(key: string): void {
    const e = this.glbs.get(key);
    if (!e) return;
    e.refs--;
    if (e.refs <= 0) {
      e.asset.unload();
      this.app.assets.remove(e.asset);
      this.glbs.delete(key);
    }
  }

  private releaseVisual(rec: Rec): void {
    if (!rec.visual) return;
    const key = (rec.visual as unknown as { __cacheKey: string }).__cacheKey;
    rec.visual.destroy();
    if (rec.kind === "mesh") this.releaseParts(key);
    else if (rec.kind === "glb") this.releaseGlb(key);
    rec.visual = null;
    rec.kind = null;
    rec.meshKey = null;
  }

  /** World-space AABB of an entity (from its local bounds and world transform). */
  worldBounds(id: string): { min: Vec3; max: Vec3 } | null {
    const rec = this.recs.get(id);
    if (!rec) return null;
    const m = rec.node.getWorldTransform();
    const b = rec.data.bounds;
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < 8; k++) {
      tmpV.set(k & 1 ? b.max[0] : b.min[0], k & 2 ? b.max[1] : b.min[1], k & 4 ? b.max[2] : b.min[2]);
      m.transformPoint(tmpV, tmpV2);
      const p = [tmpV2.x, tmpV2.y, tmpV2.z];
      for (let d = 0; d < 3; d++) {
        min[d] = Math.min(min[d] as number, p[d] as number);
        max[d] = Math.max(max[d] as number, p[d] as number);
      }
    }
    return { min, max };
  }

  worldPosition(id: string): Vec3 | null {
    const rec = this.recs.get(id);
    if (!rec) return null;
    const p = rec.node.getPosition();
    return [p.x, p.y, p.z];
  }

  /** Closest entity hit by a world ray (oriented bounds test). Skips previews, hidden and `noPick`. */
  pick(origin: Vec3, dir: Vec3, maxDist = 600, filter?: (e: Entity) => boolean): EntityPick | null {
    let best: EntityPick | null = null;
    for (const rec of this.recs.values()) {
      if (rec.preview || !rec.node.enabled || rec.data.tags.includes("noPick")) continue;
      if (filter && !filter(rec.data)) continue;
      const hit = this.rayEntity(rec, origin, dir, best ? best.distance : maxDist);
      if (hit && (!best || hit.distance < best.distance)) best = hit;
    }
    return best;
  }

  private rayEntity(rec: Rec, origin: Vec3, dir: Vec3, maxDist: number): EntityPick | null {
    tmpMat.copy(rec.node.getWorldTransform());
    tmpInv.copy(tmpMat).invert();
    tmpV.set(origin[0], origin[1], origin[2]);
    const lo = tmpInv.transformPoint(tmpV, new pc.Vec3());
    tmpV.set(dir[0], dir[1], dir[2]);
    const ld = tmpInv.transformVector(tmpV, new pc.Vec3());
    const hit = rayAABB([lo.x, lo.y, lo.z], [ld.x, ld.y, ld.z], rec.data.bounds);
    if (!hit) return null;
    tmpV.set(hit.point[0], hit.point[1], hit.point[2]);
    const wp = tmpMat.transformPoint(tmpV, new pc.Vec3());
    const distance = Math.hypot(wp.x - origin[0], wp.y - origin[1], wp.z - origin[2]);
    if (distance > maxDist) return null;
    tmpV.set(hit.normal[0], hit.normal[1], hit.normal[2]);
    const wn = rec.node.getRotation().transformVector(tmpV, new pc.Vec3()).normalize();
    return { id: rec.data.id, distance, point: [wp.x, wp.y, wp.z], normal: [wn.x, wn.y, wn.z] };
  }

  dispose(): void {
    this.disposed = true;
    for (const id of [...this.recs.keys()]) this.remove(id);
    for (const key of [...this.glbs.keys()]) {
      const e = this.glbs.get(key);
      if (e) {
        e.asset.unload();
        this.app.assets.remove(e.asset);
      }
    }
    this.glbs.clear();
    this.gpu.clear();
    this.root.destroy();
  }
}
