/**
 * Low-poly avatar geometry (spec 10.6): 1.6 m tall including hat, body 1.05 m x 0.75 m in the
 * player's colour with a 15% darker shade side, cream face plate with ink eyes, shape glyph on
 * the back, mitten hands and stubby feet as separate parts so they can animate. Under 600 triangles.
 */
import type { AvatarLook, BodyShape, FaceKind, HatKind, MeshData } from "./sources";
import { PartBuilder, box, cone, icosphere, lathe, meshData, prism, regularPolygon, starPolygon, type Rgb, type V3 } from "./geometry";
import { DEFAULT_PALETTE, hexToRgb, playerColour, type PlayerShape, type WorldPalette } from "./palette";

export const AVATAR = {
  height: 1.6,
  bodyBottom: 0.12,
  bodyTop: 1.17,
  feetHeight: 0.15,
  handOffsetX: 0.5,
  handY: 0.6,
  footOffsetX: 0.17,
  capsuleRadius: 0.38,
} as const;

const CREAM: Rgb = hexToRgb("#FFF0DC");
const INK: Rgb = hexToRgb("#2B1A3F");

type Profile = [number, number][];

function bodyProfile(shape: BodyShape): { profile: Profile; sides: number; phase: number } {
  switch (shape) {
    case "block":
      return {
        profile: [[0, 0.12], [0.46, 0.12], [0.53, 0.2], [0.53, 1.08], [0.46, 1.17], [0, 1.17]],
        sides: 4,
        phase: 45,
      };
    case "cone":
      return {
        profile: [[0, 0.12], [0.42, 0.12], [0.45, 0.22], [0.34, 0.66], [0.22, 0.98], [0.08, 1.16], [0, 1.18]],
        sides: 8,
        phase: 22.5,
      };
    case "orb": {
      const p: Profile = [];
      const cy = 0.75, r = 0.42;
      for (let i = 0; i <= 8; i++) {
        const a = -Math.PI / 2 + (i / 8) * Math.PI;
        p.push([Math.max(0, Math.cos(a) * r), cy + Math.sin(a) * r]);
      }
      p[0] = [0, cy - r];
      p[8] = [0, cy + r];
      return { profile: p, sides: 10, phase: 18 };
    }
    default:
      return {
        profile: [[0, 0.12], [0.24, 0.13], [0.34, 0.22], [0.375, 0.38], [0.375, 0.88], [0.35, 1.03], [0.27, 1.13], [0.13, 1.17], [0, 1.175]],
        sides: 10,
        phase: 18,
      };
  }
}

/** Radius of the body profile at height y (linear between profile points). */
export function bodyRadiusAt(shape: BodyShape, y: number): number {
  const { profile, sides, phase } = bodyProfile(shape);
  for (let i = 0; i < profile.length - 1; i++) {
    const [r0, y0] = profile[i] as [number, number];
    const [r1, y1] = profile[i + 1] as [number, number];
    if (y >= y0 && y <= y1 && y1 > y0) {
      const r = r0 + ((r1 - r0) * (y - y0)) / (y1 - y0);
      // Distance from the axis to a flat facet facing +Z.
      const facetPhase = ((phase % (360 / sides)) + 360) % (360 / sides);
      const half = 180 / sides;
      const offset = Math.abs(facetPhase - half);
      return r * Math.cos((half * Math.PI) / 180) / Math.cos((offset * Math.PI) / 180 || 0);
    }
  }
  return 0.3;
}

function topOf(shape: BodyShape): number {
  return shape === "cone" ? 1.02 : shape === "orb" ? 1.15 : 1.16;
}

function shapePolygon(shape: PlayerShape, s: number): [number, number][] {
  switch (shape) {
    case "circle":
      return regularPolygon(10, s * 0.5);
    case "triangle":
      return regularPolygon(3, s * 0.58);
    case "square":
      return regularPolygon(4, s * 0.6, 45);
    case "diamond":
      return regularPolygon(4, s * 0.6, 90);
    case "star":
      return starPolygon(5, s * 0.6, s * 0.26);
    case "hexagon":
      return regularPolygon(6, s * 0.52);
    case "heart": {
      const pts: [number, number][] = [];
      for (let i = 0; i < 16; i++) {
        const t = (i / 16) * Math.PI * 2;
        const x = 16 * Math.sin(t) ** 3;
        const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
        pts.push([(x / 34) * s, (y / 34) * s]);
      }
      // Parametric heart runs clockwise; reverse for CCW.
      return pts.reverse();
    }
    case "plus":
    default:
      return [];
  }
}

