/**
 * PlayCanvas helpers: typed-array meshes, the shared low-poly material factory and a tracker that
 * destroys every GPU resource we create (meshes, materials, vertex buffers, entities).
 */
import * as pc from "playcanvas";
import type { Finish, MeshPart } from "./sources";
import { hexToRgb } from "./palette";
import { bumpCounter } from "./disposables";

export { pc };

export interface ArrayMesh {
  positions: Float32Array;
  normals?: Float32Array;
  colors?: Uint8Array;
  indices?: Uint16Array | Uint32Array;
}

export function createMesh(device: pc.GraphicsDevice, data: ArrayMesh): pc.Mesh {
  const mesh = new pc.Mesh(device);
  mesh.setPositions(data.positions);
  if (data.normals) mesh.setNormals(data.normals);
  if (data.colors) mesh.setColors32(data.colors);
  if (data.indices) mesh.setIndices(data.indices);
  mesh.update(pc.PRIMITIVE_TRIANGLES);
  return mesh;
}

export function colour(hex: string, alpha = 1): pc.Color {
  const [r, g, b] = hexToRgb(hex);
  return new pc.Color(r, g, b, alpha);
}

export interface MaterialSpec {
  /** Base colour (multiplied by vertex colours when `vertexColour` is true). */
  colour?: string;
  vertexColour?: boolean;
  /** Vertex colours are already linear (glTF COLOR_0 from the procgen GLB writer). */
  vertexColourLinear?: boolean;
  finish?: Finish;
  opacity?: number;
  /** Use vertex alpha as opacity. */
  vertexAlpha?: boolean;
  unlit?: boolean;
  fog?: boolean;
  depthWrite?: boolean;
  depthTest?: boolean;
  cull?: "back" | "front" | "none";
  blend?: "normal" | "additive" | "none";
  flat?: boolean;
  emissiveIntensity?: number;
  /** Extra key for caching (e.g. "ghost"). */
  variant?: string;
}

function specKey(s: MaterialSpec): string {
  return JSON.stringify([
    s.colour ?? "#FFFFFF",
    s.vertexColour ?? false,
    s.vertexColourLinear ?? false,
    s.finish ?? "matte",
    s.opacity ?? 1,
    s.vertexAlpha ?? false,
    s.unlit ?? false,
    s.fog ?? true,
    s.depthWrite ?? null,
    s.depthTest ?? true,
    s.cull ?? "back",
    s.blend ?? null,
    s.flat ?? false,
    s.emissiveIntensity ?? null,
    s.variant ?? "",
  ]);
}

export function makeMaterial(spec: MaterialSpec): pc.StandardMaterial {
  const m = new pc.StandardMaterial();
  const c = colour(spec.colour ?? "#FFFFFF");
  const finish = spec.finish ?? "matte";
  m.useMetalness = false;
  m.vertexColorGamma = !spec.vertexColourLinear;
  if (spec.unlit) {
    m.useLighting = false;
    m.useSkybox = false;
    m.diffuse = new pc.Color(0, 0, 0);
    m.emissive = c;
    if (spec.vertexColour) m.emissiveVertexColor = true;
  } else {
    m.diffuse = c;
    if (spec.vertexColour) m.diffuseVertexColor = true;
    m.useSkybox = false;
    if (finish === "shiny") {
      m.specular = new pc.Color(0.32, 0.3, 0.28);
      m.gloss = 0.62;
    } else {
      m.specular = new pc.Color(0, 0, 0);
      m.gloss = 0;
    }
    if (finish === "glowing") {
      m.emissive = c;
      m.emissiveIntensity = spec.emissiveIntensity ?? 1.5;
      if (spec.vertexColour) m.emissiveVertexColor = true;
    }
  }
  m.useFog = spec.fog ?? true;
  if (spec.flat) m.flatShading = true;
  const opacity = spec.opacity ?? 1;
  const blend = spec.blend ?? (opacity < 1 || spec.vertexAlpha ? "normal" : "none");
  if (blend !== "none") {
    // Plain additive is ONE/ONE and ignores alpha; with vertex alpha it must weight by alpha (the sun halo).
    m.blendType = blend === "additive" ? (spec.vertexAlpha ? pc.BLEND_ADDITIVEALPHA : pc.BLEND_ADDITIVE) : pc.BLEND_NORMAL;
    m.opacity = opacity;
    if (spec.vertexAlpha) {
      m.opacityVertexColor = true;
      m.opacityVertexColorChannel = "a";
    }
    m.depthWrite = spec.depthWrite ?? false;
  } else if (spec.depthWrite !== undefined) {
    m.depthWrite = spec.depthWrite;
  }
  if (spec.depthTest === false) m.depthTest = false;
  m.cull = spec.cull === "front" ? pc.CULLFACE_FRONT : spec.cull === "none" ? pc.CULLFACE_NONE : pc.CULLFACE_BACK;
  m.update();
  return m;
}

/** Shared material cache + resource tracker. */
export class Resources {
  private readonly materials = new Map<string, pc.StandardMaterial>();
  private readonly owned = new Set<{ destroy(): void }>();

  material(spec: MaterialSpec): pc.StandardMaterial {
    const key = specKey(spec);
    let m = this.materials.get(key);
    if (!m) {
      m = makeMaterial(spec);
      this.materials.set(key, m);
    }
    return m;
  }

  /** Material for a mesh part given the entity's resolved slot colour. */
  partMaterial(part: MeshPart, slotColour: string, extra: Partial<MaterialSpec> = {}): pc.StandardMaterial {
    const finish = part.finish ?? "matte";
    return this.material({
      colour: part.vertexColourOnly ? "#FFFFFF" : slotColour,
      vertexColour: Boolean(part.colors),
      finish,
      ...extra,
    });
  }

  /**
   * Own a GPU resource until `release`/`dispose`. Meshes get an extra reference so PlayCanvas does
   * not auto-destroy a shared mesh when its last MeshInstance goes away (we may reuse it).
   */
  track<T extends { destroy(): void }>(r: T): T {
    if (r instanceof pc.Mesh && !this.owned.has(r)) {
      r.incRefCount();
      bumpCounter("meshes", 1);
    }
    this.owned.add(r);
    return r;
  }

  release(r: { destroy(): void }): void {
    if (this.owned.delete(r)) {
      if (r instanceof pc.Mesh) {
        r.decRefCount();
        bumpCounter("meshes", -1);
      }
      r.destroy();
    }
  }

  get materialCount(): number {
    return this.materials.size;
  }

  get ownedCount(): number {
    return this.owned.size;
  }

  dispose(): void {
    for (const r of this.owned) {
      if (r instanceof pc.Mesh) bumpCounter("meshes", -1);
      try {
        r.destroy();
      } catch (err) {
        console.error("resource destroy failed", err);
      }
    }
    this.owned.clear();
    for (const m of this.materials.values()) m.destroy();
    this.materials.clear();
  }
}

export function meshInstanceEntity(name: string, meshInstances: pc.MeshInstance[], opts: { castShadows?: boolean; receiveShadows?: boolean; layers?: number[] } = {}): pc.Entity {
  const e = new pc.Entity(name);
  e.addComponent("render", {
    meshInstances,
    castShadows: opts.castShadows ?? false,
    receiveShadows: opts.receiveShadows ?? true,
    ...(opts.layers ? { layers: opts.layers } : {}),
  });
  return e;
}
