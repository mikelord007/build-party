/**
 * World overlays in the UI language (spec 10.7): ground flag markers with a ring, pointing markers
 * (dotted ray + ring), translucent work-area / painted polygons draped on the terrain, and the
 * in-progress paint stroke. Lines use the immediate layer; fills are small draped meshes.
 */
import { type Heightfield, heightAt, isInsideTerrain, pointInPolygon } from "@buildparty/simulation";
import { pc, Resources, createMesh, colour } from "./pc";
import type { Vec3 } from "./sources";

export interface FlagMarker {
  id: string;
  position: Vec3;
  colour: string;
}

export interface PointerMarker {
  id: string;
  from: Vec3;
  to: Vec3;
  colour: string;
}

export interface AreaOverlay {
  id: string;
  polygon: readonly (readonly [number, number])[];
  colour: string;
  style: "work" | "paint";
  /** Dashed border (proposals / ghost areas). */
  dashed?: boolean;
}

function ground(hf: Heightfield | null, x: number, z: number, fallback = 0): number {
  return hf && isInsideTerrain(hf, x, z) ? heightAt(hf, x, z) : fallback;
}

export class Overlays {
  readonly root: pc.Entity;
  private flags = new Map<string, { marker: FlagMarker; entity: pc.Entity }>();
  private pointers: PointerMarker[] = [];
  private areas = new Map<string, { area: AreaOverlay; entity: pc.Entity | null; mesh: pc.Mesh | null; border: Vec3[] }>();
  private stroke: Vec3[] = [];
  private readonly flagMeshes: { pole: pc.Mesh; cloth: pc.Mesh; ring: pc.Mesh };
  private hf: Heightfield | null = null;

