/**
 * Move / rotate / scale gizmo (spec 5.1). Screen-constant (~120 px), drawn on its own layer that
 * clears depth so it is always on top and never fogged. Handles are hit-tested in screen space.
 * Axis colours are fixed (X ember, Y mint, Z sky) and the readout always carries a letter or unit.
 * The gizmo only computes transforms; the WorldView turns a finished drag into a `move` proposal.
 */
import type { Transform } from "@buildparty/protocol";
import { pc, Resources, createMesh } from "./pc";
import type { Vec3 } from "./sources";

export type GizmoMode = "move" | "rotate" | "scale";
export type GizmoHandle = "x" | "y" | "z" | "xy" | "xz" | "yz" | "ground" | "ring" | "uniform";

export interface SnapSettings {
  grid: number | null;
  angle: number | null;
  surface: boolean;
}

export const DEFAULT_SNAP: SnapSettings = { grid: 0.5, angle: 15, surface: true };

export const AXIS_COLOURS = { x: "#FF6B4A", y: "#7BE0A0", z: "#5FB8FF" } as const;

const SCREEN_PX = 120;

interface DragState {
  handle: GizmoHandle;
  start: Transform;
  startWorld: Vec3;
  startHit: Vec3 | null;
  startAngle: number;
  startScreenDist: number;
  pivotScreen: [number, number];
}

export interface DragResult {
  /** World-space transform proposal (position, rotation, scale). */
  world: Transform;
  readout: string;
  atLimit: boolean;
}

function quatMul(a: readonly number[], b: readonly number[]): [number, number, number, number] {
  const [ax, ay, az, aw] = a as [number, number, number, number];
  const [bx, by, bz, bw] = b as [number, number, number, number];
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}

export function yawQuat(deg: number): [number, number, number, number] {
  const h = (deg * Math.PI) / 360;
  return [0, Math.sin(h), 0, Math.cos(h)];
}

export function snapValue(v: number, step: number | null): number {
  return step ? Math.round(v / step) * step : v;
}

export class Gizmo {
  readonly root: pc.Entity;
  private readonly groups: Record<GizmoMode, pc.Entity>;
  private readonly handleEntities = new Map<GizmoHandle, pc.Entity>();
  mode: GizmoMode = "move";
  private target: { world: Transform } | null = null;
  private drag: DragState | null = null;
  private hover: GizmoHandle | null = null;
  private size = 1;
  private readonly mats: Record<string, pc.StandardMaterial>;

