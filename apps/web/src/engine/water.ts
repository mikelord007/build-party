/**
 * Stylised low-poly water (spec 10.3): a vertex-animated flat-shaded grid (amplitude 0.08 m,
 * wavelength 6 m, period 4 s; still under reduced motion), translucent (0.82), coloured shallow to
 * deep over 3 m of depth, a hard foam strip along the shoreline that breathes in width, and a
 * column of flat glint bars under the sun. The lake is a second body; when frozen it switches to
 * the shiny ice look with crack lines.
 */
import { type Heightfield, heightAt, isInsideTerrain } from "@buildparty/simulation";
import { pc, Resources, createMesh } from "./pc";
import { type Rig, hexToRgb, mixRgb } from "./palette";
import { sunDirection } from "./sky";

const AMP = 0.08;
const WAVELENGTH = 6;
const PERIOD = 4;

export interface WaterBodyOptions {
  name: string;
  level: number;
  centre: [number, number];
  halfExtent: number;
  spacing: number;
  /** Only keep quads within this radius of the centre (lake disc). */
  radius?: number;
  /** Skip quads where the ground is well above the water (hidden anyway). */
  cullDryAbove?: number;
  /** Extra regions to drop (e.g. the lake basin inside the sea grid). */
  exclude?: { centre: [number, number]; radius: number }[];
  hasGlints?: boolean;
}

function terrainHeight(hf: Heightfield, x: number, z: number): number {
  return isInsideTerrain(hf, x, z) ? heightAt(hf, x, z) : hf.seaLevel - 14;
}

/** Shoreline segments where the heightfield crosses `level` (marching squares on the height grid). */
export function shorelineSegments(hf: Heightfield, level: number, bounds?: { centre: [number, number]; radius: number }): [number, number, number, number][] {
  const n = hf.resolution;
  const c = hf.size / (n - 1);
  const segs: [number, number, number, number][] = [];
  const H = (i: number, j: number) => (hf.heights[j * n + i] as number) - level;
  for (let j = 0; j < n - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const x0 = -hf.size / 2 + i * c;
      const z0 = -hf.size / 2 + j * c;
      if (bounds) {
        const dx = x0 - bounds.centre[0], dz = z0 - bounds.centre[1];
        if (dx * dx + dz * dz > bounds.radius * bounds.radius) continue;
      }
      const v = [H(i, j), H(i + 1, j), H(i + 1, j + 1), H(i, j + 1)];
      const corners: [number, number][] = [[x0, z0], [x0 + c, z0], [x0 + c, z0 + c], [x0, z0 + c]];
      const pts: [number, number][] = [];
      for (let e = 0; e < 4; e++) {
        const a = v[e] as number, b = v[(e + 1) % 4] as number;
        if ((a < 0) !== (b < 0)) {
          const t = a / (a - b);
          const pa = corners[e] as [number, number], pb = corners[(e + 1) % 4] as [number, number];
          pts.push([pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t]);
        }
      }
      if (pts.length === 2) segs.push([pts[0]![0], pts[0]![1], pts[1]![0], pts[1]![1]]);
      else if (pts.length === 4) {
        segs.push([pts[0]![0], pts[0]![1], pts[1]![0], pts[1]![1]]);
        segs.push([pts[2]![0], pts[2]![1], pts[3]![0], pts[3]![1]]);
      }
    }
  }
  return segs;
}

export class WaterBody {
  readonly entity: pc.Entity;
  private readonly mesh: pc.Mesh;
  private readonly positions: Float32Array;
  private readonly base: Float32Array;
  private readonly depths: Float32Array;
  private readonly colors: Uint8Array;
  private readonly waterMat: pc.StandardMaterial;
  private readonly iceMat: pc.StandardMaterial;
  private readonly meshInstance: pc.MeshInstance;
  private readonly foamMesh: pc.Mesh | null = null;
  private readonly foamSegs: Float32Array;
  private readonly foamNormals: Float32Array;
  private readonly foamPositions: Float32Array;
  private readonly foamMat: pc.StandardMaterial;
  private readonly foamEntity: pc.Entity;
  private readonly cracks: pc.Entity;
  private frozen = false;
  private rig: Rig | null = null;