  constructor(
    private readonly app: pc.AppBase,
    private readonly res: Resources,
  ) {
    this.root = new pc.Entity("overlays");
    app.root.addChild(this.root);
    const d = app.graphicsDevice;
    const pole: number[] = [];
    const sides = 6, r = 0.035, h = 1.6;
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * Math.PI * 2, a1 = ((i + 1) / sides) * Math.PI * 2;
      const p = (a: number, y: number) => [Math.sin(a) * r, y, Math.cos(a) * r];
      pole.push(...p(a0, 0), ...p(a1, 0), ...p(a1, h), ...p(a0, 0), ...p(a1, h), ...p(a0, h));
    }
    const cloth = [0, h, 0, 0, h - 0.42, 0, 0.62, h - 0.21, 0];
    const ring: number[] = [];
    for (let i = 0; i < 28; i++) {
      const a0 = (i / 28) * Math.PI * 2, a1 = ((i + 1) / 28) * Math.PI * 2;
      const p = (a: number, rr: number) => [Math.sin(a) * rr, 0, Math.cos(a) * rr];
      ring.push(...p(a0, 0.62), ...p(a1, 0.62), ...p(a1, 0.78), ...p(a0, 0.62), ...p(a1, 0.78), ...p(a0, 0.78));
    }
    this.flagMeshes = {
      pole: res.track(createMesh(d, { positions: new Float32Array(pole) })),
      cloth: res.track(createMesh(d, { positions: new Float32Array(cloth) })),
      ring: res.track(createMesh(d, { positions: new Float32Array(ring) })),
    };
  }

  setHeightfield(hf: Heightfield | null): void {
    this.hf = hf;
    for (const f of this.flags.values()) this.placeFlag(f.entity, f.marker);
    for (const a of [...this.areas.values()]) this.setArea(a.area);
  }

  // -------------------------------------------------------------------------- flags

  setFlags(markers: readonly FlagMarker[]): void {
    const keep = new Set(markers.map((m) => m.id));
    for (const [id, f] of this.flags) {
      if (!keep.has(id)) {
        f.entity.destroy();
        this.flags.delete(id);
      }
    }
    for (const m of markers) {
      const existing = this.flags.get(m.id);
      if (existing && existing.marker.colour === m.colour) {
        existing.marker = m;
        this.placeFlag(existing.entity, m);
        continue;
      }
      existing?.entity.destroy();
      const e = new pc.Entity(`flag:${m.id}`);
      const clothMat = this.res.material({ colour: m.colour, cull: "none", variant: "flag" });
      const poleMat = this.res.material({ colour: "#FFF6E9", variant: "flag-pole" });
      const ringMat = this.res.material({ unlit: true, colour: m.colour, opacity: 0.75, cull: "none", depthWrite: false, variant: "flag-ring" });
      e.addComponent("render", {
        meshInstances: [new pc.MeshInstance(this.flagMeshes.pole, poleMat), new pc.MeshInstance(this.flagMeshes.cloth, clothMat)],
        castShadows: true,
        receiveShadows: false,
      });
      const ring = new pc.Entity("flag-ring");
      ring.addComponent("render", { meshInstances: [new pc.MeshInstance(this.flagMeshes.ring, ringMat)], castShadows: false, receiveShadows: false });
      e.addChild(ring);
      this.root.addChild(e);
      this.flags.set(m.id, { marker: m, entity: e });
      this.placeFlag(e, m);
    }
  }

  private placeFlag(e: pc.Entity, m: FlagMarker): void {
    e.setPosition(m.position[0], m.position[1] + 0.02, m.position[2]);
  }

  get flagCount(): number {
    return this.flags.size;
  }

  // -------------------------------------------------------------------------- pointers

  setPointers(list: readonly PointerMarker[]): void {
    this.pointers = [...list];
  }

  // -------------------------------------------------------------------------- areas

  setAreas(list: readonly AreaOverlay[]): void {
    const keep = new Set(list.map((a) => a.id));
    for (const [id, a] of this.areas) {
      if (!keep.has(id)) {
        a.entity?.destroy();
        if (a.mesh) this.res.release(a.mesh);
        this.areas.delete(id);
      }
    }
    for (const a of list) {
      const ex = this.areas.get(a.id);
      if (ex && ex.area === a) continue;
      this.setArea(a);
    }
  }

  private setArea(a: AreaOverlay): void {
    const ex = this.areas.get(a.id);
    if (ex) {
      ex.entity?.destroy();
      if (ex.mesh) this.res.release(ex.mesh);
    }
    const poly = a.polygon.map((p) => [p[0], p[1]] as [number, number]);
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const [x, z] of poly) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    const area = (maxX - minX) * (maxZ - minZ);
    const cell = Math.max(0.75, Math.sqrt(area / 3000));
    const pos: number[] = [];
    for (let z = minZ; z < maxZ; z += cell) {
      for (let x = minX; x < maxX; x += cell) {
        if (!pointInPolygon([x + cell / 2, z + cell / 2], poly)) continue;
        const y = (px: number, pz: number) => ground(this.hf, px, pz) + 0.08;
        const a0: Vec3 = [x, y(x, z), z], b0: Vec3 = [x + cell, y(x + cell, z), z], c0: Vec3 = [x + cell, y(x + cell, z + cell), z + cell], d0: Vec3 = [x, y(x, z + cell), z + cell];
        pos.push(...a0, ...d0, ...c0, ...a0, ...c0, ...b0);
      }
    }
    let entity: pc.Entity | null = null;
    let mesh: pc.Mesh | null = null;
    if (pos.length > 0) {
      mesh = this.res.track(createMesh(this.app.graphicsDevice, { positions: new Float32Array(pos) }));
      const mat = this.res.material({ unlit: true, colour: a.colour, opacity: a.style === "paint" ? 0.3 : 0.2, depthWrite: false, cull: "none", variant: "area" });
      entity = new pc.Entity(`area:${a.id}`);
      entity.addComponent("render", { meshInstances: [new pc.MeshInstance(mesh, mat)], castShadows: false, receiveShadows: false });
      this.root.addChild(entity);
    }
    const border: Vec3[] = [];
    for (let i = 0; i < poly.length; i++) {
      const p0 = poly[i] as [number, number], p1 = poly[(i + 1) % poly.length] as [number, number];
      const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      const steps = Math.max(1, Math.ceil(len / 1));
      for (let s = 0; s < steps; s++) {
        const x = p0[0] + ((p1[0] - p0[0]) * s) / steps, z = p0[1] + ((p1[1] - p0[1]) * s) / steps;
        border.push([x, ground(this.hf, x, z) + 0.12, z]);
      }
    }
    this.areas.set(a.id, { area: a, entity, mesh, border });
  }

  get areaCount(): number {
    return this.areas.size;
  }

  setStroke(points: readonly Vec3[]): void {
    this.stroke = [...points];
  }

  // -------------------------------------------------------------------------- per frame

  update(timeSec: number, motionScale: number): void {
    const lines: pc.Vec3[] = [];
    const colours: pc.Color[] = [];
    const seg = (a: Vec3, b: Vec3, c: pc.Color) => {
      lines.push(new pc.Vec3(a[0], a[1], a[2]), new pc.Vec3(b[0], b[1], b[2]));
      colours.push(c, c);
    };
    // Flags: gentle ring pulse.
    for (const f of this.flags.values()) {
      const ring = f.entity.children[0] as pc.Entity | undefined;
      const s = motionScale > 0 ? 1 + 0.06 * Math.sin(timeSec * 3) : 1;
      ring?.setLocalScale(s, 1, s);
    }
    // Pointers: dotted ray + ring at the target.
    for (const p of this.pointers) {
      const c = colour(p.colour);
      const d = [p.to[0] - p.from[0], p.to[1] - p.from[1], p.to[2] - p.from[2]];
      const len = Math.hypot(d[0] as number, d[1] as number, d[2] as number);
      const n = Math.min(80, Math.floor(len / 0.6));
      const off = motionScale > 0 ? (timeSec * 1.5) % 1 : 0;
      for (let i = 0; i < n; i++) {
        const t0 = (i + off) / n, t1 = Math.min(1, (i + off + 0.5) / n);
        seg([p.from[0] + (d[0] as number) * t0, p.from[1] + (d[1] as number) * t0, p.from[2] + (d[2] as number) * t0], [p.from[0] + (d[0] as number) * t1, p.from[1] + (d[1] as number) * t1, p.from[2] + (d[2] as number) * t1], c);
      }
      const r = 0.6 + (motionScale > 0 ? 0.1 * Math.sin(timeSec * 4) : 0);
      for (let i = 0; i < 20; i++) {
        const a0 = (i / 20) * Math.PI * 2, a1 = ((i + 1) / 20) * Math.PI * 2;
        seg([p.to[0] + Math.sin(a0) * r, p.to[1] + 0.06, p.to[2] + Math.cos(a0) * r], [p.to[0] + Math.sin(a1) * r, p.to[1] + 0.06, p.to[2] + Math.cos(a1) * r], c);
      }
    }
    // Area borders (dashed for proposals).
    for (const a of this.areas.values()) {
      const c = colour(a.area.colour);
      const b = a.border;
      for (let i = 0; i < b.length; i++) {
        if (a.area.dashed && i % 2 === 1) continue;
        seg(b[i] as Vec3, b[(i + 1) % b.length] as Vec3, c);
      }
    }
    // Paint stroke in progress.
    if (this.stroke.length > 1) {
      const c = colour("#FFF6E9");
      for (let i = 0; i < this.stroke.length - 1; i++) seg(this.stroke[i] as Vec3, this.stroke[i + 1] as Vec3, c);
    }
    if (lines.length > 0) this.app.drawLines(lines, colours, true);
  }

  dispose(): void {
    for (const f of this.flags.values()) f.entity.destroy();
    for (const a of this.areas.values()) {
      a.entity?.destroy();
      if (a.mesh) this.res.release(a.mesh);
    }
    this.flags.clear();
    this.areas.clear();
    this.root.destroy();
  }
}