  constructor(
    app: pc.AppBase,
    private readonly res: Resources,
    layerId: number,
  ) {
    const d = app.graphicsDevice;
    this.root = new pc.Entity("gizmo");
    this.root.enabled = false;
    app.root.addChild(this.root);
    const mat = (c: string, op = 1) => res.material({ unlit: true, colour: c, fog: false, cull: "none", depthTest: true, ...(op < 1 ? { opacity: op, depthWrite: false } : {}), variant: "gizmo" });
    this.mats = {
      x: mat(AXIS_COLOURS.x),
      y: mat(AXIS_COLOURS.y),
      z: mat(AXIS_COLOURS.z),
      cream: mat("#FFF6E9"),
      plane: mat("#FFF6E9", 0.45),
      ground: mat("#FFF6E9", 0.28),
      hot: mat("#FFC94A"),
      warn: mat("#FFB020"),
    };
    const layers = [layerId];
    const add = (parent: pc.Entity, handle: GizmoHandle, mesh: pc.Mesh, material: pc.StandardMaterial, rot: Vec3 = [0, 0, 0], pos: Vec3 = [0, 0, 0]) => {
      const e = new pc.Entity(`gizmo-${handle}`);
      e.addComponent("render", { meshInstances: [new pc.MeshInstance(mesh, material)], castShadows: false, receiveShadows: false, layers });
      e.setLocalEulerAngles(rot[0], rot[1], rot[2]);
      e.setLocalPosition(pos[0], pos[1], pos[2]);
      parent.addChild(e);
      this.handleEntities.set(handle, e);
      (e as unknown as { __base: pc.StandardMaterial }).__base = material;
      return e;
    };
    // Arrow along +Y (rotated for X/Z).
    const arrow = res.track(createMesh(d, { positions: arrowPositions() }));
    const square = res.track(createMesh(d, { positions: squarePositions(0.22) }));
    const disc = res.track(createMesh(d, { positions: annulusPositions(0.0, 0.42, 24) }));
    const ring = res.track(createMesh(d, { positions: annulusPositions(0.86, 0.98, 48) }));
    const cube = res.track(createMesh(d, { positions: cubePositions(0.09) }));
    const move = new pc.Entity("gizmo-move");
    add(move, "x", arrow, this.mats.x!, [0, 0, -90]);
    add(move, "y", arrow, this.mats.y!);
    add(move, "z", arrow, this.mats.z!, [90, 0, 0]);
    add(move, "xy", square, this.mats.plane!, [90, 0, 0], [0.32, 0.32, 0]);
    add(move, "xz", square, this.mats.plane!, [0, 0, 0], [0.32, 0, 0.32]);
    add(move, "yz", square, this.mats.plane!, [0, 0, 90], [0, 0.32, 0.32]);
    add(move, "ground", disc, this.mats.ground!);
    const rotate = new pc.Entity("gizmo-rotate");
    add(rotate, "ring", ring, this.mats.y!);
    const scale = new pc.Entity("gizmo-scale");
    add(scale, "uniform", cube, this.mats.cream!, [0, 0, 0], [0.62, 0.62, 0.62]);
    this.groups = { move, rotate, scale };
    for (const g of Object.values(this.groups)) this.root.addChild(g);
    this.setMode("move");
  }

  setMode(mode: GizmoMode): void {
    this.mode = mode;
    for (const [m, g] of Object.entries(this.groups)) g.enabled = m === mode;
  }

  /** Attach to a world transform (null hides the gizmo). */
  attach(world: Transform | null): void {
    this.target = world ? { world } : null;
    this.root.enabled = world !== null;
    if (!world) this.drag = null;
  }

  get attached(): boolean {
    return this.target !== null;
  }

  get dragging(): boolean {
    return this.drag !== null;
  }

  /** Keep the gizmo ~120 px across. */
  update(camera: pc.CameraComponent, viewportH: number): void {
    if (!this.target) return;
    const p = this.target.world.position;
    this.root.setPosition(p[0], p[1], p[2]);
    const cam = camera.entity.getPosition();
    const dist = Math.max(0.5, Math.hypot(cam.x - p[0], cam.y - p[1], cam.z - p[2]));
    const worldPerPx = (2 * dist * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, viewportH);
    this.size = worldPerPx * SCREEN_PX * 0.5;
    this.root.setLocalScale(this.size, this.size, this.size);
    for (const [h, e] of this.handleEntities) {
      const base = (e as unknown as { __base: pc.StandardMaterial }).__base;
      const mi = e.render?.meshInstances[0];
      if (mi) mi.material = h === this.hover || h === this.drag?.handle ? this.mats.hot! : base;
    }
  }

  /** Screen points of the origin and the move arrows (at 70% length), for tests and tooltips. */
  screenPoints(camera: pc.CameraComponent): { origin: [number, number]; x: [number, number]; y: [number, number]; z: [number, number] } | null {
    if (!this.target) return null;
    const c = this.target.world.position;
    const s = this.size;
    const p = (v: Vec3): [number, number] => {
      const out = camera.worldToScreen(new pc.Vec3(c[0] + v[0] * s, c[1] + v[1] * s, c[2] + v[2] * s), new pc.Vec3());
      return [Math.round(out.x), Math.round(out.y)];
    };
    return { origin: p([0, 0, 0]), x: p([0.7, 0, 0]), y: p([0, 0.7, 0]), z: p([0, 0, 0.7]) };
  }