  constructor(
    private readonly app: pc.AppBase,
    private readonly res: Resources,
    private readonly hf: Heightfield,
    readonly opts: WaterBodyOptions,
  ) {
    const device = app.graphicsDevice;
    const { centre, halfExtent, spacing, level } = opts;
    const cells = Math.max(2, Math.round((halfExtent * 2) / spacing));
    const verts = cells + 1;
    this.positions = new Float32Array(verts * verts * 3);
    this.depths = new Float32Array(verts * verts);
    for (let j = 0; j < verts; j++) {
      for (let i = 0; i < verts; i++) {
        const k = j * verts + i;
        const x = centre[0] - halfExtent + i * spacing;
        const z = centre[1] - halfExtent + j * spacing;
        this.positions[k * 3] = x;
        this.positions[k * 3 + 1] = level;
        this.positions[k * 3 + 2] = z;
        this.depths[k] = level - terrainHeight(hf, x, z);
      }
    }
    this.base = new Float32Array(this.positions);
    const idx: number[] = [];
    for (let j = 0; j < cells; j++) {
      for (let i = 0; i < cells; i++) {
        const a = j * verts + i, b = a + 1, c = a + verts + 1, d = a + verts;
        const cx = (this.positions[a * 3] as number) + spacing / 2;
        const cz = (this.positions[a * 3 + 2] as number) + spacing / 2;
        if (opts.radius !== undefined) {
          const dx = cx - centre[0], dz = cz - centre[1];
          if (dx * dx + dz * dz > opts.radius * opts.radius) continue;
        }
        if (opts.exclude?.some((e) => (cx - e.centre[0]) ** 2 + (cz - e.centre[1]) ** 2 < e.radius * e.radius)) continue;
        if (opts.cullDryAbove !== undefined) {
          const dry = [a, b, c, d].every((v) => (this.depths[v] as number) < -opts.cullDryAbove!);
          if (dry) continue;
        }
        if ((i + j) % 2 === 0) idx.push(a, d, c, a, c, b);
        else idx.push(a, d, b, b, d, c);
      }
    }
    this.colors = new Uint8Array(verts * verts * 4);
    const indices = verts * verts > 65535 ? new Uint32Array(idx) : new Uint16Array(idx);
    this.mesh = res.track(createMesh(device, { positions: this.positions, colors: this.colors, indices }));
    this.waterMat = res.material({ vertexColour: true, finish: "shiny", opacity: 0.82, flat: true, depthWrite: false, variant: `water-${opts.name}` });
    this.iceMat = res.material({ vertexColour: true, finish: "shiny", flat: true, colour: "#FFFFFF", variant: `ice-${opts.name}` });
    this.meshInstance = new pc.MeshInstance(this.mesh, this.waterMat);
    this.entity = new pc.Entity(`water-${opts.name}`);
    this.entity.addComponent("render", { meshInstances: [this.meshInstance], castShadows: false, receiveShadows: true });
    app.root.addChild(this.entity);

    // Foam strip along the shoreline.
    const segs = shorelineSegments(hf, level, opts.radius !== undefined ? { centre, radius: opts.radius * 1.05 } : undefined);
    this.foamSegs = new Float32Array(segs.length * 4);
    this.foamNormals = new Float32Array(segs.length * 2);
    segs.forEach((s, i) => {
      this.foamSegs.set(s, i * 4);
      // Normal pointing towards the water side (lower ground).
      let nx = -(s[3] - s[1]), nz = s[2] - s[0];
      const l = Math.hypot(nx, nz) || 1;
      nx /= l;
      nz /= l;
      const mx = (s[0] + s[2]) / 2, mz = (s[1] + s[3]) / 2;
      if (terrainHeight(hf, mx + nx * 0.6, mz + nz * 0.6) > terrainHeight(hf, mx - nx * 0.6, mz - nz * 0.6)) {
        nx = -nx;
        nz = -nz;
      }
      this.foamNormals[i * 2] = nx;
      this.foamNormals[i * 2 + 1] = nz;
    });
    this.foamPositions = new Float32Array(segs.length * 6 * 3);
    this.foamMat = res.material({ unlit: true, colour: "#FFE9D0", depthWrite: false, blend: "normal", opacity: 0.95, cull: "none", variant: `foam-${opts.name}` });
    this.foamEntity = new pc.Entity(`foam-${opts.name}`);
    if (segs.length > 0) {
      this.writeFoam(0.4);
      this.foamMesh = res.track(createMesh(device, { positions: this.foamPositions }));
      this.foamEntity.addComponent("render", { meshInstances: [new pc.MeshInstance(this.foamMesh, this.foamMat)], castShadows: false, receiveShadows: false });
    }
    app.root.addChild(this.foamEntity);

    // Ice cracks: thin dark slivers, shown only when frozen.
    this.cracks = new pc.Entity(`cracks-${opts.name}`);
    if (opts.radius !== undefined) {
      const crackPos: number[] = [];
      let seed = 99;
      const rnd = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
      };
      const area = Math.PI * opts.radius * opts.radius;
      const count = Math.min(60, Math.round((area / 10) * 0.4));
      for (let k = 0; k < count; k++) {
        const r = Math.sqrt(rnd()) * opts.radius * 0.85;
        const a = rnd() * Math.PI * 2;
        let x = centre[0] + Math.cos(a) * r, z = centre[1] + Math.sin(a) * r;
        if (level - terrainHeight(hf, x, z) < 0.3) continue;
        let dir = rnd() * Math.PI * 2;
        for (let s = 0; s < 3; s++) {
          const len = 1 + rnd() * 2.2;
          const nx2 = x + Math.cos(dir) * len, nz2 = z + Math.sin(dir) * len;
          const px = -Math.sin(dir) * 0.04, pz = Math.cos(dir) * 0.04;
          const y = level + 0.012;
          crackPos.push(x - px, y, z - pz, nx2 - px, y, nz2 - pz, nx2 + px, y, nz2 + pz, x - px, y, z - pz, nx2 + px, y, nz2 + pz, x + px, y, z + pz);
          x = nx2;
          z = nz2;
          dir += (rnd() - 0.5) * 1.2;
        }
      }
      if (crackPos.length > 0) {
        const crackMesh = res.track(createMesh(device, { positions: new Float32Array(crackPos) }));
        const crackMat = res.material({ unlit: true, colour: "#FFFFFF", cull: "none", variant: "cracks", opacity: 0.85, blend: "normal" });
        this.cracks.addComponent("render", { meshInstances: [new pc.MeshInstance(crackMesh, crackMat)], castShadows: false, receiveShadows: false });
      }
      this.cracks.enabled = false;
    }
    app.root.addChild(this.cracks);
  }

  private writeFoam(width: number): void {
    const level = this.opts.level + 0.025;
    const s = this.foamSegs;
    const nrm = this.foamNormals;
    const out = this.foamPositions;
    const count = s.length / 4;
    for (let i = 0; i < count; i++) {
      const x0 = s[i * 4] as number, z0 = s[i * 4 + 1] as number, x1 = s[i * 4 + 2] as number, z1 = s[i * 4 + 3] as number;
      const nx = (nrm[i * 2] as number) * width, nz = (nrm[i * 2 + 1] as number) * width;
      // Extend slightly along the segment so neighbouring quads overlap without gaps.
      const ex = (x1 - x0) * 0.08, ez = (z1 - z0) * 0.08;
      const ax = x0 - ex, az = z0 - ez, bx = x1 + ex, bz = z1 + ez;
      const o = i * 18;
      const q = [ax, level, az, bx, level, bz, bx + nx, level, bz + nz, ax, level, az, bx + nx, level, bz + nz, ax + nx, level, az + nz];
      for (let k = 0; k < 18; k++) out[o + k] = q[k] as number;
    }
  }

  setRig(rig: Rig, freezeIce: string): void {
    this.rig = rig;
    const shallow = hexToRgb(rig.waterShallow);
    const deep = hexToRgb(rig.waterDeep);
    const ice = hexToRgb(freezeIce);
    const n = this.depths.length;
    for (let k = 0; k < n; k++) {
      const d = this.depths[k] as number;
      const t = Math.max(0, Math.min(1, d / 3));
      let c = mixRgb(shallow, deep, t * t * (3 - 2 * t));
      if (this.frozen) c = mixRgb(ice, [ice[0] * 0.86, ice[1] * 0.9, ice[2] * 0.95], t);
      this.colors[k * 4] = Math.round(c[0] * 255);
      this.colors[k * 4 + 1] = Math.round(c[1] * 255);
      this.colors[k * 4 + 2] = Math.round(c[2] * 255);
      this.colors[k * 4 + 3] = 255;
    }
    this.mesh.setColors32(this.colors);
    this.mesh.update(pc.PRIMITIVE_TRIANGLES, false);
    const foam = hexToRgb(rig.waterFoam);
    this.foamMat.emissive = new pc.Color(foam[0], foam[1], foam[2]);
    this.foamMat.update();
  }

  setFrozen(frozen: boolean, iceColour: string): void {
    if (frozen === this.frozen) return;
    this.frozen = frozen;
    this.meshInstance.material = frozen ? this.iceMat : this.waterMat;
    this.foamEntity.enabled = !frozen;
    this.cracks.enabled = frozen;
    if (this.rig) this.setRig(this.rig, iceColour);
  }

  update(timeSec: number, motionScale: number): void {
    const amp = AMP * motionScale * (this.frozen ? 0 : 1);
    if (amp <= 0 && this.lastAmp === 0) return;
    this.lastAmp = amp;
    const k = (Math.PI * 2) / WAVELENGTH;
    const w = (Math.PI * 2) / PERIOD;
    const p = this.positions;
    const b = this.base;
    const n = p.length / 3;
    for (let i = 0; i < n; i++) {
      const x = b[i * 3] as number, z = b[i * 3 + 2] as number;
      p[i * 3 + 1] = (b[i * 3 + 1] as number) + amp * (Math.sin(k * (x * 0.8 + z * 0.6) - w * timeSec) * 0.7 + Math.sin(k * 0.7 * (z * 0.9 - x * 0.4) - w * 0.8 * timeSec + 1.3) * 0.3);
    }
    this.mesh.setPositions(p);
    this.mesh.update(pc.PRIMITIVE_TRIANGLES, false);
    if (this.foamMesh && motionScale > 0 && !this.frozen) {
      this.writeFoam(0.4 + 0.12 * Math.sin(timeSec * 1.3));
      this.foamMesh.setPositions(this.foamPositions);
      this.foamMesh.update(pc.PRIMITIVE_TRIANGLES, false);
    }
  }

  private lastAmp = -1;

  get frozenState(): boolean {
    return this.frozen;
  }
}

