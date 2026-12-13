/**
 * Weather VFX (spec 10.8): snow as ~250 drifting cream diamonds within 25 m of the camera, rain as
 * thin slanted streaks. Settled snow and the frozen lake are handled by terrain colours and the
 * lake body. Particles are a single CPU-updated mesh; under reduced motion they freeze in place
 * (still communicating the weather) instead of falling.
 */
import { pc, Resources, createMesh } from "./pc";

const RADIUS = 25;
const HEIGHT = 18;

interface Flake {
  x: number;
  y: number;
  z: number;
  speed: number;
  phase: number;
  size: number;
}

export type WeatherVfxKind = "none" | "snow" | "rain";

export class WeatherVfx {
  readonly entity: pc.Entity;
  private readonly flakes: Flake[] = [];
  private readonly positions: Float32Array;
  private readonly mesh: pc.Mesh;
  private readonly snowMat: pc.StandardMaterial;
  private readonly rainMat: pc.StandardMaterial;
  private readonly mi: pc.MeshInstance;
  private kind: WeatherVfxKind = "none";
  private intensity = 0;
  private readonly max = 320;
  private seed = 7;

  constructor(app: pc.AppBase, res: Resources) {
    for (let i = 0; i < this.max; i++) {
      this.flakes.push({
        x: (this.rnd() * 2 - 1) * RADIUS,
        y: this.rnd() * HEIGHT,
        z: (this.rnd() * 2 - 1) * RADIUS,
        speed: 0.6 + this.rnd() * 0.6,
        phase: this.rnd() * Math.PI * 2,
        size: 0.05 + this.rnd() * 0.05,
      });
    }
    this.positions = new Float32Array(this.max * 6 * 3);
    this.mesh = res.track(createMesh(app.graphicsDevice, { positions: this.positions }));
    this.snowMat = res.material({ unlit: true, colour: "#FFF6E9", cull: "none", blend: "normal", opacity: 0.9, depthWrite: false, variant: "snow-vfx" });
    this.rainMat = res.material({ unlit: true, colour: "#CFE0F5", cull: "none", blend: "normal", opacity: 0.45, depthWrite: false, variant: "rain-vfx" });
    this.mi = new pc.MeshInstance(this.mesh, this.snowMat);
    // The particle box moves with the camera; never cull it.
    this.mi.cull = false;
    this.entity = new pc.Entity("weather");
    this.entity.addComponent("render", { meshInstances: [this.mi], castShadows: false, receiveShadows: false });
    this.entity.enabled = false;
    app.root.addChild(this.entity);
  }

  private rnd(): number {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  set(kind: WeatherVfxKind, intensity: number): void {
    this.kind = kind;
    this.intensity = Math.max(0, Math.min(1, intensity));
    this.entity.enabled = kind !== "none" && this.intensity > 0.01;
    this.mi.material = kind === "rain" ? this.rainMat : this.snowMat;
  }

  get state(): { kind: WeatherVfxKind; intensity: number } {
    return { kind: this.kind, intensity: this.intensity };
  }

  update(camera: pc.Vec3, camRight: pc.Vec3, dt: number, timeSec: number, motionScale: number, wind: [number, number]): void {
    if (!this.entity.enabled) return;
    const count = Math.round(this.max * (this.kind === "snow" ? 0.78 : 1) * Math.max(0.25, this.intensity));
    const p = this.positions;
    const rain = this.kind === "rain";
    const fall = rain ? 9 : 0.9;
    const rx = camRight.x, rz = camRight.z;
    for (let i = 0; i < this.max; i++) {
      const f = this.flakes[i] as Flake;
      const o = i * 18;
      if (i >= count) {
        p.fill(0, o, o + 18);
        continue;
      }
      if (motionScale > 0) {
        f.y -= f.speed * fall * dt;
        f.x += wind[0] * dt * (rain ? 0.4 : 0.25) + (rain ? 0 : Math.sin(timeSec * 0.9 + f.phase) * 0.25 * dt);
        f.z += wind[1] * dt * (rain ? 0.4 : 0.25);
        if (f.y < -2) {
          f.y += HEIGHT;
          f.x = (this.rnd() * 2 - 1) * RADIUS;
          f.z = (this.rnd() * 2 - 1) * RADIUS;
        }
      }
      // Wrap around the camera (particles live in camera-relative space, world-anchored).
      let wx = f.x, wz = f.z;
      wx = ((((wx - camera.x + RADIUS) % (2 * RADIUS)) + 2 * RADIUS) % (2 * RADIUS)) - RADIUS + camera.x;
      wz = ((((wz - camera.z + RADIUS) % (2 * RADIUS)) + 2 * RADIUS) % (2 * RADIUS)) - RADIUS + camera.z;
      const wy = camera.y - 6 + f.y;
      if (rain) {
        const w = 0.012, len = 0.9;
        const sx = rx * w, sz = rz * w;
        const q = [wx - sx, wy, wz - sz, wx + sx, wy, wz + sz, wx + sx + 0.08, wy + len, wz + sz, wx - sx, wy, wz - sz, wx + sx + 0.08, wy + len, wz + sz, wx - sx + 0.08, wy + len, wz - sz];
        for (let k = 0; k < 18; k++) p[o + k] = q[k] as number;
      } else {
        const s = f.size * 1.6;
        const sx = rx * s, sz = rz * s;
        const q = [wx - sx, wy, wz - sz, wx, wy - s, wz, wx + sx, wy, wz + sz, wx - sx, wy, wz - sz, wx + sx, wy, wz + sz, wx, wy + s, wz];
        for (let k = 0; k < 18; k++) p[o + k] = q[k] as number;
      }
    }
    this.mesh.setPositions(p);
    this.mesh.update(pc.PRIMITIVE_TRIANGLES, false);
  }
}