  /** Which handle is under the cursor, if any. */
  hitTest(x: number, y: number, camera: pc.CameraComponent): GizmoHandle | null {
    if (!this.target) return null;
    const c = this.target.world.position;
    const s = this.size;
    const proj = (v: Vec3): [number, number, number] => {
      const out = camera.worldToScreen(new pc.Vec3(c[0] + v[0] * s, c[1] + v[1] * s, c[2] + v[2] * s), new pc.Vec3());
      return [out.x, out.y, out.z];
    };
    const segDist = (a: [number, number, number], b: [number, number, number]) => {
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const l2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2));
      return Math.hypot(x - (a[0] + dx * t), y - (a[1] + dy * t));
    };
    const o = proj([0, 0, 0]);
    if (o[2] <= 0) return null;
    if (this.mode === "move") {
      const planes: [GizmoHandle, Vec3[]][] = [
        ["xy", [[0.21, 0.21, 0], [0.43, 0.21, 0], [0.43, 0.43, 0], [0.21, 0.43, 0]]],
        ["xz", [[0.21, 0, 0.21], [0.43, 0, 0.21], [0.43, 0, 0.43], [0.21, 0, 0.43]]],
        ["yz", [[0, 0.21, 0.21], [0, 0.43, 0.21], [0, 0.43, 0.43], [0, 0.21, 0.43]]],
      ];
      for (const [h, quad] of planes) {
        const pts = quad.map(proj);
        if (pointInQuad(x, y, pts)) return h;
      }
      const axes: [GizmoHandle, Vec3][] = [["x", [1, 0, 0]], ["y", [0, 1, 0]], ["z", [0, 0, 1]]];
      let best: GizmoHandle | null = null;
      let bestD = 12;
      for (const [h, v] of axes) {
        const dd = segDist(proj([v[0] * 0.15, v[1] * 0.15, v[2] * 0.15]), proj(v));
        if (dd < bestD) {
          bestD = dd;
          best = h;
        }
      }
      if (best) return best;
      // Ground disc: inside the projected ellipse.
      const ring = Array.from({ length: 16 }, (_, i) => proj([Math.sin((i / 16) * Math.PI * 2) * 0.42, 0, Math.cos((i / 16) * Math.PI * 2) * 0.42]));
      if (pointInPolygonScreen(x, y, ring)) return "ground";
      return null;
    }
    if (this.mode === "rotate") {
      const pts = Array.from({ length: 48 }, (_, i) => proj([Math.sin((i / 48) * Math.PI * 2) * 0.92, 0, Math.cos((i / 48) * Math.PI * 2) * 0.92]));
      for (let i = 0; i < pts.length; i++) if (segDist(pts[i]!, pts[(i + 1) % pts.length]!) < 10) return "ring";
      return null;
    }
    const u = proj([0.62, 0.62, 0.62]);
    return Math.hypot(u[0] - x, u[1] - y) < 16 ? "uniform" : null;
  }

  setHover(h: GizmoHandle | null): void {
    this.hover = h;
  }

  begin(handle: GizmoHandle, ray: { origin: Vec3; dir: Vec3 }, screen: [number, number], camera: pc.CameraComponent): void {
    if (!this.target) return;
    const w = this.target.world;
    const ps = camera.worldToScreen(new pc.Vec3(w.position[0], w.position[1], w.position[2]), new pc.Vec3());
    const startHit = this.handlePoint(handle, ray, w.position);
    this.drag = {
      handle,
      start: structuredClone(w),
      startWorld: [...w.position] as Vec3,
      startHit,
      startAngle: startHit ? Math.atan2(startHit[0] - w.position[0], startHit[2] - w.position[2]) : 0,
      startScreenDist: Math.max(4, Math.hypot(screen[0] - ps.x, screen[1] - ps.y)),
      pivotScreen: [ps.x, ps.y],
    };
  }

  /** Point on the handle's constraint (axis line or plane) under the ray. */
  private handlePoint(handle: GizmoHandle, ray: { origin: Vec3; dir: Vec3 }, pivot: Vec3): Vec3 | null {
    const axisVec: Record<string, Vec3> = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
    if (handle === "x" || handle === "y" || handle === "z") {
      return closestPointOnLine(ray, pivot, axisVec[handle] as Vec3);
    }
    const normal: Vec3 = handle === "xy" ? [0, 0, 1] : handle === "yz" ? [1, 0, 0] : [0, 1, 0];
    return intersectPlane(ray, pivot, normal);
  }

  /**
   * Update the drag. `surfaceHit` is the terrain/entity hit under the cursor (ground handle),
   * `invertSnap` is Ctrl held.
   */
  move(ray: { origin: Vec3; dir: Vec3 }, screen: [number, number], snap: SnapSettings, invertSnap: boolean, surfaceHit: Vec3 | null, bottomOffset: number): DragResult | null {
    const d = this.drag;
    if (!d || !this.target) return null;
    const grid = invertSnap ? (snap.grid ? null : 0.5) : snap.grid;
    const angle = invertSnap ? (snap.angle ? null : 15) : snap.angle;
    const out: Transform = structuredClone(d.start);
    let readout = "";
    let atLimit = false;
    if (d.handle === "ground") {
      if (surfaceHit) {
        out.position = [snapValue(surfaceHit[0], grid), surfaceHit[1] + bottomOffset, snapValue(surfaceHit[2], grid)];
        if (grid && snap.surface) out.position[1] = surfaceHit[1] + bottomOffset;
      }
      readout = `${Math.hypot(out.position[0] - d.startWorld[0], out.position[2] - d.startWorld[2]).toFixed(1)} m`;
    } else if (d.handle === "ring") {
      const hit = intersectPlane(ray, d.startWorld, [0, 1, 0]);
      if (hit) {
        const a = Math.atan2(hit[0] - d.startWorld[0], hit[2] - d.startWorld[2]);
        let deg = ((a - d.startAngle) * 180) / Math.PI;
        while (deg > 180) deg -= 360;
        while (deg < -180) deg += 360;
        deg = snapValue(deg, angle);
        out.rotation = quatMul(yawQuat(deg), d.start.rotation);
        readout = `${Math.round(deg)}°`;
      }
    } else if (d.handle === "uniform") {
      const dist = Math.hypot(screen[0] - d.pivotScreen[0], screen[1] - d.pivotScreen[1]);
      let f = dist / d.startScreenDist;
      f = invertSnap ? f : Math.round(f * 10) / 10;
      const clamped = Math.max(0.1, Math.min(10, f));
      atLimit = clamped !== f;
      f = Math.max(0.1, clamped);
      out.scale = [d.start.scale[0] * f, d.start.scale[1] * f, d.start.scale[2] * f];
      readout = `${f.toFixed(1)}x`;
    } else {
      const hit = this.handlePoint(d.handle, ray, d.startWorld);
      if (hit && d.startHit) {
        const delta: Vec3 = [hit[0] - d.startHit[0], hit[1] - d.startHit[1], hit[2] - d.startHit[2]];
        const p: Vec3 = [d.startWorld[0] + delta[0], d.startWorld[1] + delta[1], d.startWorld[2] + delta[2]];
        if (d.handle.includes("x")) p[0] = snapValue(p[0], grid);
        if (d.handle.includes("y")) p[1] = snapValue(p[1], grid);
        if (d.handle.includes("z")) p[2] = snapValue(p[2], grid);
        out.position = p;
        const moved = Math.hypot(p[0] - d.startWorld[0], p[1] - d.startWorld[1], p[2] - d.startWorld[2]);
        readout = `${d.handle.toUpperCase()} ${moved.toFixed(1)} m`;
      }
    }
    this.target.world = out;
    return { world: out, readout, atLimit };
  }

  /** Finish; returns start and end world transforms, or null if nothing changed. */
  end(cancel: boolean): { start: Transform; end: Transform } | null {
    const d = this.drag;
    this.drag = null;
    if (!d || !this.target) return null;
    if (cancel) {
      this.target.world = d.start;
      return null;
    }
    const e = this.target.world;
    const same = JSON.stringify(e) === JSON.stringify(d.start);
    return same ? null : { start: d.start, end: e };
  }

  get dragHandle(): GizmoHandle | null {
    return this.drag?.handle ?? null;
  }
}

