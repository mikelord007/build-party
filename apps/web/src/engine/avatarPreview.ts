/**
 * Live 3D avatar preview for the join card: one small WebGL context with the avatar slowly turning
 * on a cream plinth under the sunset rig. `setLook` swaps meshes; `dispose` frees the context.
 */
import { pc, Resources, createMesh } from "./pc";
import { buildAvatarMeshes } from "./avatarMesh";
import type { AvatarLook, MeshData } from "./sources";
import { DEFAULT_PALETTE, type WorldPalette, hexToRgb } from "./palette";
import { Disposables, bumpCounter } from "./disposables";

export interface AvatarPreview {
  setLook(look: AvatarLook): void;
  setReducedMotion(on: boolean): void;
  dispose(): void;
}

export function createAvatarPreview(canvas: HTMLCanvasElement, look: AvatarLook, opts: { palette?: WorldPalette; reducedMotion?: boolean } = {}): AvatarPreview {
  const palette = opts.palette ?? DEFAULT_PALETTE;
  const d = new Disposables();
  const res = new Resources();
  let app: pc.AppBase | null = null;
  let device: pc.GraphicsDevice | null = null;
  let disposed = false;
  let current = look;
  let reduced = opts.reducedMotion ?? false;
  let avatar: pc.Entity | null = null;
  let meshes: pc.Mesh[] = [];
  let t = 0;
  bumpCounter("views", 1);

  const build = () => {
    if (!app) return;
    avatar?.destroy();
    for (const m of meshes) res.release(m);
    meshes = [];
    const data = buildAvatarMeshes(current, palette);
    const mat = res.material({ vertexColour: true, colour: "#FFFFFF", variant: "avatar-preview" });
    const mk = (name: string, md: MeshData, pos: [number, number, number]) => {
      const ms = md.parts.map((p) => res.track(createMesh(app!.graphicsDevice, { positions: p.positions, ...(p.normals ? { normals: p.normals } : {}), ...(p.colors ? { colors: p.colors } : {}) })));
      meshes.push(...ms);
      const e = new pc.Entity(name);
      e.addComponent("render", { meshInstances: ms.map((m) => new pc.MeshInstance(m, mat)), castShadows: true, receiveShadows: true });
      e.setLocalPosition(pos[0], pos[1], pos[2]);
      return e;
    };
    avatar = new pc.Entity("avatar");
    avatar.addChild(mk("body", data.body, [0, 0, 0]));
    avatar.addChild(mk("hand-l", data.hand, [-0.5, 0.6, 0]));
    avatar.addChild(mk("hand-r", data.hand, [0.5, 0.6, 0]));
    avatar.addChild(mk("foot-l", data.foot, [-0.17, 0, 0]));
    avatar.addChild(mk("foot-r", data.foot, [0.17, 0, 0]));
    avatar.setLocalEulerAngles(0, 20, 0);
    app.root.addChild(avatar);
  };

  void (async () => {
    let dev: pc.GraphicsDevice;
    try {
      dev = await pc.createGraphicsDevice(canvas, { deviceTypes: [pc.DEVICETYPE_WEBGL2], antialias: true, alpha: true } as unknown as Parameters<typeof pc.createGraphicsDevice>[1]);
    } catch {
      return;
    }
    if (disposed) {
      const gl = (dev as unknown as { gl?: WebGL2RenderingContext }).gl;
      dev.destroy();
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      return;
    }
    device = dev;
    bumpCounter("contexts", 1);
    dev.maxPixelRatio = Math.min(window.devicePixelRatio, 2);
    const a = new pc.AppBase(canvas);
    const ao = new pc.AppOptions();
    ao.graphicsDevice = dev;
    ao.componentSystems = [pc.RenderComponentSystem, pc.CameraComponentSystem, pc.LightComponentSystem];
    ao.resourceHandlers = [];
    a.init(ao);
    a.setCanvasFillMode(pc.FILLMODE_NONE);
    a.setCanvasResolution(pc.RESOLUTION_AUTO);
    app = a;
    const resize = () => a.resizeCanvas(Math.max(1, canvas.clientWidth), Math.max(1, canvas.clientHeight));
    resize();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(resize);
      ro.observe(canvas);
      d.add(() => ro.disconnect());
    }
    const rig = palette.rigs.sunset;
    const cam = new pc.Entity("camera");
    cam.addComponent("camera", { fov: 30, clearColor: new pc.Color(0, 0, 0, 0), toneMapping: pc.TONEMAP_LINEAR, gammaCorrection: pc.GAMMA_SRGB });
    cam.setPosition(0, 1.35, 4.6);
    cam.lookAt(0, 0.8, 0);
    a.root.addChild(cam);
    const sun = new pc.Entity("sun");
    const sl = hexToRgb(rig.sunLight);
    sun.addComponent("light", { type: "directional", color: new pc.Color(sl[0], sl[1], sl[2]), intensity: 1.15, castShadows: true, shadowResolution: 512, shadowDistance: 8, shadowType: pc.SHADOW_PCF5_32F, shadowIntensity: 0.22 });
    // P2-12: soft, light contact shadow on the cream face plate (about rgb(43 26 63 / 0.18)); PCF5 blurs the edge.
    sun.setEulerAngles(50, -35, 0);
    a.root.addChild(sun);
    const amb = hexToRgb(rig.ambientSky);
    a.scene.ambientLight = new pc.Color(amb[0] * 0.75, amb[1] * 0.75, amb[2] * 0.75);
    // Plinth.
    const pos: number[] = [];
    const n = 24;
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
      pos.push(0, 0, 0, Math.sin(a0) * 0.85, 0, Math.cos(a0) * 0.85, Math.sin(a1) * 0.85, 0, Math.cos(a1) * 0.85);
    }
    const plinth = new pc.Entity("plinth");
    plinth.addComponent("render", { meshInstances: [new pc.MeshInstance(res.track(createMesh(dev, { positions: new Float32Array(pos), normals: new Float32Array(pos.length).map((_, i) => (i % 3 === 1 ? 1 : 0)) })), res.material({ colour: "#FFF0DC", cull: "none", variant: "plinth" }))], receiveShadows: true, castShadows: false });
    a.root.addChild(plinth);
    build();
    a.on("update", (dt: number) => {
      t += dt;
      if (avatar && !reduced) {
        avatar.setLocalEulerAngles(0, 20 + Math.sin(t * 0.6) * 35, 0);
        avatar.setLocalPosition(0, Math.abs(Math.sin(t * 1.3)) * 0.02, 0);
      }
    });
    a.start();
  })();

  return {
    setLook(l) {
      current = l;
      build();
    },
    setReducedMotion(on) {
      reduced = on;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      d.dispose();
      res.dispose();
      if (app) app.destroy();
      if (device) {
        const gl = (device as unknown as { gl?: WebGL2RenderingContext }).gl;
        gl?.getExtension("WEBGL_lose_context")?.loseContext();
        bumpCounter("contexts", -1);
      }
      app = null;
      device = null;
      bumpCounter("views", -1);
    },
  };
}
