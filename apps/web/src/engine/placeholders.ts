/**
 * Built-in placeholder MeshProvider: simple original low-poly shapes per entity type / name so the
 * sandbox looks like the art direction before procgen exists. Procgen replaces this provider; the
 * GLB path (`kind: "glb"`) is exercised for entities tagged `glb` (encoded with ./glb).
 */
import type { MeshData, MeshProvider, MeshRequest, ResolvedMesh } from "./sources";
import {
  PartBuilder,
  box,
  cone,
  extrudePolygon,
  fitTransform,
  icosphere,
  lathe,
  meshData,
  octahedron,
  partsBounds,
  prism,
  transformPart,
  verticalGradient,
  xf,
  type V3,
} from "./geometry";
import { DEFAULT_ALBEDOS, hexToRgb } from "./palette";
import { encodeGlb } from "./glb";

export type PlaceholderKind =
  | "tower"
  | "keep"
  | "wall"
  | "house"
  | "stall"
  | "well"
  | "bridge"
  | "chest"
  | "pine"
  | "round"
  | "diamond"
  | "rock"
  | "spawn"
  | "flag"
  | "gem"
  | "lantern"
  | "statue"
  | "block";

/** Pick a placeholder shape from prefab id, name and tags. */
export function placeholderKind(req: Pick<MeshRequest, "entityType" | "name" | "assets" | "tags">): PlaceholderKind {
  const text = `${req.assets.prefab?.id ?? ""} ${req.name} ${req.tags.join(" ")}`.toLowerCase();
  const has = (...words: string[]) => words.some((w) => text.includes(w));
  if (has("tower", "turret")) return "tower";
  if (has("keep", "castle", "hall")) return "keep";
  if (has("wall", "rampart", "fence")) return "wall";
  if (has("stall", "market")) return "stall";
  if (has("well")) return "well";
  if (has("bridge")) return "bridge";
  if (has("chest", "treasure")) return "chest";
  if (has("lantern", "lamp", "torch")) return "lantern";
  if (has("statue", "monument")) return "statue";
  if (has("pine", "fir", "spruce")) return "pine";
  if (has("autumn", "diamond tree", "maple")) return "diamond";
  if (has("oak", "round tree", "blossom", "tree", "bush")) return "round";
  if (has("rock", "boulder", "stone pile")) return "rock";
  if (has("house", "cottage", "hut", "bakery", "smithy", "shop", "home")) return "house";
  switch (req.entityType) {
    case "vegetation":
      return "pine";
    case "spawn":
      return "spawn";
    case "marker":
      return "flag";
    case "collectible":
      return "gem";
    case "light":
      return "lantern";
    case "structure":
      return "house";
    default:
      return "block";
  }
}

const A = DEFAULT_ALBEDOS;
const rgb = (hex: string) => hexToRgb(hex);

function merlons(b: PartBuilder, x0: number, x1: number, z0: number, z1: number, y: number, h: number, count: number): void {
  const w = (x1 - x0) / (count * 2 - 1);
  for (let i = 0; i < count; i++) {
    const a = x0 + i * 2 * w;
    box(b, [a, y, z0], [a + w, y + h, z1]);
  }
}