/** Big static ocean frame around the animated grid, plus a dark seabed far below. */
export class OuterOcean {
  readonly entity: pc.Entity;
  private readonly mesh: pc.Mesh;
  private readonly colors: Uint8Array;
  private readonly seabedMat: pc.StandardMaterial;

  constructor(app: pc.AppBase, res: Resources, level: number, inner: number, outer: number) {
    const L = level - 0.01;
    const pos: number[] = [];
    const rect = (x0: number, z0: number, x1: number, z1: number) => {
      pos.push(x0, L, z0, x0, L, z1, x1, L, z1, x0, L, z0, x1, L, z1, x1, L, z0);
    };
    rect(-outer, -outer, outer, -inner);
    rect(-outer, inner, outer, outer);
    rect(-outer, -inner, -inner, inner);
    rect(inner, -inner, outer, inner);
    this.colors = new Uint8Array((pos.length / 3) * 4);
    this.mesh = res.track(createMesh(app.graphicsDevice, { positions: new Float32Array(pos), colors: this.colors }));
    const mat = res.material({ vertexColour: true, finish: "shiny", opacity: 0.9, depthWrite: false, variant: "ocean" });
    this.entity = new pc.Entity("ocean");
    this.entity.addComponent("render", { meshInstances: [new pc.MeshInstance(this.mesh, mat)], castShadows: false, receiveShadows: false });
    // Seabed below everything (seen through the translucent water).
    const sb = level - 13.5;
    const seabed = res.track(createMesh(app.graphicsDevice, {
      positions: new Float32Array([-outer, sb, -outer, -outer, sb, outer, outer, sb, outer, -outer, sb, -outer, outer, sb, outer, outer, sb, -outer]),
    }));
    this.seabedMat = res.material({ colour: "#2A2050", variant: "seabed" });
    const seabedEntity = new pc.Entity("seabed");
    seabedEntity.addComponent("render", { meshInstances: [new pc.MeshInstance(seabed, this.seabedMat)], castShadows: false, receiveShadows: false });
    this.entity.addChild(seabedEntity);
    app.root.addChild(this.entity);
  }