// ------------------------------------------------------------------------------------ geometry

function closestPointOnLine(ray: { origin: Vec3; dir: Vec3 }, p: Vec3, axis: Vec3): Vec3 | null {
  // Closest points between ray (o + t d) and line (p + s a).
  const d = ray.dir, o = ray.origin;
  const w0: Vec3 = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
  const a = axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2];
  const b = axis[0] * d[0] + axis[1] * d[1] + axis[2] * d[2];
  const c = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  const dd = axis[0] * w0[0] + axis[1] * w0[1] + axis[2] * w0[2];
  const e = d[0] * w0[0] + d[1] * w0[1] + d[2] * w0[2];
  const den = a * c - b * b;
  if (Math.abs(den) < 1e-6) return null;
  const s = (b * e - c * dd) / den;
  return [p[0] + axis[0] * s, p[1] + axis[1] * s, p[2] + axis[2] * s];
}

export function intersectPlane(ray: { origin: Vec3; dir: Vec3 }, p: Vec3, n: Vec3): Vec3 | null {
  const den = ray.dir[0] * n[0] + ray.dir[1] * n[1] + ray.dir[2] * n[2];
  if (Math.abs(den) < 1e-5) return null;
  const t = ((p[0] - ray.origin[0]) * n[0] + (p[1] - ray.origin[1]) * n[1] + (p[2] - ray.origin[2]) * n[2]) / den;
  if (t < 0) return null;
  return [ray.origin[0] + ray.dir[0] * t, ray.origin[1] + ray.dir[1] * t, ray.origin[2] + ray.dir[2] * t];
}