/** Flat polygon plate in the XY plane at depth z, facing +Z (front) or -Z (back). */
function plate(b: PartBuilder, pts: readonly (readonly [number, number])[], z: number, depth: number, facing: 1 | -1, colour: Rgb): void {
  let cx = 0, cy = 0;
  for (const [x, y] of pts) {
    cx += x;
    cy += y;
  }
  cx /= pts.length;
  cy /= pts.length;
  const n = pts.length;
  const zf = z + facing * depth;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i] as readonly [number, number];
    const [x1, y1] = pts[(i + 1) % n] as readonly [number, number];
    if (facing === 1) {
      b.tri([cx, cy, zf], [x0, y0, zf], [x1, y1, zf], colour);
      b.quad([x0, y0, z], [x1, y1, z], [x1, y1, zf], [x0, y0, zf], colour);
    } else {
      b.tri([cx, cy, zf], [x1, y1, zf], [x0, y0, zf], colour);
      b.quad([x1, y1, z], [x0, y0, z], [x0, y0, zf], [x1, y1, zf], colour);
    }
  }
}

function roundedRect(w: number, h: number, r: number, cx: number, cy: number): [number, number][] {
  const pts: [number, number][] = [];
  const corners: [number, number, number][] = [
    [w / 2 - r, h / 2 - r, 0],
    [-w / 2 + r, h / 2 - r, 90],
    [-w / 2 + r, -h / 2 + r, 180],
    [w / 2 - r, -h / 2 + r, 270],
  ];
  for (const [x, y, start] of corners) {
    for (let k = 0; k <= 2; k++) {
      const a = ((start + k * 45) * Math.PI) / 180;
      pts.push([cx + x + Math.cos(a) * r, cy + y + Math.sin(a) * r]);
    }
  }
  return pts;
}

function addFace(b: PartBuilder, shape: BodyShape, face: FaceKind): void {
  const cy = shape === "cone" ? 0.78 : shape === "orb" ? 0.84 : 0.86;
  const w = shape === "cone" ? 0.4 : 0.48;
  const h = 0.3;
  const z = bodyRadiusAt(shape, cy) - 0.035;
  const tilt = shape === "cone" ? 17 : 0;
  b.push({ m: rotX(-tilt), t: [0, cy, z] });
  plate(b, roundedRect(w, h, 0.08, 0, 0), 0, 0.05, 1, CREAM);
  const ez = 0.051;
  const eye = (x: number, r: number) => plate(b, regularPolygon(8, r, 22.5).map(([px, py]) => [px + x, py + 0.02] as [number, number]), ez, 0.012, 1, INK);
  switch (face) {
    case "sleepy":
      for (const x of [-0.1, 0.1]) plate(b, [[x - 0.06, 0.0], [x + 0.06, 0.0], [x + 0.06, 0.025], [x - 0.06, 0.025]], ez, 0.012, 1, INK);
      break;
    case "wide":
      eye(-0.11, 0.065);
      eye(0.11, 0.065);
      for (const x of [-0.09, 0.13]) plate(b, regularPolygon(6, 0.018).map(([px, py]) => [px + x, py + 0.05] as [number, number]), ez + 0.012, 0.006, 1, CREAM);
      break;
    case "visor":
      plate(b, roundedRect(w * 0.8, 0.11, 0.05, 0, 0.01), ez, 0.014, 1, INK);
      plate(b, [[-0.12, 0.03], [-0.04, 0.03], [-0.04, 0.045], [-0.12, 0.045]], ez + 0.014, 0.004, 1, hexToRgb("#6FC3FF"));
      break;
    default:
      eye(-0.1, 0.046);
      eye(0.1, 0.046);
      // Catch-lights keep the eyes readable at a distance and in shade.
      for (const x of [-0.085, 0.115]) plate(b, regularPolygon(6, 0.013).map(([px, py]) => [px + x, py + 0.038] as [number, number]), ez + 0.012, 0.006, 1, CREAM);
  }
  b.pop();
}

function rotX(deg: number): number[] {
  const a = (deg * Math.PI) / 180;
  return [1, 0, 0, 0, Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a)];
}