/** Build a placeholder in roughly unit space (metres, base at y = 0, front +Z). */
export function buildPlaceholder(kind: PlaceholderKind, blossom = false): MeshData {
  switch (kind) {
    case "tower": {
      const wall = new PartBuilder("Tower body", "wallColour");
      const roof = new PartBuilder("Tower roof", "roofColour");
      const win = new PartBuilder("Windows", "windowColour", { finish: "glowing" });
      const pennant = new PartBuilder("Pennant", "accentColour");
      prism(wall, 1.5, 1.3, 0, 7.5, 8, 22.5);
      lathe(wall, [[0, 7.5], [1.7, 7.5], [1.7, 8.1], [0, 8.1]], 8, 22.5);
      cone(roof, 2.0, 8.1, 11.4, 8, 22.5);
      box(win, [-0.22, 4.4, 1.25], [0.22, 5.6, 1.45]);
      box(win, [-0.2, 2.0, 1.3], [0.2, 2.9, 1.5]);
      box(pennant, [-0.04, 11.3, -0.04], [0.04, 12.6, 0.04]);
      pennant.push(xf([0, 12.2, 0])).tri([0, 0.35, 0], [0, -0.05, 0], [0.9, 0.18, 0.02]).tri([0, 0.35, 0], [0.9, 0.18, -0.02], [0, -0.05, 0]).pop();
      const d = meshData([wall, roof, win, pennant]);
      for (const p of d.parts) if (p.slot === "wallColour") verticalGradient(p);
      return d;
    }
    case "keep": {
      const wall = new PartBuilder("Keep walls", "wallColour");
      const roof = new PartBuilder("Keep roof", "roofColour");
      const win = new PartBuilder("Windows", "windowColour", { finish: "glowing" });
      const door = new PartBuilder("Gate", "doorColour");
      box(wall, [-4, 0, -3], [4, 6, 3]);
      merlons(wall, -4, 4, 2.4, 3, 6, 0.9, 5);
      merlons(wall, -4, 4, -3, -2.4, 6, 0.9, 5);
      box(wall, [-4, 6, -2.4], [-3.4, 6.9, 2.4]);
      box(wall, [3.4, 6, -2.4], [4, 6.9, 2.4]);
      // Offset taller block so the silhouette is not symmetric.
      box(wall, [0.6, 6, -2.2], [3.2, 9, 1.4]);
      roof.push(xf([1.9, 0, -0.4]));
      lathe(roof, [[0, 9], [2.0, 9], [0, 11.2]], 4, 45);
      roof.pop();
      box(door, [-1.1, 0, 2.98], [1.1, 2.6, 3.12]);
      door.push(xf([0, 2.6, 3.05])).tri([-1.1, 0, 0.07], [1.1, 0, 0.07], [0, 0.9, 0.07]).pop();
      for (const x of [-2.6, 2.6]) box(win, [x - 0.3, 3.3, 2.99], [x + 0.3, 4.7, 3.1]);
      box(win, [1.6, 7.2, 1.38], [2.1, 8.2, 1.5]);
      const d = meshData([wall, roof, win, door]);
      for (const p of d.parts) if (p.slot === "wallColour") verticalGradient(p);
      return d;
    }
    case "wall": {
      const wall = new PartBuilder("Wall", "wallColour");
      box(wall, [-4, 0, -0.6], [4, 3.2, 0.6]);
      merlons(wall, -4, 4, -0.6, 0.6, 3.2, 0.8, 5);
      const d = meshData([wall]);
      for (const p of d.parts) verticalGradient(p);
      return d;
    }
    case "house": {
      const wall = new PartBuilder("Walls", "wallColour");
      const roof = new PartBuilder("Roof", "roofColour");
      const door = new PartBuilder("Door", "doorColour");
      const win = new PartBuilder("Windows", "windowColour", { finish: "glowing" });
      box(wall, [-2, 0, -1.6], [2, 2.6, 1.6]);
      // Gable roof.
      const y0 = 2.6, y1 = 4.4, ox = 2.3, oz = 1.9;
      roof.quad([-ox, y0, oz], [ox, y0, oz], [ox, y1, 0], [-ox, y1, 0]);
      roof.quad([ox, y0, -oz], [-ox, y0, -oz], [-ox, y1, 0], [ox, y1, 0]);
      roof.setShade(0.82);
      roof.tri([-ox, y0, -oz], [-ox, y0, oz], [-ox, y1, 0]);
      roof.tri([ox, y0, oz], [ox, y0, -oz], [ox, y1, 0]);
      roof.setShade(0.7).quad([-ox, y0, -oz], [ox, y0, -oz], [ox, y0, oz], [-ox, y0, oz]);
      wall.tri([-2, 2.6, -1.6], [-2, 2.6, 1.6], [-2, 4.0, 0]);
      wall.tri([2, 2.6, 1.6], [2, 2.6, -1.6], [2, 4.0, 0]);
      box(door, [-0.45, 0, 1.58], [0.45, 1.6, 1.7]);
      box(win, [1.0, 1.2, 1.59], [1.6, 1.8, 1.68]);
      box(win, [-1.6, 1.2, 1.59], [-1.0, 1.8, 1.68]);
      return meshData([wall, roof, door, win]);
    }
    case "stall": {
      const wood = new PartBuilder("Counter", "baseColour");
      const cloth = new PartBuilder("Awning", "accentColour");
      const goods = new PartBuilder("Goods", "detailColour", { vertexColourOnly: true });
      box(wood, [-1.5, 0, -0.8], [1.5, 1.0, 0.8]);
      for (const [x, z] of [[-1.4, -0.7], [1.4, -0.7], [-1.4, 0.7], [1.4, 0.7]] as const) box(wood, [x - 0.08, 1.0, z - 0.08], [x + 0.08, 2.4, z + 0.08]);
      for (let i = 0; i < 4; i++) {
        const x0 = -1.7 + i * 0.85;
        cloth.setShade(i % 2 === 0 ? 1 : 0.78);
        cloth.quad([x0, 2.3, 1.1], [x0 + 0.85, 2.3, 1.1], [x0 + 0.85, 2.75, -1.0], [x0, 2.75, -1.0]);
      }
      goods.setColour(rgb(A.leafAutumn));
      icosphere(goods, [-0.8, 1.2, 0.1], [0.22, 0.2, 0.22]);
      goods.setColour(rgb(A.leafLight));
      icosphere(goods, [-0.2, 1.2, 0.2], [0.2, 0.18, 0.2]);
      goods.setColour(rgb(A.treasure));
      icosphere(goods, [0.5, 1.2, 0.0], [0.24, 0.2, 0.24]);
      return meshData([wood, cloth, goods]);
    }
    case "well": {
      const stone = new PartBuilder("Well", "wallColour");
      const roof = new PartBuilder("Well roof", "roofColour");
      const wood = new PartBuilder("Posts", "trimColour");
      lathe(stone, [[0, 0], [1.1, 0], [1.1, 0.9], [0.8, 0.9], [0.8, 0.3], [0, 0.3]], 8, 22.5);
      box(wood, [-0.95, 0.9, -0.1], [-0.75, 2.4, 0.1]);
      box(wood, [0.75, 0.9, -0.1], [0.95, 2.4, 0.1]);
      lathe(roof, [[0, 2.3], [1.3, 2.3], [0, 3.2]], 4, 45);
      return meshData([stone, roof, wood]);
    }
    case "bridge": {
      const wood = new PartBuilder("Planks", "baseColour");
      for (let i = 0; i < 8; i++) box(wood, [-1.4, 0.35 + (i % 2) * 0.03, -4 + i], [1.4, 0.55, -3.1 + i]);
      box(wood, [-1.5, 0.5, -4], [-1.25, 1.2, 4]);
      box(wood, [1.25, 0.5, -4], [1.5, 1.2, 4]);
      return meshData([wood]);
    }
    case "chest": {
      const wood = new PartBuilder("Chest", "baseColour");
      const gold = new PartBuilder("Bands", "metalColour", { finish: "shiny" });
      box(wood, [-0.45, 0, -0.3], [0.45, 0.45, 0.3]);
      // Half-cylinder lid, 6 facets, axis along X.
      for (let i = 0; i < 6; i++) {
        const a0 = (i / 6) * Math.PI, a1 = ((i + 1) / 6) * Math.PI;
        const p = (a: number, x: number): V3 => [x, 0.45 + Math.sin(a) * 0.3, Math.cos(a) * 0.3];
        wood.quad(p(a0, 0.45), p(a1, 0.45), p(a1, -0.45), p(a0, -0.45));
        for (const x of [0.45, -0.45]) {
          wood.tri([x, 0.45, 0], p(a0, x), p(a1, x));
          wood.tri([x, 0.45, 0], p(a1, x), p(a0, x));
        }
      }
      for (const x of [-0.3, 0.3]) box(gold, [x - 0.07, -0.01, -0.31], [x + 0.07, 0.76, 0.31]);
      box(gold, [-0.1, 0.25, 0.3], [0.1, 0.5, 0.36]);
      return meshData([wood, gold]);
    }
    case "pine": {
      const trunk = new PartBuilder("Trunk", "trunkColour");
      const crown = new PartBuilder("Crown", "foliageColour", { vertexColourOnly: true });
      prism(trunk, 0.32, 0.26, 0, 1.4, 6);
      const lit = rgb(A.leafLight), shade = rgb(A.leaf);
      const tiers: [number, number, number][] = [[1.9, 1.0, 3.2], [1.5, 2.3, 4.4], [1.05, 3.5, 5.6]];
      for (const [r, y0, y1] of tiers) {
        crown.setColour(shade);
        coneTwoTone(crown, r, y0, y1, 7, lit, shade);
      }
      return meshData([trunk, crown]);
    }
    case "round": {
      const trunk = new PartBuilder("Trunk", "trunkColour");
      const crown = new PartBuilder("Crown", "foliageColour", { vertexColourOnly: true });
      prism(trunk, 0.34, 0.28, 0, 1.7, 6);
      const lit = rgb(blossom ? A.leafBlossom : A.leafLight);
      const shade = blossom ? ([0.86, 0.5, 0.64] as const) : rgb(A.leaf);
      icosphere(crown, [0, 3.0, 0], [1.75, 1.5, 1.75], { lit, shade, dir: [0.55, 0.6, 0.3] });
      return meshData([trunk, crown]);
    }
    case "diamond": {
      const trunk = new PartBuilder("Trunk", "trunkColour");
      const crown = new PartBuilder("Crown", "foliageColour", { vertexColourOnly: true });
      prism(trunk, 0.3, 0.24, 0, 1.6, 6);
      octahedron(crown, [0, 3.2, 0], [1.4, 1.9, 1.4], { top: rgb(A.leafAutumn), bottom: [0.78, 0.42, 0.2] });
      return meshData([trunk, crown]);
    }
    case "rock": {
      const rock = new PartBuilder("Rock", "baseColour", { facetJitter: 0.08 });
      icosphere(rock, [0, 0.45, 0], [1.0, 0.7, 0.85]);
      return meshData([rock]);
    }
    case "spawn": {
      const pad = new PartBuilder("Spawn pad", "baseColour");
      const rim = new PartBuilder("Rim", "accentColour", { finish: "glowing" });
      lathe(pad, [[0, 0], [2.0, 0], [2.0, 0.25], [0, 0.25]], 6, 0);
      lathe(rim, [[1.6, 0.25], [1.9, 0.25], [1.9, 0.32], [1.6, 0.32]], 6, 0);
      return meshData([pad, rim]);
    }
    case "flag": {
      const pole = new PartBuilder("Pole", "trimColour");
      const cloth = new PartBuilder("Flag", "accentColour");
      box(pole, [-0.04, 0, -0.04], [0.04, 1.2, 0.04]);
      cloth.tri([0, 1.2, 0.02], [0, 0.85, 0.02], [0.55, 1.03, 0.02]).tri([0, 1.2, -0.02], [0.55, 1.03, -0.02], [0, 0.85, -0.02]);
      return meshData([pole, cloth]);
    }
    case "gem": {
      const gem = new PartBuilder("Gem", "baseColour", { finish: "shiny" });
      octahedron(gem, [0, 0.5, 0], [0.3, 0.45, 0.3]);
      return meshData([gem]);
    }
    case "lantern": {
      const post = new PartBuilder("Post", "trimColour");
      const glow = new PartBuilder("Light", "glowColour", { finish: "glowing" });
      prism(post, 0.1, 0.08, 0, 2.0, 6);
      box(post, [-0.25, 2.0, -0.25], [0.25, 2.08, 0.25]);
      box(glow, [-0.18, 2.08, -0.18], [0.18, 2.45, 0.18]);
      cone(post, 0.32, 2.45, 2.75, 4, 45);
      return meshData([post, glow]);
    }
    case "statue": {
      const stone = new PartBuilder("Plinth", "wallColour", { vertexColourOnly: true });
      stone.setColour(rgb(A.stone));
      box(stone, [-0.8, 0, -0.8], [0.8, 0.6, 0.8]);
      stone.setColour(rgb(A.treasure));
      octahedron(stone, [0, 1.5, 0], [0.5, 0.9, 0.5]);
      return meshData([stone]);
    }
    default: {
      const block = new PartBuilder("Block", "baseColour");
      box(block, [-0.5, 0, -0.5], [0.5, 1, 0.5]);
      return meshData([block]);
    }
  }
}

