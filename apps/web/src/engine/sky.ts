/**
 * Sky (spec 10.3): three-stop vertical gradient dome with a warm glow towards the sun, a flat sun
 * disc about 5 degrees across with a soft halo four times its radius, 7 flat low-poly cloud lozenges
 * drifting at 0.5 m/s, and night stars as small cream diamonds. Drawn in the Skybox layer, follows
 * the camera, ignores fog.
 */
import { pc, Resources, createMesh, colour } from "./pc";
import { type Rig, hexToRgb, lighten, mixRgb, type Rgb } from "./palette";

const DOME_R = 900;
const SUN_DIST = 820;
const RINGS = [-90, -20, -4, 0, 2, 5, 9, 14, 22, 34, 50, 70, 90];
const SIDES = 32;

function smooth(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

export function sunDirection(elevationDeg: number, azimuthDeg: number): [number, number, number] {
  const el = (elevationDeg * Math.PI) / 180;
  const az = (azimuthDeg * Math.PI) / 180;
  // Azimuth: degrees clockwise from north (+Z) towards +X.
  return [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
}

export function skyColourAt(rig: Rig, elevDeg: number, sunDot: number): Rgb {
  const z = hexToRgb(rig.skyZenith);
  const m = hexToRgb(rig.skyMid);
  const h = hexToRgb(rig.skyHorizon);
  const f = hexToRgb(rig.fog);
  let c: Rgb;
  if (elevDeg <= 0) c = mixRgb(h, f, smooth(-elevDeg / 12));
  else if (elevDeg < 12) c = mixRgb(h, m, smooth(elevDeg / 12));
  else c = mixRgb(m, z, Math.pow(Math.min(1, (elevDeg - 12) / 60), 0.75));
  // Warm glow around the sun, strongest near the horizon.
  const glow = Math.pow(Math.max(0, sunDot), 6) * (1 - smooth(elevDeg / 45)) * 0.55;
  if (glow > 0) c = mixRgb(c, hexToRgb(rig.sunDisc), glow);
  return c;
}

export class Sky {
  readonly root: pc.Entity;
  private readonly dome: pc.Mesh;
  private readonly domeColors: Uint8Array;
  private readonly domeDirs: Float32Array;
  private readonly sun: pc.Entity;
  private readonly sunMat: pc.StandardMaterial;
  private readonly haloMat: pc.StandardMaterial;
  private readonly clouds: pc.Entity[] = [];
  private readonly cloudMat: pc.StandardMaterial;
  private readonly starMat: pc.StandardMaterial;
  private readonly cloudDrift: number[] = [];
  private lastRigKey = "";

  constructor(
    private readonly app: pc.AppBase,
    private readonly res: Resources,
    skyLayerId: number,
  ) {
    const device = app.graphicsDevice;
    this.root = new pc.Entity("sky");
    app.root.addChild(this.root);
    const layers = [skyLayerId];

    // Dome (indexed, smooth vertex colours).
    const verts: number[] = [];
    const dirs: number[] = [];
    for (const elev of RINGS) {
      for (let s = 0; s <= SIDES; s++) {
        const az = (s / SIDES) * Math.PI * 2;
        const el = (elev * Math.PI) / 180;
        const d = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
        dirs.push(d[0] as number, d[1] as number, d[2] as number);
        verts.push((d[0] as number) * DOME_R, (d[1] as number) * DOME_R, (d[2] as number) * DOME_R);
      }
    }
    const idx: number[] = [];
    const row = SIDES + 1;
    for (let r = 0; r < RINGS.length - 1; r++) {
      for (let s = 0; s < SIDES; s++) {
        const a = r * row + s, b = a + 1, c = a + row + 1, d = a + row;
        // Inward-facing (camera inside): reverse of outward winding.
        idx.push(a, c, b, a, d, c);
      }
    }
    this.domeDirs = new Float32Array(dirs);
    this.domeColors = new Uint8Array((verts.length / 3) * 4);
    this.dome = res.track(createMesh(device, { positions: new Float32Array(verts), colors: this.domeColors, indices: new Uint16Array(idx) }));
    const domeMat = res.material({ unlit: true, vertexColour: true, fog: false, depthWrite: false, cull: "none", variant: "sky" });
    const domeEntity = new pc.Entity("sky-dome");
    domeEntity.addComponent("render", { meshInstances: [new pc.MeshInstance(this.dome, domeMat)], castShadows: false, receiveShadows: false, layers });
    this.root.addChild(domeEntity);

    // Sun disc + halo (a flat disc facing +Z, oriented towards the camera each frame).
    const sunR = SUN_DIST * Math.tan((2.4 * Math.PI) / 180);
    const discPos: number[] = [];
    const n = 20;
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
      discPos.push(0, 0, 0, Math.cos(a0) * sunR, Math.sin(a0) * sunR, 0, Math.cos(a1) * sunR, Math.sin(a1) * sunR, 0);
    }
    const disc = res.track(createMesh(device, { positions: new Float32Array(discPos) }));
    this.sunMat = res.material({ unlit: true, fog: false, depthWrite: false, cull: "none", blend: "normal", opacity: 0.999, variant: "sun", colour: "#FFE7A8" });
    const haloPos: number[] = [];
    const haloCol: number[] = [];
    const rings = [sunR * 0.95, sunR * 1.35, sunR * 2.2, sunR * 4];
    const alphas = [0.42, 0.16, 0.05, 0];
    for (let k = 0; k < rings.length - 1; k++) {
      for (let i = 0; i < n; i++) {
        const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
        const r0 = rings[k] as number, r1 = rings[k + 1] as number;
        const p = (a: number, r: number) => [Math.cos(a) * r, Math.sin(a) * r, -0.5];
        const quad = [p(a0, r0), p(a1, r0), p(a1, r1), p(a0, r0), p(a1, r1), p(a0, r1)];
        const al = [alphas[k], alphas[k], alphas[k + 1], alphas[k], alphas[k + 1], alphas[k + 1]] as number[];
        quad.forEach((q, qi) => {
          haloPos.push(...(q as number[]));
          haloCol.push(255, 255, 255, Math.round((al[qi] as number) * 255));
        });
      }
    }
    const halo = res.track(createMesh(device, { positions: new Float32Array(haloPos), colors: new Uint8Array(haloCol) }));
    this.haloMat = res.material({ unlit: true, fog: false, depthWrite: false, cull: "none", blend: "additive", vertexAlpha: true, vertexColour: true, variant: "halo", colour: "#FFE7A8" });
    this.sun = new pc.Entity("sun-disc");
    this.sun.addComponent("render", {
      meshInstances: [new pc.MeshInstance(halo, this.haloMat), new pc.MeshInstance(disc, this.sunMat)],
      castShadows: false,
      receiveShadows: false,
      layers,
    });
    this.root.addChild(this.sun);

    // Clouds: flat stretched hexagonal lozenges.
    const cloudPos: number[] = [];
    const hex = (cx: number, cz: number, rx: number, rz: number, y: number) => {
      for (let i = 0; i < 6; i++) {
        const a0 = (i / 6) * Math.PI * 2 + 0.3, a1 = ((i + 1) / 6) * Math.PI * 2 + 0.3;
        cloudPos.push(cx, y, cz, cx + Math.cos(a1) * rx, y, cz + Math.sin(a1) * rz, cx + Math.cos(a0) * rx, y, cz + Math.sin(a0) * rz);
      }
    };
    hex(0, 0, 60, 16, 0);
    hex(38, 6, 34, 11, 3);
    hex(-36, -4, 30, 10, 2);
    const cloudMesh = res.track(createMesh(device, { positions: new Float32Array(cloudPos) }));
    this.cloudMat = res.material({ unlit: true, fog: false, depthWrite: false, cull: "none", blend: "normal", opacity: 0.92, variant: "cloud", colour: "#FFFFFF" });
    const cloudSpecs: [number, number, number, number][] = [
      [40, 520, 150, 1.0], [110, 600, 175, 0.8], [170, 470, 140, 1.2], [215, 560, 190, 0.9],
      [262, 640, 160, 1.3], [300, 500, 135, 0.7], [340, 580, 170, 1.0],
    ];
    for (const [azDeg, dist, y, scale] of cloudSpecs) {
      const e = new pc.Entity("cloud");
      e.addComponent("render", { meshInstances: [new pc.MeshInstance(cloudMesh, this.cloudMat)], castShadows: false, receiveShadows: false, layers });
      const az = (azDeg * Math.PI) / 180;
      e.setLocalPosition(Math.sin(az) * dist, y, Math.cos(az) * dist);
      e.setLocalScale(scale, 1, scale);
      e.setLocalEulerAngles(0, azDeg + 90, 0);
      this.root.addChild(e);
      this.clouds.push(e);
      this.cloudDrift.push(azDeg);
    }

    // Stars: small diamonds on the upper dome.
    const starPos: number[] = [];
    let seed = 12345;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 160; i++) {
      const az = rnd() * Math.PI * 2;
      const el = 0.15 + rnd() * 1.35;
      const d = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
      const c = d.map((v) => v * (DOME_R - 10));
      const s = 1.2 + rnd() * 2.4;
      // Diamond in the plane perpendicular to d (approximate with world-up / tangent).
      const t = [Math.cos(az), 0, -Math.sin(az)];
      const u = [-Math.sin(az) * Math.sin(el), Math.cos(el), -Math.cos(az) * Math.sin(el)];
      const P = (a: number, b: number) => [0, 1, 2].map((k) => (c[k] as number) + (t[k] as number) * a + (u[k] as number) * b);
      starPos.push(...P(s, 0), ...P(0, s), ...P(-s, 0), ...P(s, 0), ...P(-s, 0), ...P(0, -s));
    }
    const stars = res.track(createMesh(device, { positions: new Float32Array(starPos) }));
    this.starMat = res.material({ unlit: true, fog: false, depthWrite: false, cull: "none", blend: "normal", opacity: 0.001, variant: "stars", colour: "#FFF6E9" });
    const starEntity = new pc.Entity("stars");
    starEntity.addComponent("render", { meshInstances: [new pc.MeshInstance(stars, this.starMat)], castShadows: false, receiveShadows: false, layers });
    this.root.addChild(starEntity);
  }

  /** Apply a rig (colours) — cheap enough to call every frame during transitions. */
  setRig(rig: Rig, nightFactor: number): void {
    const key = JSON.stringify(rig) + nightFactor.toFixed(3);
    if (key === this.lastRigKey) return;
    this.lastRigKey = key;
    const sd = sunDirection(rig.sunElevation, rig.sunAzimuth);
    const n = this.domeDirs.length / 3;
    for (let i = 0; i < n; i++) {
      const dx = this.domeDirs[i * 3] as number, dy = this.domeDirs[i * 3 + 1] as number, dz = this.domeDirs[i * 3 + 2] as number;
      const elev = (Math.asin(Math.max(-1, Math.min(1, dy))) * 180) / Math.PI;
      const c = skyColourAt(rig, elev, dx * sd[0] + dy * sd[1] + dz * sd[2]);
      this.domeColors[i * 4] = Math.round(c[0] * 255);
      this.domeColors[i * 4 + 1] = Math.round(c[1] * 255);
      this.domeColors[i * 4 + 2] = Math.round(c[2] * 255);
      this.domeColors[i * 4 + 3] = 255;
    }
    this.dome.setColors32(this.domeColors);
    this.dome.update(pc.PRIMITIVE_TRIANGLES, false);
    const disc = colour(rig.sunDisc);
    this.sunMat.emissive = disc;
    this.sunMat.update();
    this.haloMat.emissive = new pc.Color(disc.r * 0.6, disc.g * 0.45, disc.b * 0.3);
    this.haloMat.update();
    this.sun.setLocalPosition(sd[0] * SUN_DIST, sd[1] * SUN_DIST, sd[2] * SUN_DIST);
    this.sun.lookAt(0, 0, 0);
    this.sun.rotateLocal(0, 180, 0);
    // Clouds: 15% lighter than the sky behind them (mid band).
    const behind = mixRgb(hexToRgb(rig.skyMid), hexToRgb(rig.skyHorizon), 0.45);
    const cl = lighten(behind, 0.15 + nightFactor * 0.05);
    this.cloudMat.emissive = new pc.Color(cl[0], cl[1], cl[2]);
    this.cloudMat.update();
    this.starMat.opacity = Math.max(0.001, nightFactor * 0.9);
    this.starMat.update();
  }

  update(cameraPos: pc.Vec3, dt: number, motionScale: number): void {
    this.root.setPosition(cameraPos.x, cameraPos.y * 0.15, cameraPos.z);
    if (motionScale > 0) {
      // Drift: 0.5 m/s around the dome.
      for (let i = 0; i < this.clouds.length; i++) {
        const e = this.clouds[i] as pc.Entity;
        const p = e.getLocalPosition();
        const dist = Math.hypot(p.x, p.z);
        const az = Math.atan2(p.x, p.z) + ((0.5 * dt) / dist) * motionScale;
        e.setLocalPosition(Math.sin(az) * dist, p.y, Math.cos(az) * dist);
        e.setLocalEulerAngles(0, (az * 180) / Math.PI + 90, 0);
      }
    }
  }

  get entityCount(): number {
    return this.root.children.length;
  }
}