function addGlyph(b: PartBuilder, shape: BodyShape, glyph: PlayerShape, colour: Rgb): void {
  const cy = 0.62;
  const z = -(bodyRadiusAt(shape, cy) - 0.02);
  const s = 0.3;
  if (glyph === "plus") {
    plate(b, [[-0.05, -0.15], [0.05, -0.15], [0.05, 0.15], [-0.05, 0.15]].map(([x, y]) => [x as number, (y as number) + cy] as [number, number]), z, 0.035, -1, colour);
    plate(b, [[-0.15, -0.05], [0.15, -0.05], [0.15, 0.05], [-0.15, 0.05]].map(([x, y]) => [x as number, (y as number) + cy] as [number, number]), z, 0.036, -1, colour);
    return;
  }
  const pts = shapePolygon(glyph, s).map(([x, y]) => [-x, y + cy] as [number, number]).reverse();
  plate(b, pts, z, 0.035, -1, colour);
}

function addHat(b: PartBuilder, shape: BodyShape, hat: HatKind, palette: WorldPalette, slot: number): void {
  if (hat === "none") return;
  const y = topOf(shape);
  const s = shape === "cone" ? 0.8 : 1;
  const gold = hexToRgb(palette.overlay.gold);
  const cream = hexToRgb(palette.overlay.cream);
  const ink = hexToRgb(palette.overlay.ink);
  b.push({ m: [s, 0, 0, 0, s, 0, 0, 0, s], t: [0, y - 0.02, 0] });
  switch (hat) {
    case "party":
      b.setColour(gold);
      cone(b, 0.17, 0, 0.42, 8);
      b.setColour(cream);
      icosphere(b, [0, 0.45, 0], [0.065, 0.065, 0.065]);
      break;
    case "hard": {
      const yellow = slot === 2 ? cream : hexToRgb(playerColour(palette, 2).colour);
      b.setColour(yellow);
      lathe(b, [[0, 0], [0.3, 0], [0.29, 0.08], [0.22, 0.17], [0.1, 0.21], [0, 0.22]], 8, 22.5);
      lathe(b, [[0.28, 0], [0.4, 0.0], [0.4, 0.04], [0.28, 0.04]], 8, 22.5);
      break;
    }
    case "crown": {
      b.setColour(gold);
      prism(b, 0.24, 0.26, 0, 0.11, 8, 22.5);
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2;
        const x = Math.sin(a) * 0.23, z = Math.cos(a) * 0.23;
        const tx = Math.cos(a) * 0.07, tz = -Math.sin(a) * 0.07;
        b.tri([x - tx, 0.1, z - tz], [x + tx, 0.1, z + tz], [x, 0.26, z]);
        b.tri([x + tx, 0.1, z + tz], [x - tx, 0.1, z - tz], [x, 0.26, z]);
      }
      break;
    }
    case "wizard":
      b.setColour(hexToRgb("#5B40AE"));
      lathe(b, [[0, 0], [0.44, 0], [0.44, 0.03], [0.24, 0.04], [0.12, 0.3], [0, 0.55]], 8, 22.5);
      b.setColour(gold);
      prism(b, 0.245, 0.235, 0.04, 0.1, 8, 22.5);
      break;
    case "bucket":
      b.setColour(hexToRgb("#D9C9A3"));
      lathe(b, [[0, 0.24], [0.2, 0.24], [0.25, 0.04], [0.42, -0.02], [0.42, 0.01], [0.26, 0.06], [0, 0.06]], 8, 22.5);
      break;
    case "antlers": {
      b.setColour(hexToRgb(palette.albedos.woodDark));
      for (const side of [-1, 1]) {
        b.push({ m: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [side * 0.16, 0, 0] });
        box(b, [-0.03, 0, -0.03], [0.03, 0.3, 0.03]);
        box(b, [side > 0 ? 0 : -0.16, 0.22, -0.03], [side > 0 ? 0.16 : 0, 0.27, 0.03]);
        box(b, [side * 0.12 - 0.025, 0.22, -0.025], [side * 0.12 + 0.025, 0.4, 0.025]);
        b.pop();
      }
      break;
    }
    case "headphones": {
      b.setColour(ink);
      const r = shape === "block" ? 0.42 : 0.38;
      for (let i = 0; i < 6; i++) {
        const a0 = (i / 6) * Math.PI, a1 = ((i + 1) / 6) * Math.PI;
        const p = (a: number, z: number): V3 => [Math.cos(a) * r, Math.sin(a) * 0.16 - 0.02, z];
        b.quad(p(a0, 0.04), p(a0, -0.04), p(a1, -0.04), p(a1, 0.04));
        b.quad(p(a0, -0.04), p(a0, 0.04), p(a1, 0.04), p(a1, -0.04));
      }
      b.setColour(hexToRgb(palette.overlay.cream));
      for (const side of [-1, 1]) {
        b.push({ m: [0, -1, 0, 1, 0, 0, 0, 0, 1], t: [side * (r + 0.02), -0.16, 0] });
        prism(b, 0.1, 0.1, -0.06, 0.06, 8);
        b.pop();
      }
      break;
    }
  }
  b.pop();
}