function coneTwoTone(b: PartBuilder, r: number, y0: number, y1: number, sides: number, lit: readonly [number, number, number], shade: readonly [number, number, number]): void {
  for (let s = 0; s < sides; s++) {
    const a0 = (s / sides) * Math.PI * 2;
    const a1 = ((s + 1) / sides) * Math.PI * 2;
    const p0: V3 = [Math.sin(a0) * r, y0, Math.cos(a0) * r];
    const p1: V3 = [Math.sin(a1) * r, y0, Math.cos(a1) * r];
    const mid = (a0 + a1) / 2;
    const facing = Math.sin(mid) * 0.55 + Math.cos(mid) * 0.3;
    b.tri(p0, p1, [0, y1, 0], facing > 0 ? lit : shade);
    b.tri([0, y0, 0], p1, p0, shade);
  }
}

/** Glyph polygon helper re-exported for avatar backs. */
export { extrudePolygon, partsBounds };

function cloneData(d: MeshData): MeshData {
  return {
    parts: d.parts.map((p) => ({
      ...p,
      positions: new Float32Array(p.positions),
      ...(p.normals ? { normals: new Float32Array(p.normals) } : {}),
      ...(p.colors ? { colors: new Uint8Array(p.colors) } : {}),
    })),
    bounds: { min: [...d.bounds.min], max: [...d.bounds.max] },
  };
}