  setRig(rig: Rig): void {
    const deep = hexToRgb(rig.waterDeep);
    const shallow = hexToRgb(rig.waterShallow);
    const c = mixRgb(deep, shallow, 0.12);
    for (let i = 0; i < this.colors.length; i += 4) {
      this.colors[i] = Math.round(c[0] * 255);
      this.colors[i + 1] = Math.round(c[1] * 255);
      this.colors[i + 2] = Math.round(c[2] * 255);
      this.colors[i + 3] = 255;
    }
    this.mesh.setColors32(this.colors);
    this.mesh.update(pc.PRIMITIVE_TRIANGLES, false);
    const sb = mixRgb(deep, [0.08, 0.05, 0.14], 0.5);
    this.seabedMat.diffuse = new pc.Color(sb[0], sb[1], sb[2]);
    this.seabedMat.update();
  }
}

/** Column of 6 flat glint bars on the water between the camera and the sun. */
export class Glints {
  readonly entity: pc.Entity;
  private readonly bars: pc.Entity[] = [];
  private readonly mat: pc.StandardMaterial;

  constructor(app: pc.AppBase, res: Resources) {
    const quad = res.track(createMesh(app.graphicsDevice, {
      positions: new Float32Array([-0.5, 0, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5, -0.5, 0, -0.5, 0.5, 0, 0.5, 0.5, 0, -0.5]),
    }));
    this.mat = res.material({ unlit: true, colour: "#FFC98A", blend: "additive", opacity: 0.85, depthWrite: false, cull: "none", fog: false, variant: "glint" });
    this.entity = new pc.Entity("glints");
    for (let i = 0; i < 6; i++) {
      const e = new pc.Entity(`glint-${i}`);
      e.addComponent("render", { meshInstances: [new pc.MeshInstance(quad, this.mat)], castShadows: false, receiveShadows: false });
      this.entity.addChild(e);
      this.bars.push(e);
    }
    app.root.addChild(this.entity);
  }

