/**
 * Entity renderer: protocol `Entity` → PlayCanvas node hierarchy. Each entity owns a transform node
 * (parented by `entity.parent`) and a visual child built from the MeshProvider (typed-array parts
 * with material slots, or GLB bytes). Recolouring swaps cached materials, never geometry.
 * Visibility: the `hidden` tag (or opacity 0) hides an entity. Ghost style is used for previews
 * (spec 10.7: 55% opacity, dashed outline drawn by the overlay layer).
 */
import { enableFlow, flowKindOf } from "./flow";
import { type Entity, type Material, isPendingEntity } from "@buildparty/protocol";
import { rayAABB } from "@buildparty/simulation";
import { pc, Resources, createMesh, type MaterialSpec } from "./pc";
import type { AnimationSet, EntityRuntimeState, MeshData, MeshPart, MeshProvider, MeshRequest, ResolvedMesh, Vec3 } from "./sources";
import { type Albedos, mixHex, rgbToHex } from "./palette";
import { animatedParts, evaluateClip } from "./animation";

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

interface Level {
  key: string;
  visual: pc.Entity;
}

interface AnimState {
  set: AnimationSet;
  parts: Set<string>;
  clip: string | null;
  t: number;
  /** Parts posed by the last evaluated clip (reset to rest when the clip stops). */
  posed: Set<string>;
}

interface Rec {
  data: Entity;
  node: pc.Entity;
  /** The visible LOD's render entity. */
  visual: pc.Entity | null;
  /** LOD0..n render entities (mesh kind); one entry for GLB. */
  levels: Level[];
  lod: number;
  meshKey: string | null;
  kind: "mesh" | "glb" | "none" | null;
  ghost: boolean;
  token: number;
  preview: boolean;
  /** Staged for an off-screen picture (`stage`): under the disabled stage root, full material, never picked. */
  staged: boolean;
  glbLinear: boolean;
  anim: AnimState | null;
  /** A runtime transform (mount, kinematic drawbridge) currently overrides the document. */
  runtimeOverride: boolean;
  /** Root of a procgen part-tree GLB: its named node entities (part key -> node). */
  treeNodes?: Map<string, pc.Entity>;
  /** The tree's parts exist as entities of their own (they draw their nodes; the root keeps only its own mesh). Sticky. */
  treeExpanded?: boolean;
  /** This entity draws one node of an ancestor's part-tree GLB (the part key). */
  partNode?: string;
}

/** Part key of a procgen part entity (`assets.prefab.params.part`), if any. */
export function partKeyOf(assets: Entity["assets"]): string | null {
  const p = (assets as { prefab?: { params?: { part?: unknown } } }).prefab?.params?.part;
  return typeof p === "string" && p ? p : null;
}

/** LOD switch distances as multiples of the entity radius (with floors), and hysteresis. */
const LOD_FACTORS = [6, 14];
const LOD_FLOORS = [45, 110];
const LOD_HYSTERESIS = 0.1;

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

export function slotColour(material: Material, slot: string, albedos: Albedos, defaultColour?: string): string {
  if (slot === "baseColour") return material.baseColour;
  const own = (material as unknown as Record<string, string | undefined>)[slot];
  if (own) return own;
  if (defaultColour) return defaultColour;
  const fb = SLOT_FALLBACK[slot];
  return fb ? fb(albedos, material.baseColour) : material.baseColour;
}

/**
 * Detach one named node of an instantiated GLB as a stand-alone visual: its own render only (child
 * nodes are dropped), local transform reset. Null when the node is missing or draws nothing.
 */
function extractNode(visual: pc.Entity, name: string): pc.Entity | null {
  const n = visual.findByName(name) as pc.Entity | null;
  if (!n || n === visual || !n.render || !n.render.meshInstances.length) return null;
  for (const c of [...n.children]) c.destroy();
  n.parent?.removeChild(n);
  n.setLocalPosition(0, 0, 0);
  n.setLocalRotation(0, 0, 0, 1);
  n.setLocalScale(1, 1, 1);
  return n;
}

export function meshRequestFor(e: Pick<Entity, "id" | "type" | "name" | "assets" | "bounds" | "material" | "tags">): MeshRequest {
  return { entityId: e.id.replace(/^(preview|stage):/, ""), entityType: e.type, name: e.name, assets: e.assets, bounds: e.bounds, material: e.material, tags: e.tags };
}