function pointInPolygonScreen(x: number, y: number, pts: readonly (readonly number[])[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i]![0]!, yi = pts[i]![1]!, xj = pts[j]![0]!, yj = pts[j]![1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi) inside = !inside;
  }
  return inside;
}

function pointInQuad(x: number, y: number, pts: readonly (readonly number[])[]): boolean {
  return pointInPolygonScreen(x, y, pts);
}

function arrowPositions(): Float32Array {
  const out: number[] = [];
  const sides = 8;
  const shaftR = 0.025, headR = 0.075, shaftEnd = 0.78, tip = 1;
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2, a1 = ((i + 1) / sides) * Math.PI * 2;
    const p = (a: number, r: number, y: number) => [Math.cos(a) * r, y, Math.sin(a) * r];
    out.push(...p(a0, shaftR, 0.12), ...p(a1, shaftR, 0.12), ...p(a1, shaftR, shaftEnd), ...p(a0, shaftR, 0.12), ...p(a1, shaftR, shaftEnd), ...p(a0, shaftR, shaftEnd));
    out.push(...p(a0, headR, shaftEnd), ...p(a1, headR, shaftEnd), 0, tip, 0);
    out.push(...p(a1, headR, shaftEnd), ...p(a0, headR, shaftEnd), 0, shaftEnd, 0);
  }
  return new Float32Array(out);
}

function squarePositions(s: number): Float32Array {
  const h = s / 2;
  return new Float32Array([-h, 0, -h, h, 0, -h, h, 0, h, -h, 0, -h, h, 0, h, -h, 0, h]);
}

function annulusPositions(r0: number, r1: number, n: number): Float32Array {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
    const p = (a: number, r: number) => [Math.sin(a) * r, 0, Math.cos(a) * r];
    out.push(...p(a0, r0), ...p(a1, r1), ...p(a1, r0), ...p(a0, r0), ...p(a0, r1), ...p(a1, r1));
  }
  return new Float32Array(out);
}

function cubePositions(h: number): Float32Array {
  const v = [
    [-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h], [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h],
  ];
  const f = [[0, 1, 2, 3], [5, 4, 7, 6], [4, 0, 3, 7], [1, 5, 6, 2], [3, 2, 6, 7], [4, 5, 1, 0]];
  const out: number[] = [];
  for (const [a, b, c, d] of f) out.push(...v[a!]!, ...v[b!]!, ...v[c!]!, ...v[a!]!, ...v[c!]!, ...v[d!]!);
  return new Float32Array(out);
}