export interface AvatarMeshes {
  /** Body + face + glyph + hat (moves as one). */
  body: MeshData;
  hand: MeshData;
  foot: MeshData;
}

export function avatarMeshKey(look: AvatarLook): string {
  return `${look.body}:${look.face}:${look.hat}:${look.colourSlot}`;
}

/** Build the avatar parts for a look. Vertex colours carry the final colours (no slot tinting). */
export function buildAvatarMeshes(look: AvatarLook, palette: WorldPalette = DEFAULT_PALETTE): AvatarMeshes {
  const pc = playerColour(palette, look.colourSlot);
  const col = hexToRgb(pc.colour);
  const shadeCol: Rgb = [col[0] * 0.85, col[1] * 0.85, col[2] * 0.85];
  const on = hexToRgb(pc.on);

  const body = new PartBuilder("Body", "bodyColour", { vertexColourOnly: true, facetJitter: 0.03 });
  const { profile, sides, phase } = bodyProfile(look.body);
  // Lathe with lit/shade halves: facets facing -X (away from the usual key light) are 15% darker.
  for (let k = 0; k < profile.length - 1; k++) {
    const [r0, y0] = profile[k] as [number, number];
    const [r1, y1] = profile[k + 1] as [number, number];
    for (let s = 0; s < sides; s++) {
      const a0 = ((s / sides) * 360 + phase) * (Math.PI / 180);
      const a1 = (((s + 1) / sides) * 360 + phase) * (Math.PI / 180);
      const mid = (a0 + a1) / 2;
      const c = Math.sin(mid) < -0.2 ? shadeCol : col;
      const a: V3 = [Math.sin(a0) * r0, y0, Math.cos(a0) * r0];
      const bb: V3 = [Math.sin(a1) * r0, y0, Math.cos(a1) * r0];
      const cc: V3 = [Math.sin(a1) * r1, y1, Math.cos(a1) * r1];
      const d: V3 = [Math.sin(a0) * r1, y1, Math.cos(a0) * r1];
      body.tri(a, bb, cc, c);
      body.tri(a, cc, d, c);
    }
  }
  if (look.body === "orb") {
    // Short legs between the feet and the sphere.
    for (const x of [-AVATAR.footOffsetX, AVATAR.footOffsetX]) {
      body.push({ m: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [x, 0, 0] });
      body.setColour(shadeCol);
      prism(body, 0.07, 0.07, 0.1, 0.42, 6);
      body.pop();
    }
  }
  addFace(body, look.body, look.face);
  addGlyph(body, look.body, pc.shape, on);
  addHat(body, look.body, look.hat, palette, look.colourSlot);

  const hand = new PartBuilder("Hand", "bodyColour", { vertexColourOnly: true, facetJitter: 0.03 });
  icosphere(hand, [0, 0, 0], [0.11, 0.12, 0.1], { lit: col, shade: shadeCol, dir: [0.4, 0.8, 0.4] });
  const foot = new PartBuilder("Foot", "bodyColour", { vertexColourOnly: true, facetJitter: 0.03 });
  foot.setColour(shadeCol);
  lathe(foot, [[0, 0], [0.12, 0], [0.12, 0.08], [0.06, 0.14], [0, 0.15]], 6, 30);

  return { body: meshData([body]), hand: meshData([hand]), foot: meshData([foot]) };
}

export function triangleCount(m: MeshData): number {
  let n = 0;
  for (const p of m.parts) n += (p.indices ? p.indices.length : p.positions.length / 3) / 3;
  return n;
}
