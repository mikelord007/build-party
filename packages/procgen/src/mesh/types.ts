import type { ColourSlot } from "@buildparty/protocol";

export type V3 = [number, number, number];
export type V2 = [number, number];

/**
 * Colour slot a material is tinted by. The protocol's entity `material.<slot>` values drive it at
 * runtime: final albedo = slot colour x vertex colour. `null` = fixed material (vertex colours are
 * literal and the base colour is white).
 */
export type MaterialSlot = ColourSlot | "baseColour";

export interface MaterialDef {
  slot: MaterialSlot | null;
  /** sRGB `#RRGGBB`, the material's base colour factor (the slot's initial value). */
  colour: string;
  roughness: number;
  metalness: number;
  opacity?: number;
  /** Emissive ("Glowing" finish): colour and intensity multiplier. */
  emissive?: { colour: string; intensity: number };
}

/**
 * A contiguous run of vertices/indices drawn with one material. Indices are global into the mesh's
 * vertex arrays and stay inside `[vertexStart, vertexStart + vertexCount)`.
 */
export interface MeshGroup {
  material: string;
  vertexStart: number;
  vertexCount: number;
  indexStart: number;
  indexCount: number;
}

export interface Bounds {
  min: V3;
  max: V3;
}

/**
 * Flat-shaded, vertex-coloured triangle mesh. Vertices are duplicated per face (so normals are face
 * normals); colours are sRGB RGBA8 multipliers applied on top of the group material's colour.
 */
export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  colours: Uint8Array;
  indices: Uint32Array;
  groups: MeshGroup[];
  materials: Record<string, MaterialDef>;
  bounds: Bounds;
}

export function emptyBounds(): Bounds {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

export function isEmptyBounds(b: Bounds): boolean {
  return !(b.min[0] <= b.max[0]);
}

export function triangleCount(m: MeshData): number {
  return m.indices.length / 3;
}

export function vertexCount(m: MeshData): number {
  return m.positions.length / 3;
}