export class PlaceholderMeshProvider implements MeshProvider {
  private readonly cache = new Map<string, MeshData>();
  private readonly glbCache = new Map<string, ArrayBuffer>();

  keyFor(req: MeshRequest): string {
    const kind = placeholderKind(req);
    const b = req.bounds;
    const glb = req.tags.includes("glb") ? ":glb" : "";
    const blossom = req.tags.includes("blossom") || req.name.toLowerCase().includes("blossom") ? ":blossom" : "";
    return `ph:${kind}${blossom}${glb}:${b.min.join(",")}:${b.max.join(",")}`;
  }

  async resolve(req: MeshRequest): Promise<ResolvedMesh> {
    const key = this.keyFor(req);
    const kind = placeholderKind(req);
    const blossom = key.includes(":blossom");
    let data = this.cache.get(key);
    if (!data) {
      data = cloneData(buildPlaceholder(kind, blossom));
      const fit = fitTransform(data.bounds, req.bounds, kind === "pine" || kind === "round" || kind === "diamond" || kind === "rock");
      for (const p of data.parts) transformPart(p, fit);
      data.bounds = partsBounds(data.parts);
      this.cache.set(key, data);
    }
    if (req.tags.includes("glb")) {
      let bytes = this.glbCache.get(key);
      if (!bytes) {
        // Bake slot colours into vertex colours so the GLB carries its look (glTF has no slots).
        bytes = encodeGlb(bakeForGlb(data, req));
        this.glbCache.set(key, bytes);
      }
      return { kind: "glb", cacheKey: key, bytes: bytes.slice(0) };
    }
    return { kind: "mesh", cacheKey: key, data };
  }
}

function bakeForGlb(data: MeshData, req: MeshRequest): MeshData {
  const out = cloneData(data);
  for (const p of out.parts) {
    if (p.vertexColourOnly || !p.colors) continue;
    const slot = (req.material as unknown as Record<string, string | undefined>)[p.slot] ?? req.material.baseColour;
    const c = hexToRgb(slot);
    for (let i = 0; i < p.colors.length; i += 4) {
      p.colors[i] = Math.round((p.colors[i] as number) * c[0]);
      p.colors[i + 1] = Math.round((p.colors[i + 1] as number) * c[1]);
      p.colors[i + 2] = Math.round((p.colors[i + 2] as number) * c[2]);
    }
    p.vertexColourOnly = true;
  }
  return out;
}