  update(camera: pc.Vec3, rig: Rig, waterLevel: number, timeSec: number, motionScale: number, isWater: (x: number, z: number) => boolean): void {
    const sd = sunDirection(rig.sunElevation, rig.sunAzimuth);
    const visible = rig.sunElevation < 35;
    this.entity.enabled = visible;
    if (!visible) return;
    const g = hexToRgb(rig.waterGlint);
    this.mat.emissive = new pc.Color(g[0], g[1], g[2]);
    this.mat.update();
    const hx = sd[0], hz = sd[2];
    const hl = Math.hypot(hx, hz) || 1;
    const dx = hx / hl, dz = hz / hl;
    const yaw = (Math.atan2(dx, dz) * 180) / Math.PI;
    for (let i = 0; i < this.bars.length; i++) {
      const dist = 70 * Math.pow(1.38, i);
      const x = camera.x + dx * dist;
      const z = camera.z + dz * dist;
      const e = this.bars[i] as pc.Entity;
      if (!isWater(x, z)) {
        e.enabled = false;
        continue;
      }
      e.enabled = true;
      const shimmer = motionScale > 0 ? 1 + 0.15 * Math.sin(timeSec * 2.2 + i * 1.7) : 1;
      e.setLocalPosition(x, waterLevel + 0.06, z);
      e.setLocalEulerAngles(0, yaw, 0);
      e.setLocalScale(dist * 0.32 * shimmer, 1, 0.9 + i * 0.55);
    }
  }
}