/** Ghost previews and volumes that are not solid things (trigger zones) never darken the world. */
function castsShadow(rec: { preview: boolean; staged: boolean; data: Pick<Entity, "type"> }): boolean {
  return (!rec.preview || rec.staged) && rec.data.type !== "trigger";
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
  /** Parent of staged entities (`stage`); disabled except while a picture is rendered. */
  readonly stageRoot: pc.Entity;
  private readonly recs = new Map<string, Rec>();
  private readonly gpu = new Map<string, GpuParts>();
  private readonly glbs = new Map<string, GlbEntry>();
  private disposed = false;
  private pending = 0;
  private readonly animated = new Set<Rec>();
  private readonly lodded = new Set<Rec>();
  private readonly overridden = new Set<Rec>();
  /** Entities hidden by runtime state (round-scoped, per viewer). */
  private readonly runtimeHidden = new Set<Rec>();
  /** LOD switches since creation (diagnostics). */
  lodSwitches = 0;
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
    this.stageRoot = new pc.Entity("entities-staged");
    this.stageRoot.enabled = false;
    app.root.addChild(this.stageRoot);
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

  add(e: Entity, preview = false, staged = false): void {
    if (this.recs.has(e.id)) {
      this.update(e);
      return;
    }
    const node = new pc.Entity(`entity:${e.name}`);
    const rec: Rec = { data: e, node, visual: null, levels: [], lod: 0, meshKey: null, kind: null, ghost: preview && !staged, token: 0, preview: preview || staged, staged, glbLinear: false, anim: null, runtimeOverride: false };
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
    // A part of a procgen tree arrived: its tree root stops drawing the parts itself.
    if (partKeyOf(e.assets)) {
      const root = this.treeRootOf(rec);
      if (root && !root.treeExpanded) {
        root.treeExpanded = true;
        this.applyTree(root);
      }
    }
    void this.buildVisual(rec);
  }

  /** The nearest ancestor drawing a part-tree GLB, if any. */
  private treeRootOf(rec: Rec): Rec | null {
    let id = rec.data.parent;
    for (let i = 0; id && i < 64; i++) {
      const r = this.recs.get(id);
      if (!r) return null;
      if (r.treeNodes) return r;
      id = r.data.parent;
    }
    return null;
  }

  /** Expanded tree: the root draws only its own node; every part node is drawn by its entity. */
  private applyTree(root: Rec): void {
    if (!root.treeNodes) return;
    for (const [name, n] of root.treeNodes) {
      if (n.render) n.render.enabled = !root.treeExpanded || name === "root";
    }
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
    rec.node.enabled = !isHidden(e) && !this.runtimeHidden.has(rec);
    const req = meshRequestFor(e);
    const key = this.provider.keyFor(req);
    // New model bytes on their way (re-theme): keep the current look until they land.
    if (key !== rec.meshKey && !(rec.visual && this.provider.pending?.(req))) void this.buildVisual(rec);
    else this.applyMaterials(rec);
  }

  remove(id: string): void {
    const rec = this.recs.get(id);
    if (!rec) return;
    // Children fall back to the root (the source will normally remove or re-parent them too).
    for (const child of this.recs.values()) {
      if (child.data.parent === id) {
        child.node.reparent(child.staged ? this.stageRoot : this.root);
        this.applyTransform(child);
      }
    }
    this.releaseVisual(rec);
    this.animated.delete(rec);
    this.overridden.delete(rec);
    this.runtimeHidden.delete(rec);
    rec.node.destroy();
    this.recs.delete(id);
  }

  /** Ghost previews (agent proposals before apply). Ids are kept separate from real entities. */
  setPreview(entities: readonly Entity[]): void {
    for (const [id, rec] of [...this.recs]) if (rec.preview && !rec.staged) this.remove(id);
    for (const e of entities) this.add({ ...e, id: `preview:${e.id}` as Entity["id"], parent: e.parent ? (`preview:${e.parent}` as Entity["id"]) : null }, true);
  }

  /** Ghost preview nodes (hidden while a picture is taken). */
  previewNodes(): pc.Entity[] {
    return [...this.recs.values()].filter((r) => r.preview && !r.staged).map((r) => r.node);
  }

  /**
   * Stage entities for an off-screen picture (an alternative's thumbnail): built with their real
   * materials under `stageRoot`, which stays disabled, so nothing shows in the live view. Replaces
   * any earlier staging. Returns the staged ids.
   */
  stage(entities: readonly Entity[]): string[] {
    this.unstage();
    const ids: string[] = [];
    for (const e of entities) {
      const id = `stage:${e.id}`;
      ids.push(id);
      this.add({ ...e, id: id as Entity["id"], parent: e.parent ? (`stage:${e.parent}` as Entity["id"]) : null }, true, true);
    }
    return ids;
  }

  unstage(): void {
    for (const [id, rec] of [...this.recs]) if (rec.staged) this.remove(id);
  }

  /** Root nodes of real (not preview) top-level entities, for framing pictures. */
  contentRoots(skipTypes: ReadonlySet<string>): pc.Entity[] {
    const out: pc.Entity[] = [];
    for (const r of this.recs.values()) {
      if (r.preview || r.data.parent !== null || skipTypes.has(r.data.type) || isHidden(r.data) || isPendingEntity(r.data) || !r.node.enabled) continue;
      out.push(r.node);
    }
    return out;
  }

  setGhost(id: string, ghost: boolean): void {
    const rec = this.recs.get(id);
    if (!rec || rec.ghost === ghost) return;
    rec.ghost = ghost;
    this.applyMaterials(rec);
  }

  private attach(rec: Rec): void {
    const parent = rec.data.parent ? this.recs.get(rec.data.parent)?.node : undefined;
    const target = parent ?? (rec.staged ? this.stageRoot : this.root);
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
    if (resolved.kind === "none") {
      this.releaseVisual(rec);
      rec.kind = "none";
      rec.meshKey = key;
    } else if (resolved.kind === "mesh") {
      this.releaseVisual(rec);
      const levels = [{ cacheKey: resolved.cacheKey, data: resolved.data }, ...(resolved.lods ?? [])];
      rec.levels = levels.map((l, i) => {
        const gpu = this.acquireParts(l.cacheKey, l.data);
        const visual = new pc.Entity(i === 0 ? "visual" : `visual-lod${i}`);
        const mis = gpu.parts.map(({ part, mesh }) => new pc.MeshInstance(mesh, this.partMaterial(rec, part)));
        visual.addComponent("render", { meshInstances: mis, castShadows: castsShadow(rec) && i < 2, receiveShadows: true });
        visual.enabled = i === 0;
        rec.node.addChild(visual);
        return { key: l.cacheKey, visual };
      });
      rec.lod = 0;
      rec.visual = rec.levels[0]?.visual ?? null;
      rec.meshKey = key;
      rec.kind = "mesh";
      if (rec.levels.length > 1 && !rec.preview) this.lodded.add(rec);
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
      let visual = container.instantiateRenderEntity({ castShadows: castsShadow(rec), receiveShadows: true });
      if (resolved.node !== undefined) {
        // One part of a part-tree GLB: keep only that node's own mesh, at the entity's origin (the
        // entity node already carries the part's transform; its child parts draw themselves).
        const picked = extractNode(visual, resolved.node);
        visual.destroy();
        if (!picked) {
          this.releaseGlb(resolved.cacheKey);
          rec.kind = "none";
          rec.meshKey = key;
          rec.partNode = resolved.node;
          this.onVisual?.(rec.data.id);
          return;
        }
        visual = picked;
      }
      visual.name = "visual";
      rec.glbLinear = resolved.colourSpace === "linear";
      this.adoptGlbMaterials(visual, rec);
      if (resolved.fitToBounds) this.fitGlb(visual, rec.data.bounds);
      rec.node.addChild(visual);
      rec.visual = visual;
      rec.levels = [{ key: resolved.cacheKey, visual }];
      rec.meshKey = key;
      rec.kind = "glb";
      if (resolved.tree && visual.findByName("root")) {
        rec.treeNodes = new Map();
        for (const n of visual.find(() => true) as pc.Entity[]) if (n !== visual && n.name && !rec.treeNodes.has(n.name)) rec.treeNodes.set(n.name, n);
        if (!rec.treeExpanded) for (const other of this.recs.values()) if (other !== rec && partKeyOf(other.data.assets) && this.treeRootOf(other) === rec) rec.treeExpanded = true;
        this.applyTree(rec);
      }
      if (resolved.node !== undefined) rec.partNode = resolved.node;
    }
    const anims = resolved.kind === "glb" ? undefined : resolved.animations;
    if (anims && !rec.preview) {
      rec.anim = { set: anims, parts: animatedParts(anims), clip: null, t: 0, posed: new Set() };
      this.animated.add(rec);
    } else {
      rec.anim = null;
      this.animated.delete(rec);
    }
    this.onVisual?.(rec.data.id);
  }

  private adoptGlbMaterials(visual: pc.Entity, rec: Rec): void {
    const renders = visual.findComponents("render") as pc.RenderComponent[];
    for (const r of renders) {
      for (const mi of r.meshInstances) {
        const hasColour = mi.mesh?.vertexBuffer?.format.elements.some((el) => el.name === pc.SEMANTIC_COLOR);
        if (rec.glbLinear) {
          // glTF-conformant GLB (procgen writer): linear COLOR_0 x the GLB's own baseColorFactor.
          const holder = mi as unknown as { __bpSource?: pc.Material };
          const src = (holder.__bpSource ??= mi.material as pc.Material) as pc.StandardMaterial;
          const d = src.diffuse ?? new pc.Color(1, 1, 1);
          const shiny = (src.gloss ?? 0) > 0.55 || (src.metalness ?? 0) > 0.5;
          const flow = flowKindOf(src.name);
          const spec = this.specFor(rec, { colour: rgbToHex([d.r, d.g, d.b]), vertexColour: Boolean(hasColour), vertexColourLinear: true, finish: shiny ? "shiny" : "matte" });
          if (flow && spec.variant !== "ghost") {
            spec.variant = `flow-${flow}`;
            if ((src.opacity ?? 1) < 1) Object.assign(spec, { opacity: Math.min(spec.opacity ?? 1, src.opacity), depthWrite: false });
          }
          const m = this.res.material(spec);
          if (flow && spec.variant === `flow-${flow}`) enableFlow(m, flow);
          mi.material = m;
        } else if (hasColour) mi.material = this.res.material(this.specFor(rec, { colour: "#FFFFFF", vertexColour: true }));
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
    // Agent preview ghosts arrive as real entities flagged `pending` (spec 4.7): same ghost style.
    const ghost = rec.ghost || isPendingEntity(rec.data);
    const opacity = ghost ? 0.55 : m.opacity;
    return { ...base, ...(opacity < 1 ? { opacity, depthWrite: false } : {}), ...(ghost ? { variant: "ghost" } : {}) };
  }

  private partMaterial(rec: Rec, part: MeshPart): pc.StandardMaterial {
    const colour = part.vertexColourOnly ? "#FFFFFF" : slotColour(rec.data.material, part.slot, this.albedos(), part.defaultColour);
    const finish = part.finish ?? (rec.data.material.metalness > 0.5 || rec.data.material.roughness < 0.3 ? "shiny" : "matte");
    const glowing = part.finish === "glowing" || (rec.data.material.emissive !== undefined && part.slot === "baseColour");
    const spec = this.specFor(rec, { colour, vertexColour: Boolean(part.colors), vertexColourLinear: part.colourSpace === "linear", finish: glowing ? "glowing" : finish });
    if (part.opacity !== undefined && part.opacity < 1) {
      spec.opacity = Math.min(spec.opacity ?? 1, part.opacity * (spec.opacity ?? 1));
      spec.depthWrite = false;
    }
    const flow = flowKindOf(part.name);
    if (flow && spec.variant !== "ghost") {
      spec.variant = `flow-${flow}`;
      const m = this.res.material(spec);
      enableFlow(m, flow);
      return m;
    }
    return this.res.material(spec);
  }

  private applyMaterials(rec: Rec): void {
    if (rec.kind === "mesh") {
      for (const lvl of rec.levels) {
        const gpu = this.gpu.get(lvl.key);
        const mis = lvl.visual.render?.meshInstances ?? [];
        gpu?.parts.forEach(({ part }, i) => {
          const mi = mis[i];
          if (mi) mi.material = this.partMaterial(rec, part);
        });
      }
    } else if (rec.kind === "glb" && rec.visual) {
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
      this.provider.release?.(key);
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
    for (const lvl of rec.levels) {
      lvl.visual.destroy();
      if (rec.kind === "mesh") this.releaseParts(lvl.key);
      else if (rec.kind === "glb") this.releaseGlb(lvl.key);
    }
    rec.levels = [];
    rec.visual = null;
    rec.kind = null;
    rec.meshKey = null;
    rec.treeNodes = undefined;
    this.lodded.delete(rec);
  }

  /** Shared geometry cache: distinct GPU meshes and the references held on them. */
  cacheStats(): { entries: number; refs: number; glb: number } {
    let refs = 0;
    for (const g of this.gpu.values()) refs += g.refs;
    for (const g of this.glbs.values()) refs += g.refs;
    return { entries: this.gpu.size, refs, glb: this.glbs.size };
  }

  /** Current LOD level of an entity (diagnostics / tests). */
  lodOf(id: string): number {
    return this.recs.get(id)?.lod ?? 0;
  }

  /** Name of the clip an asset root is playing (diagnostics / tests). */
  clipOf(id: string): string | null {
    return this.recs.get(id)?.anim?.clip ?? null;
  }

  /**
   * Per-frame: LOD selection by camera distance, runtime transforms from the authority, clip
   * playback. `motion` 0 = reduced motion (loops hold their rest pose; one-shots jump to the end).
   */
  tick(dt: number, camPos: Vec3, runtime: ReadonlyMap<string, EntityRuntimeState> | null, motion: number): void {
    // Runtime transforms.
    for (const rec of [...this.overridden]) {
      if (!runtime?.get(rec.data.id)?.transform) {
        rec.runtimeOverride = false;
        this.overridden.delete(rec);
        this.applyTransform(rec);
      }
    }
    if (runtime) {
      for (const [id, st] of runtime) {
        if (!st.transform) continue;
        const rec = this.recs.get(id);
        if (!rec) continue;
        const t = st.transform;
        rec.node.setLocalPosition(t.position[0], t.position[1], t.position[2]);
        rec.node.setLocalRotation(t.rotation[0], t.rotation[1], t.rotation[2], t.rotation[3]);
        rec.runtimeOverride = true;
        this.overridden.add(rec);
      }
    }
    // Runtime visibility (a claimed chest disappears for the player who opened it).
    for (const rec of [...this.runtimeHidden]) {
      if (!runtime?.get(rec.data.id)?.hidden) {
        this.runtimeHidden.delete(rec);
        if (this.recs.get(rec.data.id) === rec) rec.node.enabled = !isHidden(rec.data);
      }
    }
    if (runtime) {
      for (const [id, st] of runtime) {
        if (!st.hidden) continue;
        const rec = this.recs.get(id);
        if (!rec) continue;
        rec.node.enabled = false;
        this.runtimeHidden.add(rec);
      }
    }
    // LOD.
    for (const rec of this.lodded) {
      if (!rec.node.enabled) continue;
      const p = rec.node.getPosition();
      const b = rec.data.bounds;
      const r = 0.5 * Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
      const d = Math.hypot(p.x - camPos[0], p.y + (b.min[1] + b.max[1]) / 2 - camPos[1], p.z - camPos[2]);
      let want = 0;
      for (let i = 0; i < rec.levels.length - 1; i++) {
        const base = Math.max(LOD_FLOORS[i] ?? 200, r * (LOD_FACTORS[i] ?? 20));
        const edge = base * (rec.lod > i ? 1 - LOD_HYSTERESIS : 1 + LOD_HYSTERESIS);
        if (d > edge) want = i + 1;
      }
      if (want !== rec.lod) {
        const prev = rec.levels[rec.lod];
        const next = rec.levels[want];
        if (prev && next) {
          prev.visual.enabled = false;
          next.visual.enabled = true;
          rec.visual = next.visual;
          rec.lod = want;
          this.lodSwitches++;
          this.onVisual?.(rec.data.id);
        }
      }
    }
    // Clips.
    for (const rec of this.animated) {
      const a = rec.anim;
      if (!a) continue;
      const st = runtime?.get(rec.data.id);
      const wanted = st && st.clip !== undefined ? (st.clip?.name ?? null) : a.set.defaultClip;
      const clip = wanted ? a.set.clips.find((c) => c.name === wanted) ?? null : null;
      if ((clip?.name ?? null) !== a.clip) {
        a.clip = clip?.name ?? null;
        a.t = 0;
      }
      let pose: Map<string, { translation: Vec3; rotation: [number, number, number, number]; scale: Vec3 }> | null = null;
      if (clip) {
        const pinned = st?.clip?.time;
        if (pinned !== undefined) a.t = pinned;
        else if (motion > 0) a.t += dt * (st?.clip?.speed ?? 1);
        else a.t = clip.loop ? 0 : clip.duration;
        if (motion > 0 || !clip.loop || pinned !== undefined) pose = evaluateClip(clip, a.set.rest, a.t);
      }
      for (const key of a.posed) {
        if (pose?.has(key)) continue;
        const prec = this.recs.get(a.set.partIds[key] ?? (key === "root" ? rec.data.id : ""));
        if (prec && !prec.runtimeOverride) this.applyTransform(prec);
      }
      a.posed.clear();
      if (!pose) continue;
      for (const [key, p] of pose) {
        const prec = this.recs.get(a.set.partIds[key] ?? "");
        if (!prec || prec.runtimeOverride) continue;
        prec.node.setLocalPosition(p.translation[0], p.translation[1], p.translation[2]);
        prec.node.setLocalRotation(p.rotation[0], p.rotation[1], p.rotation[2], p.rotation[3]);
        const s = prec.data.transform.scale;
        prec.node.setLocalScale(p.scale[0] * (s[0] / (a.set.rest[key]?.scale[0] ?? 1)), p.scale[1] * (s[1] / (a.set.rest[key]?.scale[1] ?? 1)), p.scale[2] * (s[2] / (a.set.rest[key]?.scale[2] ?? 1)));
        a.posed.add(key);
      }
    }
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
    // A group root's box encloses its parts (the village box holds every house), so the nearest box is
    // often the group's. Collect every hit and drop ancestors of other hits: the deepest part wins.
    const hits: EntityPick[] = [];
    for (const rec of this.recs.values()) {
      if (rec.preview || !rec.node.enabled || rec.data.tags.includes("noPick")) continue;
      if (filter && !filter(rec.data)) continue;
      const hit = this.rayEntity(rec, origin, dir, maxDist);
      if (hit) hits.push(hit);
    }
    if (hits.length <= 1) return hits[0] ?? null;
    const ancestors = new Set<string>();
    for (const h of hits) {
      let p = this.recs.get(h.id)?.data.parent ?? null;
      while (p) {
        ancestors.add(p);
        p = this.recs.get(p)?.data.parent ?? null;
      }
    }
    // Sprawling parts (village paths, walls) have boxes that enclose other parts too: a hit whose box
    // contains another, smaller hit's point is dropped in favour of the enclosed one.
    const volume = (id: string) => {
      const r = this.recs.get(id);
      if (!r) return Infinity;
      const b = r.data.bounds, s = r.node.getWorldTransform().getScale();
      return (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) * (b.max[2] - b.min[2]) * Math.abs(s.x * s.y * s.z);
    };
    const contains = (id: string, p: Vec3) => {
      const r = this.recs.get(id);
      if (!r) return false;
      const inv = new pc.Mat4().copy(r.node.getWorldTransform()).invert();
      const l = inv.transformPoint(new pc.Vec3(p[0], p[1], p[2]));
      const b = r.data.bounds;
      return l.x >= b.min[0] && l.x <= b.max[0] && l.y >= b.min[1] && l.y <= b.max[1] && l.z >= b.min[2] && l.z <= b.max[2];
    };
    const left = hits.filter((h) => !ancestors.has(h.id));
    const vols = new Map(left.map((h) => [h.id, volume(h.id)]));
    const kept = left.filter((a) => !left.some((b) => b !== a && (vols.get(b.id) as number) < (vols.get(a.id) as number) && b.distance > a.distance && contains(a.id, b.point)));
    let best: EntityPick | null = null;
    for (const h of kept) if (!best || h.distance < best.distance) best = h;
    return best;
  }

  private rayEntity(rec: Rec, origin: Vec3, dir: Vec3, maxDist: number): EntityPick | null {
    tmpMat.copy(rec.node.getWorldTransform());
    tmpInv.copy(tmpMat).invert();
    tmpV.set(origin[0], origin[1], origin[2]);
    const lo = tmpInv.transformPoint(tmpV, new pc.Vec3());
    tmpV.set(dir[0], dir[1], dir[2]);
    const ld = tmpInv.transformVector(tmpV, new pc.Vec3());
    // Box picking is coarse: when the camera is inside an entity's bounds (standing under the spawn
    // arch, inside a courtyard) that entity would swallow every click, so it is not pickable from inside.
    const b = rec.data.bounds;
    if (lo.x > b.min[0] && lo.x < b.max[0] && lo.y > b.min[1] && lo.y < b.max[1] && lo.z > b.min[2] && lo.z < b.max[2]) return null;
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
    this.animated.clear();
    this.lodded.clear();
    this.overridden.clear();
    this.root.destroy();
    this.stageRoot.destroy();
  }
}
