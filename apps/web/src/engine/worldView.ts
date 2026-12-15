/**
 * `createWorldView(canvas, options)`: the framework-free world renderer and input owner.
 * React talks to it only through the returned `WorldView` API and its typed `events` emitter.
 * `dispose()` destroys every GPU resource, listener and the WebGL context (StrictMode-safe).
 */
import { setFlowTime } from "./flow";
import { type ClientProposal, type Entity, type Environment, type SelectionContext, type Transform, createId, entityContentOf } from "@buildparty/protocol";
import { type GeneratedTerrain, type Heightfield, heightAt, isInsideTerrain, raycastTerrain } from "@buildparty/simulation";
import { pc, Resources } from "./pc";
import { Emitter } from "./emitter";
import { Disposables, bumpCounter } from "./disposables";
import type { EditResult, EditSink, InputSink, MeshProvider, PlayerSource, Vec3, WorldEvent, WorldSource } from "./sources";
import { type Rig, type WorldPalette, DEFAULT_PALETTE, hexToRgb, lerpRig, mixRgb, playerColour, rigForHour, scaleRgb, withWaterColour } from "./palette";
import { Sky, sunDirection } from "./sky";
import { InputClock } from "./inputClock";
import { Glints, OuterOcean, WaterBody } from "./water";
import { WeatherVfx } from "./weather";
import { TerrainView } from "./terrainView";
import { getTerrain } from "./terrainCache";
import { EntityView } from "./entities";
import { InstanceView } from "./instances";
import { AvatarView, type AvatarState } from "./avatars";
import { Overlays, type AreaOverlay, type FlagMarker, type PointerMarker } from "./overlays";
import { FollowCamera, cameraForward } from "./camera";
import { InputController, type PointerInfo } from "./input";
import type { Command, Mode } from "./inputContext";
import { DEFAULT_SNAP, Gizmo, type GizmoMode, type SnapSettings } from "./gizmo";
import { type Box3, type CoverPose, type EncodedImage, COVER_SIZE, coverPose, encodeForUpload, landBounds, liftAboveGround, unionBoxes } from "./coverCapture";
import { type HeroInput, heroPose } from "./heroShot"; // release covers (src/publish)
import { type NamedThing, type NamingContext, type Stamp, type Target, areaLabel, buildSelectionContext, eraseStamps, groupLabel, hullOfStamps, objectLabel, pointInPolygon2, polygonArea, spotLabel, wrapDeg } from "./targets";

export type Tool = "select" | "mark" | "paint" | "group";
export type Quality = "auto" | "smooth" | "pretty";

export interface WorldViewOptions {
  world: WorldSource;
  players: PlayerSource;
  input: InputSink;
  /** Null for roles that cannot edit (players, spectators). */
  edits: EditSink | null;
  meshes: MeshProvider;
  palette?: WorldPalette;
  /** Element that hosts DOM name labels (positioned over the canvas). */
  labelHost?: HTMLElement | null;
  reducedMotion?: boolean;
  quality?: Quality;
  mode?: Mode;
  /** Skip the WebGL device (unit tests); nothing renders. */
  headless?: boolean;
  /** Display name for a user id (hover tooltips "by Priya's agent"). */
  userName?: (userId: string) => string;
}

export interface HoverInfo {
  kind: "entity" | "instance" | "terrain" | "water" | null;
  id: string | null;
  label: string | null;
  author: string | null;
  x: number;
  y: number;
}

export interface FrameStats {
  fps: number;
  frameMs: number;
  drawCalls: number;
  /** Triangles submitted last frame (all passes, including shadows). */
  triangles?: number;
  /** GPU memory the engine tracks (textures + vertex + index buffers), MB. */
  vramMB?: number;
}

export type WorldViewEvents = {
  progress: { stage: "device" | "terrain" | "objects" | "ready"; label: string; fraction: number };
  ready: { ms: number };
  error: { message: string };
  targets: { targets: readonly Target[] };
  selection: { ids: readonly string[] };
  hover: HoverInfo;
  command: { cmd: Command; handled: boolean };
  tool: { tool: Tool };
  gizmo: { mode: GizmoMode; readout: string | null; x: number; y: number; atLimit: boolean; active: boolean };
  edit: { result: EditResult; label: string };
  announce: { text: string };
  pointerLock: { locked: boolean };
  frame: FrameStats;
  flight: { flying: boolean };
  /** Group tool drag: a screen rectangle, or (Alt) a free lasso polygon in canvas pixels. */
  boxSelect: { rect: { x0: number; y0: number; x1: number; y1: number } | null; lasso?: readonly [number, number][] | null };
  /** Deleting more than 20 things waits for this confirmation (spec 5.4); answer with deleteSelection(true). */
  deleteConfirm: { count: number; title: string; confirmLabel: string };
  environment: { environment: Environment };
};

export interface RemoteSelection {
  userId: string;
  colour: string;
  ids: readonly string[];
}

export interface WorldDebugState {
  ready: boolean;
  disposed: boolean;
  entities: number;
  instances: number;
  instanceTiles: number;
  /** Instanced decoration in the camera frustum vs. in tiles the renderer will actually draw. */
  instanceVisibility: { inView: number; inViewDrawn: number; tilesDrawn: number; tiles: number } | null;
  avatars: number;
  chunks: number;
  visibleChunks: number;
  flags: number;
  areas: number;
  selection: string[];
  targets: Target[];
  pose: { position: Vec3; yawDeg: number; flying: boolean } | null;
  camera: { position: Vec3; yawDeg: number; pitchDeg: number; distance: number } | null;
  weather: { kind: string; intensity: number; snow: number; frozen: boolean };
  timeOfDay: number;
  mode: Mode;
  tool: Tool;
  inputEnabled: boolean;
  pressedKeys: number;
  gizmo: { attached: boolean; mode: GizmoMode; screen: { origin: [number, number]; x: [number, number]; y: [number, number]; z: [number, number] } | null };
  stats: FrameStats;
  labels: { id: string; mode: string }[];
  materials: number;
  gpuResources: number;
  /** Shared geometry cache (distinct GPU meshes, references held, GLB containers). */
  meshCache: { entries: number; refs: number; glb: number };
  /** Instanced tiles per LOD level and entity LOD switches so far. */
  lod: { instanceTiles: number[]; entitySwitches: number };
}

export interface CoverCaptureOptions {
  /** Picture size in pixels (default 960 x 600). */
  width?: number;
  height?: number;
  /** World box to frame. Default: everything built (at least ~14 m around it), or the island when nothing is built. */
  focus?: Box3;
  /** Visible half-size at the target as a multiple of the framed radius (default 1.2; thumbnails use 1.6). */
  fit?: number;
  /** Smallest radius framed, metres (default 14 for the whole-world cover, 3 with `focus`). */
  minRadius?: number;
  /** Degrees above the horizon (default 32). */
  elevationDeg?: number;
  /** Where the camera stands, degrees clockwise from north. Default: 40 degrees round from the sun, so faces are lit. */
  azimuthDeg?: number;
  /** Entities drawn only in this picture, with real materials (an alternative before it's chosen). */
  extraEntities?: readonly Entity[];
  /** Encode under this many bytes (default 256 KiB, the server's thumbnail limit). */
  maxBytes?: number;
  // --- release covers (src/publish): additive options, all optional.
  /** Hero framing from world data (heroShot.ts); wins over `focus`. */
  hero?: HeroInput;
  /** An explicit camera (`"current"`: the live camera as it is now); wins over `hero` and `focus`. */
  pose?: "current" | { position: Vec3; target: Vec3; fovDeg?: number };
  /** Wait (up to 8 s) for models still loading and two frames before the picture; render it twice. */
  settle?: boolean;
  /** Hide player avatars too (their name tags are DOM and never drawn). */
  hideAvatars?: boolean;
}

export interface CoverCapture extends EncodedImage {
  /** The pose the picture was taken from (debugging / tests). */
  pose: CoverPose;
}

export interface WorldView {
  readonly events: Emitter<WorldViewEvents>;
  setMode(mode: Mode): void;
  setTool(tool: Tool): void;
  /** False while a dialog is open or the user is typing; clears held keys. */
  setInputEnabled(on: boolean): void;
  clearKeys(): void;
  setReducedMotion(on: boolean): void;
  setQuality(q: Quality): void;
  setBiggerLabels(on: boolean): void;
  setLocalTyping(on: boolean): void;
  setSensitivity(s: number, invertY: boolean): void;
  readonly touch: {
    move(x: number, y: number, run: boolean): void;
    button(which: "jump" | "interact" | "flyUp" | "flyDown", down: boolean): void;
    look(dxPx: number, dyPx: number): void;
    zoom(factor: number): void;
  };
  readonly camera: { reset(): void; zoom(factor: number): void; frame(point: Vec3): void };
  targets(): readonly Target[];
  removeTarget(id: string): void;
  clearTargets(): void;
  select(ids: readonly string[], additive?: boolean): void;
  setRemoteSelections(list: readonly RemoteSelection[]): void;
  setGizmoMode(mode: GizmoMode): void;
  setSnap(s: Partial<SnapSettings>): void;
  snap(): SnapSettings;
  duplicateSelection(): Promise<EditResult>;
  /** Deletes the selection; above 20 things it emits `deleteConfirm` and waits for `deleteSelection(true)`. */
  deleteSelection(confirmed?: boolean): Promise<EditResult>;
  recolourSelection(hex: string): Promise<EditResult>;
  undo(): Promise<EditResult>;
  redo(): Promise<EditResult>;
  markHere(): void;
  toggleFlight(): void;
  /** Ghost previews (agent output before Apply). */
  setPreview(entities: readonly Entity[]): void;
  /**
   * A picture of the world from a three-quarter camera (publish cover, named-save picture,
   * alternative thumbnail). Renders one off-screen-sized frame with HUD-only things hidden (gizmo,
   * outlines, ground rings, flags and areas, ghost previews; name labels are DOM and never drawn),
   * then restores the live camera and size and redraws in the same task, so the screen never shows
   * it. Null before the view is ready, after dispose, or when the frame can't be read or encoded.
   */
  captureCover(opts?: CoverCaptureOptions): Promise<CoverCapture | null>;
  captureSelectionContext(): Readonly<SelectionContext>;
  debugState(): WorldDebugState;
  /** Project a world point to canvas pixels (null when behind the camera). */
  project(p: Vec3): { x: number; y: number } | null;
  /** Last pointer ray / hit and the current selection (collaborator presence). */
  pointer(): { ray: { origin: Vec3; direction: Vec3 } | null; hit: Vec3 | null; selection: readonly string[] };
  /** Re-check edit permission (role changed): detaches the gizmo if editing is no longer allowed. */
  refreshPermissions(): void;
  dispose(): void;
}

const NOTHING: EditResult = { ok: false, kind: "nothing", message: "Nothing selected." };
const NO_EDITS: EditResult = { ok: false, kind: "unavailable", message: "Editing is not available here." };

function nightFactorForHour(h: number): number {
  const x = ((h % 24) + 24) % 24;
  if (x >= 21 || x < 4.5) return 1;
  if (x >= 19 && x < 21) return (x - 19) / 2;
  if (x >= 4.5 && x < 6) return 1 - (x - 4.5) / 1.5;
  return 0;
}

/** Linear-lighting gain on token light intensities (see applyRig). */
const LIGHT_GAIN = 1.1;

export function createWorldView(canvas: HTMLCanvasElement, options: WorldViewOptions): WorldView {
  const impl = new WorldViewImpl(canvas, options);
  return impl.api;
}

class WorldViewImpl {
  readonly events = new Emitter<WorldViewEvents>();
  private readonly d = new Disposables();
  private disposed = false;
  private ready = false;
  private readonly startedAt = performance.now();
  private app: pc.AppBase | null = null;
  private device: pc.GraphicsDevice | null = null;
  private res = new Resources();
  private palette: WorldPalette;
  private cameraEntity: pc.Entity | null = null;
  private sun: pc.Entity | null = null;
  private fill: pc.Entity | null = null;
  /** Hemisphere top: a shadowless light straight down in the sky's ambient colour. */
  private skyFill: pc.Entity | null = null;
  private sky: Sky | null = null;
  private terrainView: TerrainView | null = null;
  private sea: WaterBody | null = null;
  private lake: WaterBody | null = null;
  private ocean: OuterOcean | null = null;
  private glints: Glints | null = null;
  private weather: WeatherVfx | null = null;
  private entities: EntityView | null = null;
  private instances: InstanceView | null = null;
  private avatars: AvatarView | null = null;
  private overlays: Overlays | null = null;
  private gizmo: Gizmo | null = null;
  private outline: pc.OutlineRenderer | null = null;
  private outlineLayer: pc.Layer | null = null;
  private skyLayer: pc.Layer | null = null;
  private gizmoLayer: pc.Layer | null = null;
  private input: InputController | null = null;
  private readonly cam = new FollowCamera();
  private terrain: GeneratedTerrain | null = null;
  private env: Environment;
  private rig: Rig;
  private rigFrom: Rig;
  private rigTarget: Rig;
  private rigT = 1;
  private snowTarget = 0;
  private snow = 0;
  private time = 0;
  /** Fixed 30 Hz `player.input` clock (independent of refresh rate and pointer events). */
  private inputClock: InputClock | null = null;
  private seq = 0;
  private motionScale = 1;
  private quality: Quality;
  private mode: Mode;
  private tool: Tool = "select";
  private inputEnabled = true;
  private flying = false;
  private flightToggledAt = -10;
  private localTyping = false;
  private selection: string[] = [];
  private targetList: Target[] = [];
  private remoteSelections: RemoteSelection[] = [];
  private outlined = new Map<string, string>();
  private hoverId: string | null = null;
  private pendingHover: { x: number; y: number } | null = null;
  private lastRay: { origin: Vec3; direction: Vec3 } | null = null;
  private lastHit: { point: Vec3; normal: Vec3; kind: "terrain" | "entity" | "water"; entityId: string | null } | null = null;
  private revision = 0;
  private snapSettings: SnapSettings = { ...DEFAULT_SNAP };
  private paintStamps: { x: number; z: number; r: number }[] = [];
  private brushRadius = 3;
  private boxStart: PointerInfo | null = null;
  /** Free lasso (Alt+drag with the Group tool), canvas pixels. */
  private lassoPts: [number, number][] | null = null;
  /** Shift was held when the paint stroke started: the stroke erases. */
  private paintErase = false;
  /** Brush stamps behind each painted area (erasing removes stamps and re-outlines). */
  private readonly areaStamps = new Map<string, Stamp[]>();
  private markStart: { point: Vec3; normal: Vec3 } | null = null;
  private gizmoTarget: { id: string; startLocal: Transform; parent: string | null; bottomOffset: number } | null = null;
  private frameTimes: number[] = [];
  private stats: FrameStats = { fps: 0, frameMs: 0, drawCalls: 0 };
  private lastStatsEmit = 0;
  private lastLabels: { id: string; mode: string }[] = [];
  private canvasSize = { w: 1, h: 1 };
  private unsubWorld: (() => void) | null = null;
  private unsubPlayers: (() => void) | null = null;
  readonly api: WorldView;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly opts: WorldViewOptions,
  ) {
    this.palette = opts.palette ?? DEFAULT_PALETTE;
    this.quality = opts.quality ?? "auto";
    this.mode = opts.mode ?? "build";
    this.motionScale = opts.reducedMotion ? 0 : 1;
    const snap = opts.world.snapshot();
    this.env = snap.environment;
    this.revision = snap.revision;
    this.rig = rigForHour(this.palette, this.env.timeOfDay);
    this.rigFrom = this.rig;
    this.rigTarget = this.rig;
    this.snowTarget = this.snowFor(this.env);
    this.snow = this.snowTarget;
    bumpCounter("views", 1);
    bumpCounter("created", 1);
    this.api = this.buildApi();
    if (typeof window !== "undefined" && window.__bpDebug) window.__bpDebug.view = this.api;
    if (!opts.headless) void this.init();
  }

  // ------------------------------------------------------------------------------------- setup

  private async init(): Promise<void> {
    this.emitProgress("device", "Starting the renderer", 0.02);
    let device: pc.GraphicsDevice;
    try {
      device = await pc.createGraphicsDevice(this.canvas, { deviceTypes: [pc.DEVICETYPE_WEBGL2], antialias: true, alpha: false, powerPreference: "high-performance" } as unknown as Parameters<typeof pc.createGraphicsDevice>[1]);
    } catch (err) {
      this.events.emit("error", { message: `This browser could not start 3D graphics (${String((err as Error)?.message ?? err)}).` });
      return;
    }
    if (this.disposed) {
      this.destroyDevice(device);
      return;
    }
    this.device = device;
    bumpCounter("contexts", 1);
    device.maxPixelRatio = Math.min(typeof window !== "undefined" ? window.devicePixelRatio : 1, this.quality === "pretty" ? 2 : this.quality === "smooth" ? 1 : 1.5);
    const app = new pc.AppBase(this.canvas);
    const ao = new pc.AppOptions();
    ao.graphicsDevice = device;
    ao.componentSystems = [pc.RenderComponentSystem, pc.CameraComponentSystem, pc.LightComponentSystem];
    ao.resourceHandlers = [pc.TextureHandler, pc.ContainerHandler];
    app.init(ao);
    app.setCanvasFillMode(pc.FILLMODE_NONE);
    app.setCanvasResolution(pc.RESOLUTION_AUTO);
    this.app = app;
    this.resize();
    const host = this.canvas.parentElement ?? this.canvas;
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => this.resize());
      ro.observe(host);
      this.d.add(() => ro.disconnect());
    }
    this.d.listen(window, "resize", () => this.resize());

    // Layers: sky first (behind everything), gizmo last (clears depth), outline (not on camera).
    const layers = app.scene.layers;
    this.skyLayer = new pc.Layer({ name: "Sky" });
    layers.insert(this.skyLayer, 0);
    this.gizmoLayer = new pc.Layer({ name: "Gizmo", clearDepthBuffer: true } as unknown as { name: string });
    this.gizmoLayer.clearDepthBuffer = true;
    layers.push(this.gizmoLayer);
    this.outlineLayer = new pc.Layer({ name: "OutlineLayer" });
    layers.push(this.outlineLayer);
    const worldLayer = layers.getLayerByName("World") as pc.Layer;
    const immediate = layers.getLayerByName("Immediate") as pc.Layer;
    const uiLayer = layers.getLayerByName("UI") as pc.Layer;
    const depth = layers.getLayerByName("Depth");

    const camera = new pc.Entity("camera");
    camera.addComponent("camera", {
      fov: 55,
      nearClip: 0.1,
      farClip: 3200,
      clearColor: new pc.Color(0.5, 0.4, 0.5),
      toneMapping: pc.TONEMAP_LINEAR,
      gammaCorrection: pc.GAMMA_SRGB,
      layers: [this.skyLayer.id, worldLayer.id, ...(depth ? [depth.id] : []), immediate.id, uiLayer.id, this.gizmoLayer.id],
    });
    app.root.addChild(camera);
    this.cameraEntity = camera;

    const sun = new pc.Entity("sun");
    sun.addComponent("light", {
      type: "directional",
      intensity: 1.2,
      castShadows: this.quality !== "smooth",
      shadowResolution: this.quality === "pretty" ? 2048 : 1024,
      shadowDistance: 80,
      // Low sunset key light hits big walls at grazing angles: generous biases avoid acne bands.
      shadowBias: 0.45,
      normalOffsetBias: 0.32,
      shadowType: this.quality === "pretty" ? pc.SHADOW_PCF5_32F : pc.SHADOW_PCF3_32F,
    });
    app.root.addChild(sun);
    this.sun = sun;
    const fill = new pc.Entity("fill");
    fill.addComponent("light", { type: "directional", intensity: 0.25, castShadows: false });
    app.root.addChild(fill);
    this.fill = fill;
    const skyFill = new pc.Entity("sky-fill");
    skyFill.addComponent("light", { type: "directional", intensity: 0.3, castShadows: false });
    skyFill.setEulerAngles(0, 0, 0);
    app.root.addChild(skyFill);
    this.skyFill = skyFill;
    app.scene.fog.type = pc.FOG_LINEAR;

    const res = this.res;
    this.sky = new Sky(app, res, this.skyLayer.id);
    this.terrainView = new TerrainView(app, res);
    this.entities = new EntityView(app, res, this.opts.meshes, () => this.palette.albedos);
    this.entities.onVisual = (id) => this.refreshOutline(id);
    this.instances = new InstanceView(app, res, this.opts.meshes, () => this.palette.albedos);
    this.avatars = new AvatarView(app, res, () => this.palette, this.opts.labelHost ?? null);
    this.overlays = new Overlays(app, res);
    this.gizmo = new Gizmo(app, res, this.gizmoLayer.id);
    this.weather = new WeatherVfx(app, res);
    this.glints = new Glints(app, res);
    try {
      this.outline = new pc.OutlineRenderer(app, this.outlineLayer);
    } catch (err) {
      console.warn("outline renderer unavailable", err);
    }

    this.input = new InputController(this.canvas, {
      command: (cmd, e) => this.onCommand(cmd, e),
      // Third-person action convention: mouse right turns the view right (yaw decreases: protocol
      // yaw 90 faces +X, the left of +Z), mouse up looks up (pitch decreases).
      look: (dx, dy) => this.cam.look(-dx * 0.22, dy * 0.18),
      zoom: (f) => this.cam.zoom(f),
      click: (p) => this.onClick(p),
      dragStart: (p) => this.onDragStart(p),
      dragMove: (p) => this.onDragMove(p),
      dragEnd: (p, c) => this.onDragEnd(p, c),
      hover: (p) => {
        this.pendingHover = p;
        if (!p) this.setHover(null);
      },
      pointerLockChange: (locked) => this.events.emit("pointerLock", { locked }),
      keysCleared: () => undefined,
      altWheel: (dir) => {
        this.brushRadius = Math.max(1, Math.min(12, this.brushRadius + dir));
        this.events.emit("announce", { text: `Brush ${this.brushRadius} m` });
      },
    });
    this.input.setMode(this.mode);
    this.input.setEnabled(this.inputEnabled);

    app.on("update", (dt: number) => this.frame(dt));
    app.start();

    // Content.
    const snap = this.opts.world.snapshot();
    this.emitProgress("terrain", "Shaping the island", 0.08);
    this.terrain = getTerrain(snap.terrain.descriptor, snap.terrain.edits);
    const hf = this.terrain.heightfield;
    await this.terrainView.build(hf, this.colourContext(), (f) => this.emitProgress("terrain", "Shaping the island", 0.1 + f * 0.5), () => this.disposed);
    if (this.disposed) return;
    this.buildWater(hf);
    this.overlays.setHeightfield(hf);
    this.emitProgress("objects", "Placing things", 0.62);
    // Re-read the world now: while the terrain was building (seconds), entities may have changed and
    // instanced batches finished loading, and their events had no listener yet. Reading the live
    // snapshot and subscribing in the same task leaves no gap (decoration used to stay missing until
    // its batch next changed).
    const live = this.opts.world.snapshot();
    this.env = live.environment;
    this.revision = Math.max(this.revision, live.revision);
    this.entities.setAll(live.entities);
    this.instances.setAll(live.instanceBatches);
    this.unsubWorld = this.opts.world.subscribe((e) => this.onWorldEvent(e));
    // The server chooses the facing of a first appearance (rooms/spawn-facing.ts). Our seat row often
    // lands after this load, so the camera started at yaw 0 and the first idle input sent 0 back,
    // overwriting it (live: server 100 deg, client 0). The first seat snap turns the view to the
    // server's facing, unless the person already turned the camera themselves.
    let firstSnap = true;
    let yaw0 = Number.NaN;
    this.unsubPlayers = this.opts.players.subscribe((e) => {
      if (e.type !== "teleport") return;
      const pose = this.opts.players.local(1);
      this.cam.snapTo(pose.position);
      if (firstSnap) {
        firstSnap = false;
        if (this.cam.yaw === yaw0) {
          this.cam.reset(pose.yawDeg, true);
          this.facingYaw = null;
        }
      }
    });
    this.applyEnvironment(this.env, true);
    const pose = this.opts.players.local(1);
    this.cam.reset(pose.yawDeg, true);
    yaw0 = this.cam.yaw;
    this.cam.snapTo(pose.position);
    // Wait for meshes (GLB parses are async) with honest progress, max 10 s.
    const total = Math.max(1, this.entities.pendingLoads);
    const t0 = performance.now();
    while (!this.disposed && this.entities.pendingLoads > 0 && performance.now() - t0 < 10000) {
      this.emitProgress("objects", "Placing things", 0.62 + (1 - this.entities.pendingLoads / total) * 0.33);
      await new Promise((r) => setTimeout(r, 30));
    }
    if (this.disposed) return;
    this.emitProgress("ready", "Ready", 1);
    this.ready = true;
    this.events.emit("ready", { ms: Math.round(performance.now() - this.startedAt) });
  }

  private emitProgress(stage: WorldViewEvents["progress"]["stage"], label: string, fraction: number): void {
    if (!this.disposed) this.events.emit("progress", { stage, label, fraction });
  }

  private resize(): void {
    if (!this.app) return;
    const host = this.canvas.parentElement ?? this.canvas;
    const w = Math.max(1, host.clientWidth || this.canvas.clientWidth || 1);
    const h = Math.max(1, host.clientHeight || this.canvas.clientHeight || 1);
    this.canvasSize = { w, h };
    this.app.resizeCanvas(w, h);
  }

  private colourContext() {
    return {
      albedos: this.palette.albedos,
      surfaceEnv: {
        waterLevel: this.env.waterLevel,
        ...(this.terrain?.landmarks.lakeCentre && this.terrain.landmarks.lakeSurface !== null && this.terrain.landmarks.lakeRadius !== null
          ? { waterBodies: [{ centre: [this.terrain.landmarks.lakeCentre[0], this.terrain.landmarks.lakeCentre[2]] as [number, number], radius: this.terrain.landmarks.lakeRadius, level: this.terrain.landmarks.lakeSurface }] }
          : {}),
      },
      waterLevel: this.env.waterLevel,
      seed: this.terrain?.features.seed ?? 1,
    };
  }

  private buildWater(hf: Heightfield): void {
    if (!this.app) return;
    const lm = this.terrain?.landmarks;
    const lakeExclude = lm?.lakeCentre && lm.lakeRadius ? [{ centre: [lm.lakeCentre[0], lm.lakeCentre[2]] as [number, number], radius: lm.lakeRadius * 0.9 }] : [];
    const half = Math.max(320, hf.size / 2 + 64);
    this.sea = new WaterBody(this.app, this.res, hf, { name: "sea", level: this.env.waterLevel, centre: [0, 0], halfExtent: half, spacing: this.quality === "smooth" ? 8 : 5, cullDryAbove: 1.5, exclude: lakeExclude, hasGlints: true });
    if (lm?.lakeCentre && lm.lakeSurface !== null && lm.lakeRadius !== null) {
      const r = lm.lakeRadius * 1.25;
      this.lake = new WaterBody(this.app, this.res, hf, { name: "lake", level: lm.lakeSurface, centre: [lm.lakeCentre[0], lm.lakeCentre[2]], halfExtent: r, spacing: 2.5, radius: r, cullDryAbove: 0.6 });
    }
    this.ocean = new OuterOcean(this.app, this.res, this.env.waterLevel, half, 2600);
  }

  private destroyDevice(device: pc.GraphicsDevice): void {
    const gl = (device as unknown as { gl?: WebGL2RenderingContext }).gl;
    try {
      device.destroy();
    } catch {
      /* ignore */
    }
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }

  // ------------------------------------------------------------------------------------- world events

  private onWorldEvent(e: WorldEvent): void {
    if (!this.entities || !this.instances) return;
    switch (e.type) {
      case "entity.add":
        this.entities.add(e.entity);
        break;
      case "entity.update":
        this.entities.update(e.entity);
        if (this.gizmoTarget?.id === e.entity.id && !this.gizmo?.dragging) this.attachGizmo();
        this.refreshTargetsLabels();
        break;
      case "entity.remove":
        this.entities.remove(e.id);
        if (this.selection.includes(e.id)) {
          this.selection = this.selection.filter((x) => x !== e.id);
          this.targetList = this.targetList.filter((t) => !(t.kind === "object" && t.entityId === e.id));
          this.emitSelection();
        }
        this.outlined.delete(e.id);
        this.syncOutlines();
        break;
      case "environment":
        this.applyEnvironment(e.environment, false);
        break;
      case "terrain": {
        const snap = this.opts.world.snapshot();
        this.terrain = getTerrain(snap.terrain.descriptor, e.edits);
        this.terrainView?.rebuild(this.terrain.heightfield, e.dirty, this.colourContext());
        this.overlays?.setHeightfield(this.terrain.heightfield);
        break;
      }
      case "instances.set":
        void this.instances.set(e.batch);
        break;
      case "instances.remove":
        this.instances.remove(e.batchId);
        break;
      case "revision":
        this.revision = e.revision;
        break;
    }
  }

  private snowFor(env: Environment): number {
    return env.weather.kind === "snow" ? Math.min(1, env.weather.intensity / 0.3) : 0;
  }

  private applyEnvironment(env: Environment, instant: boolean): void {
    const prevHour = this.env.timeOfDay;
    this.env = env;
    const target = rigForHour(this.palette, env.timeOfDay);
    if (instant || this.motionScale === 0) {
      this.rig = target;
      this.rigT = 1;
    } else if (prevHour !== env.timeOfDay || JSON.stringify(target) !== JSON.stringify(this.rigTarget)) {
      this.rigFrom = this.rig;
      this.rigT = 0;
    }
    this.rigTarget = target;
    this.snowTarget = this.snowFor(env);
    if (instant || this.motionScale === 0) this.snow = this.snowTarget;
    const frozen = env.weather.kind === "snow" && env.weather.intensity >= 0.5;
    this.lake?.setFrozen(frozen, this.palette.albedos.ice);
    this.weather?.set(env.weather.kind === "snow" ? "snow" : env.weather.kind === "rain" ? "rain" : "none", env.weather.intensity * (this.motionScale === 0 ? 0.35 : 1));
    this.applyRig(this.rig);
    this.events.emit("environment", { environment: env });
  }

  private applyRig(rig: Rig): void {
    if (!this.app || !this.sun || !this.fill || !this.cameraEntity) return;
    const nf = nightFactorForHour(this.env.timeOfDay);
    this.sky?.setRig(rig, nf);
    // The sky draws the sun disc at the token elevation; the key light is raised for low suns so
    // flat ground still catches warm light at sunset (N.L about 0.5) instead of going flat olive.
    const keyElevation = rig.sunElevation < 45 ? 22 + rig.sunElevation * 0.8 : rig.sunElevation;
    const sd = sunDirection(keyElevation, rig.sunAzimuth);
    // Directional lights shine along local -Y. lookAt aims -Z at -sunDir; +90 about X turns -Y onto it
    // (it was -90, which lit the world from below: olive ground and terrain shadows striping the castle).
    this.sun.lookAt(-sd[0] * 10 + 0, -sd[1] * 10, -sd[2] * 10);
    this.sun.rotateLocal(90, 0, 0);
    const sl = hexToRgb(rig.sunLight);
    this.sun.light!.color = new pc.Color(sl[0], sl[1], sl[2]);
    // Token intensities are perceptual; the 1.1 gain is the renderer's exposure for linear lighting.
    this.sun.light!.intensity = rig.sunIntensity * LIGHT_GAIN;
    const fd = sunDirection(25, rig.sunAzimuth + 180);
    this.fill.lookAt(-fd[0] * 10, -fd[1] * 10, -fd[2] * 10);
    this.fill.rotateLocal(90, 0, 0);
    const g = hexToRgb(rig.ambientGround);
    this.fill.light!.color = new pc.Color(g[0], g[1], g[2]);
    this.fill.light!.intensity = 0.36 * rig.ambientIntensity * LIGHT_GAIN;
    // Hemisphere: upward faces get the sky colour from above (shadows stay violet, never black),
    // the constant ambient carries the rest. Token colours are sRGB and get linearised, which
    // crushes a 0.62 ambient, so the ambient is boosted while keeping the rig's hue.
    const sk = hexToRgb(rig.ambientSky);
    if (this.skyFill?.light) {
      this.skyFill.light.color = new pc.Color(sk[0], sk[1], sk[2]);
      this.skyFill.light.intensity = 0.2 * rig.ambientIntensity * LIGHT_GAIN;
    }
    const amb = scaleRgb(mixRgb(sk, hexToRgb(rig.ambientGround), 0.4), Math.min(1.0, rig.ambientIntensity * 1.35));
    this.app.scene.ambientLight = new pc.Color(amb[0], amb[1], amb[2]);
    // Fog: weather pulls it in.
    const w = this.env.weather;
    const fogEndScale = w.kind === "fog" ? 1 - 0.75 * w.intensity : w.kind === "snow" ? 1 - 0.45 * w.intensity : w.kind === "rain" ? 1 - 0.35 * w.intensity : 1;
    // Fog fades towards the horizon colour (never black): token fog leaning to the sky horizon.
    let fogCol = mixRgb(hexToRgb(rig.fog), hexToRgb(rig.skyHorizon), 0.35);
    if (w.kind === "snow") fogCol = mixRgb(fogCol, [0.92, 0.92, 0.96], 0.35 * w.intensity);
    if (w.kind === "rain") fogCol = mixRgb(fogCol, [0.55, 0.58, 0.66], 0.3 * w.intensity);
    const fog = this.app.scene.fog;
    fog.color = new pc.Color(fogCol[0], fogCol[1], fogCol[2]);
    fog.start = rig.fogStart * Math.max(0.3, fogEndScale);
    fog.end = rig.fogEnd * fogEndScale;
    this.cameraEntity.camera!.clearColor = new pc.Color(fogCol[0], fogCol[1], fogCol[2]);
    const ice = this.palette.albedos.ice;
    // A re-themed world brings its own water colour (environment.waterColour).
    const waterRig = withWaterColour(rig, (this.env as { waterColour?: string }).waterColour);
    this.sea?.setRig(waterRig, ice);
    this.lake?.setRig(waterRig, ice);
    this.ocean?.setRig(waterRig);
  }

  // ------------------------------------------------------------------------------------- frame

  /** Avatar facing in Play (null = follow the camera). */
  private facingYaw: number | null = null;

  /**
   * Play on foot (not riding, not flying): movement is camera-relative (W = away from the camera)
   * and the avatar turns to face where it walks, like a third-person action game. The simulation
   * faces the avatar along the input yaw, so the sent yaw is the (smoothly turning) facing and the
   * move vector is re-expressed in that frame, keeping the walk direction exact while it turns.
   * Build, flight and mounts keep the camera-facing input (mount steering uses move[0]).
   */
  private facingInput(move: [number, number], dt: number): { move: [number, number]; yawDeg: number } {
    const camYaw = this.cam.yaw;
    const riding = this.opts.players.riding?.() ?? null;
    if (this.mode !== "play" || this.flying || riding) {
      this.facingYaw = null;
      return { move, yawDeg: wrapDeg(camYaw) };
    }
    if (this.facingYaw === null) this.facingYaw = this.opts.players.local(1).yawDeg;
    const [mx, mz] = move;
    const mag = Math.min(1, Math.hypot(mx, mz));
    if (mag < 1e-3) return { move: [0, 0], yawDeg: wrapDeg(this.facingYaw) };
    const c = (camYaw * Math.PI) / 180;
    // World XZ direction: forward (sin, cos) and right (-cos, sin) of the camera yaw.
    const wx = mz * Math.sin(c) - mx * Math.cos(c);
    const wz = mz * Math.cos(c) + mx * Math.sin(c);
    const want = (Math.atan2(wx, wz) * 180) / Math.PI;
    let d = (want - this.facingYaw) % 360;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    const maxTurn = this.motionScale === 0 ? 360 : 720 * dt;
    this.facingYaw = wrapDeg(this.facingYaw + Math.max(-maxTurn, Math.min(maxTurn, d)));
    const f = (this.facingYaw * Math.PI) / 180;
    // Same world vector in the facing frame: forward = w . fwd(f), strafe = w . right(f).
    const fwd = wx * Math.sin(f) + wz * Math.cos(f);
    const strafe = -wx * Math.cos(f) + wz * Math.sin(f);
    const l = Math.hypot(fwd, strafe) || 1;
    return { move: [(strafe / l) * mag, (fwd / l) * mag], yawDeg: this.facingYaw };
  }

  private frame(dt: number): void {
    if (this.disposed || !this.app || !this.cameraEntity) return;
    const t0 = performance.now();
    dt = Math.min(dt, 0.1);
    this.time += dt;
    const ms = this.motionScale;
    const camComp = this.cameraEntity.camera!;

    // Fixed-rate input frames.
    const step = this.opts.input.stepSeconds;
    if (!this.inputClock || this.inputClock.step !== step) this.inputClock = new InputClock(step);
    for (let steps = this.inputClock.advance(dt); steps > 0; steps--) {
      const m = this.input?.movement() ?? { move: [0, 0] as [number, number], jump: false, sprint: false, flyUp: false, flyDown: false, interact: false };
      const { move, yawDeg } = this.facingInput(m.move, step);
      this.opts.input.send({ seq: this.seq++, dt: step, move, yawDeg, jump: m.jump, sprint: m.sprint, flyUp: m.flyUp, flyDown: m.flyDown, interact: m.interact });
    }
    const pose = this.opts.players.local(this.inputClock.alpha);
    const hf = this.terrain?.heightfield ?? null;
    const riding = this.opts.players.riding?.() ?? null;
    this.cam.setFraming(riding?.kind ?? "none");
    // Flight can end without F (mounting, landing with C): keep the HUD / key mapping in step.
    if (this.flying && !pose.flying && this.time - this.flightToggledAt > 0.6) {
      this.flying = false;
      if (this.input) this.input.flying = false;
      this.events.emit("flight", { flying: false });
    }
    const cp = this.cam.update(dt, pose.position, hf, ms, this.cameraBlocker);
    this.cameraEntity.setPosition(cp.position[0], cp.position[1], cp.position[2]);
    this.cameraEntity.lookAt(cp.target[0], cp.target[1], cp.target[2]);

    // Environment transitions (4 s; instant under reduced motion).
    if (this.rigT < 1) {
      this.rigT = ms === 0 ? 1 : Math.min(1, this.rigT + dt / 4);
      const e = this.rigT * this.rigT * (3 - 2 * this.rigT);
      this.rig = lerpRig(this.rigFrom, this.rigTarget, e);
      this.applyRig(this.rig);
    }
    if (this.snow !== this.snowTarget) {
      const rate = ms === 0 ? 1 : dt / 6;
      this.snow = this.snow < this.snowTarget ? Math.min(this.snowTarget, this.snow + rate) : Math.max(this.snowTarget, this.snow - rate);
    }
    this.terrainView?.setSnow(this.snow);

    // Avatars.
    const identity = this.opts.players.identity();
    const states: AvatarState[] = [
      { id: identity.id, name: `${identity.name}`, look: identity.look, position: pose.position, yawDeg: pose.yawDeg, speed: Math.hypot(pose.velocity[0], pose.velocity[2]), grounded: pose.grounded || pose.flying, sprinting: pose.sprinting, typing: this.localTyping, disconnected: false, local: true },
    ];
    const remotes = this.opts.players.remotes(performance.now());
    const pointers: PointerMarker[] = [];
    for (const r of remotes) {
      states.push({ id: r.id, name: r.name, look: r.look, position: r.position, yawDeg: r.yawDeg, speed: r.speed, grounded: r.grounded, sprinting: r.speed > 6, typing: r.typing, disconnected: r.disconnected ?? false, local: false, pointing: r.pointing !== null });
      if (r.pointing) {
        const y = (r.yawDeg * Math.PI) / 180;
        pointers.push({ id: r.id, from: [r.position[0] + Math.sin(y) * 0.45 + Math.cos(y) * 0.45, r.position[1] + 0.75, r.position[2] + Math.cos(y) * 0.45 - Math.sin(y) * 0.45], to: r.pointing, colour: playerColour(this.palette, r.look.colourSlot).colour });
      }
    }
    this.avatars?.sync(states);
    const labels = this.avatars?.update(dt, this.time, ms, camComp, hf, this.canvasSize) ?? [];
    this.lastLabels = labels.map((l) => ({ id: l.id, mode: l.mode }));
    this.overlays?.setPointers(pointers);

    // Hover picking (once per frame at most).
    if (this.pendingHover && !this.gizmo?.dragging) {
      const p = this.pendingHover;
      this.pendingHover = null;
      const gh = this.gizmo?.attached ? this.gizmo.hitTest(p.x, p.y, camComp) : null;
      this.gizmo?.setHover(gh);
      if (!gh) this.hoverAt(p.x, p.y);
      else this.setHover(null);
    }

    // World systems.
    const camPos = this.cameraEntity.getPosition();
    const camV: Vec3 = [camPos.x, camPos.y, camPos.z];
    this.entities?.tick(dt, camV, this.opts.players.entityStates?.(performance.now()) ?? null, ms);
    this.instances?.update(camV);
    setFlowTime(this.app.graphicsDevice, performance.now() / 1000);
    this.sky?.update(camPos, dt, ms);
    this.sea?.update(this.time, ms);
    this.lake?.update(this.time, ms);
    this.glints?.update(camPos, this.rig, this.env.waterLevel, this.time, ms, (x, z) => !hf || !isInsideTerrain(hf, x, z) || heightAt(hf, x, z) < this.env.waterLevel - 0.3);
    const right = this.cameraEntity.right;
    const wind = this.env.wind;
    const wr = (wind.directionDeg * Math.PI) / 180;
    this.weather?.update(camPos, right, dt, this.time, ms, [Math.sin(wr) * wind.speed, Math.cos(wr) * wind.speed]);
    this.overlays?.update(this.time, ms);
    this.gizmo?.update(camComp, this.canvasSize.h);
    if (this.outline && this.outlined.size > 0) {
      const immediate = this.app.scene.layers.getLayerByName("Immediate");
      if (immediate) this.outline.frameUpdate(this.cameraEntity, immediate, false);
    }

    // Stats.
    const frameMs = performance.now() - t0;
    this.frameTimes.push(dt * 1000);
    if (this.frameTimes.length > 60) this.frameTimes.shift();
    if (this.time - this.lastStatsEmit > 0.5) {
      this.lastStatsEmit = this.time;
      const avg = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
      const stats = (this.app as unknown as { stats?: { drawCalls?: { total?: number }; frame?: { triangles?: number } } }).stats;
      const vram = (this.app.graphicsDevice as unknown as { _vram?: { tex?: number; vb?: number; ib?: number } })._vram;
      this.stats = {
        fps: Math.round(1000 / Math.max(1, avg)),
        frameMs: Math.round(avg * 10) / 10,
        drawCalls: stats?.drawCalls?.total ?? 0,
        // Release builds of PlayCanvas leave frame.triangles at 0 (profiler only); count the enabled scene instead.
        triangles: stats?.frame?.triangles || this.sceneTriangles(),
        vramMB: vram ? Math.round((((vram.tex ?? 0) + (vram.vb ?? 0) + (vram.ib ?? 0)) / 1048576) * 10) / 10 : 0,
      };
      this.events.emit("frame", this.stats);
    }
    void frameMs;
  }

  /** Triangles in enabled render components (before frustum culling; instanced meshes count every instance). */
  private sceneTriangles(): number {
    let tris = 0;
    const app = this.app;
    if (!app) return 0;
    for (const r of app.root.findComponents("render") as pc.RenderComponent[]) {
      if (!r.enabled || !(r.entity as unknown as { _enabledInHierarchy: boolean })._enabledInHierarchy) continue;
      for (const mi of r.meshInstances) {
        if (!mi.visible) continue;
        const prim = mi.mesh?.primitive?.[0];
        if (!prim || prim.type !== pc.PRIMITIVE_TRIANGLES) continue;
        tris += Math.floor(prim.count / 3) * Math.max(1, mi.instancingCount);
      }
    }
    return tris;
  }

  // ------------------------------------------------------------------------------------- picking

  private rayAt(x: number, y: number): { origin: Vec3; dir: Vec3 } | null {
    const cam = this.cameraEntity?.camera;
    if (!cam) return null;
    const a = cam.screenToWorld(x, y, cam.nearClip, new pc.Vec3());
    const b = cam.screenToWorld(x, y, 1000, new pc.Vec3());
    const d = b.clone().sub(a).normalize();
    return { origin: [a.x, a.y, a.z], dir: [d.x, d.y, d.z] };
  }

  private pickAt(x: number, y: number, opts: { entities?: boolean; instances?: boolean; exclude?: string } = {}): { kind: "entity" | "instance" | "terrain" | "water"; point: Vec3; normal: Vec3; id: string | null; name?: string } | null {
    const ray = this.rayAt(x, y);
    if (!ray) return null;
    this.lastRay = { origin: ray.origin, direction: ray.dir };
    const hf = this.terrain?.heightfield ?? null;
    let best: { kind: "entity" | "instance" | "terrain" | "water"; point: Vec3; normal: Vec3; id: string | null; distance: number; name?: string } | null = null;
    if (hf) {
      const h = raycastTerrain(hf, ray.origin, ray.dir, 900);
      if (h) best = { kind: "terrain", point: h.point, normal: h.normal, id: null, distance: h.distance };
    }
    // Water plane (sea) when the ray reaches it before the terrain.
    if (ray.dir[1] < -1e-4) {
      const t = (this.env.waterLevel - ray.origin[1]) / ray.dir[1];
      if (t > 0 && (!best || t < best.distance)) {
        const p: Vec3 = [ray.origin[0] + ray.dir[0] * t, this.env.waterLevel, ray.origin[2] + ray.dir[2] * t];
        best = { kind: "water", point: p, normal: [0, 1, 0], id: null, distance: t };
      }
    }
    if (opts.entities !== false && this.entities) {
      const e = this.entities.pick(ray.origin, ray.dir, best?.distance ?? 900, opts.exclude ? (en) => en.id !== opts.exclude && en.parent !== opts.exclude : undefined);
      if (e && (!best || e.distance <= best.distance)) best = { kind: "entity", point: e.point, normal: e.normal, id: e.id, distance: e.distance };
    }
    if (opts.instances !== false && this.instances) {
      const i = this.instances.pick(ray.origin, ray.dir, best?.distance ?? 900);
      if (i && (!best || i.distance <= best.distance)) best = { kind: "instance", point: i.point, normal: i.normal, id: `${i.batchId}#${i.index}`, distance: i.distance, name: i.name };
    }
    if (best) {
      this.lastHit = { point: best.point, normal: best.normal, kind: best.kind === "instance" ? "terrain" : best.kind, entityId: best.kind === "entity" ? best.id : null };
    }
    return best;
  }

  private hoverAt(x: number, y: number): void {
    const hit = this.mode === "build" ? this.pickAt(x, y) : null;
    if (!hit) {
      this.setHover(null);
      return;
    }
    if (hit.kind === "entity" && hit.id) {
      const e = this.entities?.get(hit.id);
      this.setHover(hit.id);
      this.events.emit("hover", { kind: "entity", id: hit.id, label: e?.name ?? null, author: e ? authorText(e, this.opts.userName) : null, x, y });
    } else if (hit.kind === "instance") {
      this.setHover(null);
      this.events.emit("hover", { kind: "instance", id: hit.id, label: hit.name ?? null, author: null, x, y });
    } else {
      this.setHover(null);
      this.events.emit("hover", { kind: hit.kind, id: null, label: null, author: null, x, y });
    }
  }

  private setHover(id: string | null): void {
    if (id === this.hoverId) return;
    this.hoverId = id;
    if (id === null) this.events.emit("hover", { kind: null, id: null, label: null, author: null, x: 0, y: 0 });
    this.syncOutlines();
  }

  // ------------------------------------------------------------------------------------- outlines

  private desiredOutlines(): Map<string, string> {
    const m = new Map<string, string>();
    for (const r of this.remoteSelections) for (const id of r.ids) m.set(id, r.colour);
    const mine = playerColour(this.palette, this.opts.players.identity().look.colourSlot).colour;
    for (const id of this.selection) m.set(id, mine);
    if (this.hoverId && !m.has(this.hoverId)) m.set(this.hoverId, "#FFF6E9");
    return m;
  }

  private syncOutlines(): void {
    if (!this.outline || !this.entities) return;
    const want = this.desiredOutlines();
    for (const [id, col] of this.outlined) {
      if (want.get(id) !== col) {
        const node = this.entities.node(id);
        if (node) this.outline.removeEntity(node);
        this.outlined.delete(id);
      }
    }
    for (const [id, col] of want) {
      if (this.outlined.get(id) === col) continue;
      const node = this.entities.node(id);
      if (!node) continue;
      const c = hexToRgb(col);
      this.outline.addEntity(node, new pc.Color(c[0], c[1], c[2]));
      this.outlined.set(id, col);
    }
  }

  private refreshOutline(id: string): void {
    if (!this.outline || !this.entities) return;
    const col = this.outlined.get(id);
    if (!col) return;
    const node = this.entities.node(id);
    if (!node) return;
    this.outline.removeEntity(node);
    const c = hexToRgb(col);
    this.outline.addEntity(node, new pc.Color(c[0], c[1], c[2]));
  }

  // ------------------------------------------------------------------------------------- targets

  private namingContext(): NamingContext {
    const things: NamedThing[] = [];
    for (const e of this.entities?.all() ?? []) {
      const p = this.entities?.worldPosition(e.id);
      if (p) things.push({ id: e.id, name: e.name, kind: e.type, position: p });
    }
    const lm = this.terrain?.landmarks;
    if (lm) {
      if (lm.lakeCentre) things.push({ id: "lm:lake", name: "Lake", kind: "lake", position: lm.lakeCentre, landmark: true, radius: lm.lakeRadius ?? 10 });
      things.push({ id: "lm:hill", name: "Hill", kind: "hill", position: lm.hilltop, landmark: true, radius: 14 });
      things.push({ id: "lm:village", name: "Village", kind: "village", position: lm.villageSite, landmark: true, radius: 12 });
      lm.forestSites.forEach((f, i) => things.push({ id: `lm:forest${i}`, name: "Forest", kind: "forest", position: f, landmark: true, radius: 10 }));
      lm.beach.forEach((b, i) => things.push({ id: `lm:beach${i}`, name: "Beach", kind: "beach", position: b, landmark: true, radius: 8 }));
    }
    const pose = this.opts.players.local(1);
    const camPos = this.cameraEntity?.getPosition();
    return { things, viewer: { position: camPos ? [camPos.x, camPos.y, camPos.z] : pose.position, yawDeg: this.cam.yaw }, centre: [0, 0] };
  }

  private objectTarget(id: string): Target | null {
    const e = this.entities?.get(id);
    const p = this.entities?.worldPosition(id);
    if (!e || !p) return null;
    return { kind: "object", id: `obj:${id}`, entityId: id, label: objectLabel({ id, name: e.name, type: e.type, position: p }, this.namingContext()), point: p };
  }

  private refreshTargetsLabels(): void {
    let changed = false;
    this.targetList = this.targetList.map((t) => {
      if (t.kind !== "object") return t;
      const n = this.objectTarget(t.entityId);
      if (n && n.label !== t.label) {
        changed = true;
        return n;
      }
      return t;
    });
    if (changed) this.events.emit("targets", { targets: this.targetList });
  }

  private emitSelection(): void {
    this.syncOutlines();
    this.attachGizmo();
    this.events.emit("selection", { ids: this.selection });
    this.events.emit("targets", { targets: this.targetList });
    this.syncMarkers();
  }

  private syncMarkers(): void {
    const colour = playerColour(this.palette, this.opts.players.identity().look.colourSlot).colour;
    const flags: FlagMarker[] = [];
    const areas: AreaOverlay[] = [];
    for (const t of this.targetList) {
      if (t.kind === "spot") flags.push({ id: t.id, position: t.point, colour });
      if (t.kind === "area") areas.push({ id: t.id, polygon: t.polygon, colour, style: "paint" });
    }
    this.overlays?.setFlags(flags);
    this.overlays?.setAreas(areas);
  }

  private selectIds(ids: readonly string[], additive: boolean): void {
    let next = additive ? [...this.selection] : [];
    for (const id of ids) {
      if (additive && next.includes(id)) next = next.filter((x) => x !== id);
      else if (!next.includes(id)) next.push(id);
    }
    this.selection = next;
    const keep = this.targetList.filter((t) => t.kind === "spot" || t.kind === "area");
    const objectTargets = next.map((id) => this.objectTarget(id)).filter((t): t is Target => t !== null);
    this.targetList = [...objectTargets, ...keep];
    this.emitSelection();
  }

  // ------------------------------------------------------------------------------------- pointer actions

  private onClick(p: PointerInfo): void {
    if (this.mode !== "build") return;
    const hit = this.pickAt(p.x, p.y);
    if (this.tool === "select") {
      if (hit?.kind === "entity" && hit.id) {
        // Double-click style: Alt selects the root assembly.
        let id = hit.id;
        if (p.alt) {
          let e = this.entities?.get(id);
          while (e?.parent && this.entities?.get(e.parent)) {
            id = e.parent;
            e = this.entities?.get(id);
          }
        }
        this.selectIds([id], p.shift);
      } else if (hit?.kind === "instance" && hit.id) {
        const label = spotLabel(hit.point, this.namingContext());
        const name = hit.name ?? "Thing";
        const t: Target = { kind: "spot", id: `spot:${hit.id}`, point: hit.point, normal: [0, 1, 0], facingDeg: null, label: `${name} ${label.startsWith("Spot ") ? label.slice(5) : `near ${label.toLowerCase()}`}`.slice(0, 28) };
        this.targetList = p.shift ? [...this.targetList.filter((x) => x.id !== t.id), t] : [t];
        if (!p.shift) this.selection = [];
        this.emitSelection();
      } else if (!p.shift) {
        this.selection = [];
        this.targetList = this.targetList.filter((t) => t.kind !== "object" && t.kind !== "group");
        this.emitSelection();
      }
    } else if (this.tool === "mark") {
      if (hit) this.addSpot(hit.point, hit.normal, null);
    }
  }

  private addSpot(point: Vec3, normal: Vec3, facingDeg: number | null): void {
    const label = spotLabel(point, this.namingContext());
    const t: Target = { kind: "spot", id: `spot:${createId("entity").slice(4, 14)}`, point, normal, facingDeg, label };
    this.targetList = [...this.targetList, t];
    this.emitSelection();
    this.events.emit("announce", { text: `Marked: ${label}` });
  }

  private onDragStart(p: PointerInfo): void {
    this.touchLookLast = p.pointerType === "touch" ? { x: p.x, y: p.y } : null;
    if (this.mode !== "build") return;
    const camComp = this.cameraEntity?.camera;
    if (!camComp) return;
    if (this.tool === "select" && this.gizmo?.attached && this.gizmoTarget) {
      let handle = this.gizmo.hitTest(p.x, p.y, camComp);
      if (!handle) {
        const hit = this.pickAt(p.x, p.y, { instances: false });
        if (hit?.kind === "entity" && hit.id === this.gizmoTarget.id && this.gizmo.mode === "move") handle = "ground";
      }
      if (handle) {
        const ray = this.rayAt(p.x, p.y);
        if (ray) this.gizmo.begin(handle, ray, [p.x, p.y], camComp);
        this.opts.edits?.beginDrag?.([this.gizmoTarget.id]);
        this.events.emit("gizmo", { mode: this.gizmo.mode, readout: "", x: p.x, y: p.y, atLimit: false, active: true });
        return;
      }
    }
    if (this.tool === "paint") {
      this.paintStamps = [];
      this.paintErase = p.shift;
      this.paintAt(p);
    } else if (this.tool === "group") {
      this.boxStart = p;
      this.lassoPts = p.alt ? [[p.x, p.y]] : null;
      this.events.emit("boxSelect", { rect: { x0: p.x, y0: p.y, x1: p.x, y1: p.y }, lasso: this.lassoPts });
    } else if (this.tool === "mark") {
      const hit = this.pickAt(p.x, p.y);
      this.markStart = hit ? { point: hit.point, normal: hit.normal } : null;
    }
  }

  private paintAt(p: PointerInfo): void {
    const hit = this.pickAt(p.x, p.y, { entities: false, instances: false });
    if (!hit) return;
    const last = this.paintStamps[this.paintStamps.length - 1];
    if (last && Math.hypot(last.x - hit.point[0], last.z - hit.point[2]) < this.brushRadius * 0.35) return;
    this.paintStamps.push({ x: hit.point[0], z: hit.point[2], r: this.brushRadius });
    const hull = hullOfStamps(this.paintStamps);
    if (this.paintErase) {
      // Eraser preview: a neutral dashed wash (spec 4.3 "Shift+drag erases").
      this.overlays?.setAreas([...this.targetList.filter((t): t is Extract<Target, { kind: "area" }> => t.kind === "area").map((t) => ({ id: t.id, polygon: t.polygon, colour: playerColour(this.palette, this.opts.players.identity().look.colourSlot).colour, style: "paint" as const })), { id: "erasing", polygon: hull, colour: "#FFFFFF", style: "paint", dashed: true }]);
      return;
    }
    this.overlays?.setAreas([...this.targetList.filter((t): t is Extract<Target, { kind: "area" }> => t.kind === "area").map((t) => ({ id: t.id, polygon: t.polygon, colour: playerColour(this.palette, this.opts.players.identity().look.colourSlot).colour, style: "paint" as const })), { id: "painting", polygon: hull, colour: playerColour(this.palette, this.opts.players.identity().look.colourSlot).colour, style: "paint", dashed: true }]);
  }

  private onDragMove(p: PointerInfo): void {
    const camComp = this.cameraEntity?.camera;
    if (!camComp) return;
    if (this.gizmo?.dragging && this.gizmoTarget) {
      const ray = this.rayAt(p.x, p.y);
      if (!ray) return;
      let surface: Vec3 | null = null;
      if (this.gizmo.dragHandle === "ground") {
        const hit = this.pickAt(p.x, p.y, { exclude: this.gizmoTarget.id, instances: false });
        surface = hit ? hit.point : null;
      }
      const r = this.gizmo.move(ray, [p.x, p.y], this.snapSettings, p.ctrl, surface, this.gizmoTarget.bottomOffset);
      if (r) {
        this.entities?.setTemporaryTransform(this.gizmoTarget.id, this.worldToLocal(this.gizmoTarget.id, r.world));
        this.events.emit("gizmo", { mode: this.gizmo.mode, readout: r.readout, x: p.x, y: p.y, atLimit: r.atLimit, active: true });
      }
      return;
    }
    if (this.tool === "paint") this.paintAt(p);
    else if (this.tool === "group" && this.boxStart) {
      if (this.lassoPts) {
        const last = this.lassoPts[this.lassoPts.length - 1];
        if (!last || Math.hypot(last[0] - p.x, last[1] - p.y) > 4) this.lassoPts.push([p.x, p.y]);
      }
      this.events.emit("boxSelect", { rect: { x0: this.boxStart.x, y0: this.boxStart.y, x1: p.x, y1: p.y }, lasso: this.lassoPts ? [...this.lassoPts] : null });
    }
    else if (p.pointerType === "touch" && (this.tool === "select" || this.mode === "play")) {
      // Spec 6.10: a one-finger drag that is not a tool gesture looks around.
      // Drag right looks right, like the mouse (see the `look` handler).
      if (this.touchLookLast) {
        const sens = this.input?.sensitivity ?? 1, inv = this.input?.invertY ? -1 : 1;
        this.cam.look(-(p.x - this.touchLookLast.x) * 0.3 * sens, (p.y - this.touchLookLast.y) * 0.22 * sens * inv);
      }
      this.touchLookLast = { x: p.x, y: p.y };
    }
  }
  private touchLookLast: { x: number; y: number } | null = null;

  private onDragEnd(p: PointerInfo, cancelled: boolean): void {
    this.touchLookLast = null;
    if (this.gizmo?.dragging && this.gizmoTarget) {
      const r = this.gizmo.end(cancelled);
      const id = this.gizmoTarget.id;
      this.events.emit("gizmo", { mode: this.gizmo.mode, readout: null, x: p.x, y: p.y, atLimit: false, active: false });
      if (!r) {
        this.entities?.setTemporaryTransform(id, null);
        this.opts.edits?.endDrag?.();
        this.attachGizmo();
        return;
      }
      void this.commitMove(id, this.worldToLocal(id, r.end)).finally(() => this.opts.edits?.endDrag?.());
      return;
    }
    if (this.tool === "paint") {
      const makeArea = (stamps: Stamp[], id: string): Extract<Target, { kind: "area" }> | null => {
        const poly = hullOfStamps(stamps);
        if (poly.length < 3) return null;
        const ctx = this.namingContext();
        const c = poly.reduce((a, q) => [a[0] + q[0] / poly.length, a[1] + q[1] / poly.length], [0, 0]);
        const hf = this.terrain?.heightfield;
        const y = hf && isInsideTerrain(hf, c[0], c[1]) ? heightAt(hf, c[0], c[1]) : 0;
        return { kind: "area", id, polygon: poly, areaM2: Math.round(polygonArea(poly)), label: areaLabel(poly, ctx, y) };
      };
      if (!cancelled && this.paintStamps.length > 0 && this.paintErase) {
        const eraser = this.paintStamps;
        let erased = 0;
        this.targetList = this.targetList.flatMap((t): Target[] => {
          if (t.kind !== "area") return [t];
          const stamps = this.areaStamps.get(t.id);
          if (!stamps) {
            // No brush history (e.g. restored target): erase it when the stroke touches it.
            if (eraser.some((e) => pointInPolygon2([e.x, e.z], t.polygon))) {
              erased++;
              return [];
            }
            return [t];
          }
          const left = eraseStamps(stamps, eraser);
          if (left.length === stamps.length) return [t];
          erased++;
          const next = left.length ? makeArea(left, t.id) : null;
          if (!next) {
            this.areaStamps.delete(t.id);
            return [];
          }
          this.areaStamps.set(t.id, left);
          return [next];
        });
        if (erased) this.events.emit("announce", { text: erased === 1 ? "Erased part of a painted area." : `Erased parts of ${erased} painted areas.` });
      } else if (!cancelled && this.paintStamps.length > 0) {
        const t = makeArea(this.paintStamps, `area:${createId("entity").slice(4, 14)}`);
        if (t) {
          this.areaStamps.set(t.id, [...this.paintStamps]);
          this.targetList = [...this.targetList, t];
        }
      }
      this.paintStamps = [];
      this.paintErase = false;
      this.emitSelection();
    } else if (this.tool === "group" && this.boxStart) {
      const b = this.boxStart;
      const lasso = this.lassoPts;
      this.boxStart = null;
      this.lassoPts = null;
      this.events.emit("boxSelect", { rect: null, lasso: null });
      if (cancelled) return;
      const ids = this.groupPick(lasso && lasso.length >= 3 ? { lasso } : { rect: [b.x, b.y, p.x, p.y] });
      if (ids.length === 0) return;
      this.selection = ids;
      const ents = ids.map((id) => this.entities!.get(id)!).filter(Boolean);
      const group: Target = { kind: "group", id: `group:${createId("entity").slice(4, 14)}`, entityIds: ids, label: groupLabel(ents.map((e) => ({ name: e.name, type: e.type }))) };
      this.targetList = [...this.targetList.filter((t) => t.kind === "spot" || t.kind === "area"), group];
      this.emitSelection();
    } else if (this.tool === "mark" && this.markStart) {
      const start = this.markStart;
      this.markStart = null;
      if (cancelled) return;
      const hit = this.pickAt(p.x, p.y, { entities: false, instances: false });
      const facing = hit ? (Math.atan2(hit.point[0] - start.point[0], hit.point[2] - start.point[2]) * 180) / Math.PI : null;
      this.addSpot(start.point, start.normal, facing);
    }
  }

  // ------------------------------------------------------------------------------------- gizmo + edits

  private worldTransformOf(id: string): Transform | null {
    const node = this.entities?.node(id);
    if (!node) return null;
    const p = node.getPosition();
    const q = node.getRotation();
    const s = node.getWorldTransform().getScale();
    return { position: [p.x, p.y, p.z], rotation: [q.x, q.y, q.z, q.w], scale: [s.x, s.y, s.z] };
  }

  private worldToLocal(id: string, w: Transform): Transform {
    const e = this.entities?.get(id);
    const parentNode = e?.parent ? this.entities?.node(e.parent) : undefined;
    if (!parentNode) return w;
    const inv = parentNode.getWorldTransform().clone().invert();
    const lp = inv.transformPoint(new pc.Vec3(w.position[0], w.position[1], w.position[2]), new pc.Vec3());
    const pq = parentNode.getRotation().clone().invert();
    const lq = pq.mul(new pc.Quat(w.rotation[0], w.rotation[1], w.rotation[2], w.rotation[3]));
    const ps = parentNode.getWorldTransform().getScale();
    return { position: [lp.x, lp.y, lp.z], rotation: [lq.x, lq.y, lq.z, lq.w], scale: [w.scale[0] / (ps.x || 1), w.scale[1] / (ps.y || 1), w.scale[2] / (ps.z || 1)] };
  }

  private attachGizmo(): void {
    if (!this.gizmo) return;
    const canEdit = this.opts.edits !== null && this.opts.edits.canEdit?.() !== false && this.mode === "build" && this.tool === "select";
    if (canEdit && this.selection.length === 1) {
      const id = this.selection[0]!;
      const e = this.entities?.get(id);
      const w = this.worldTransformOf(id);
      if (e && w) {
        this.gizmoTarget = { id, startLocal: e.transform, parent: e.parent, bottomOffset: -e.bounds.min[1] * w.scale[1] };
        this.gizmo.attach(w);
        return;
      }
    }
    this.gizmoTarget = null;
    this.gizmo.attach(null);
  }

  private proposal(changes: ClientProposal["changes"], label: string): ClientProposal | null {
    const edits = this.opts.edits;
    if (!edits) return null;
    const ctx = edits.context();
    return { schemaVersion: 1, operationId: createId("operation"), worldId: ctx.worldId, branchId: ctx.branchId, baseRevision: ctx.baseRevision, label: label.slice(0, 140), reads: [], changes } as ClientProposal;
  }

  private async submit(p: ClientProposal | null, label: string): Promise<EditResult> {
    const edits = this.opts.edits;
    if (!p || !edits) return NO_EDITS;
    let result: EditResult;
    try {
      result = await edits.propose(p);
    } catch (err) {
      result = { ok: false, kind: "unavailable", message: String((err as Error)?.message ?? err) };
    }
    if (!this.disposed) this.events.emit("edit", { result, label });
    return result;
  }

  private async commitMove(id: string, local: Transform): Promise<EditResult> {
    const e = this.entities?.get(id);
    if (!e) return NOTHING;
    const label = `Move ${e.name}`;
    const r = await this.submit(this.proposal([{ op: "move", id: id as Entity["id"], transform: roundTransform(local), before: { parent: e.parent, transform: e.transform } }], label), label);
    if (!r.ok) this.entities?.setTemporaryTransform(id, null);
    else this.events.emit("announce", { text: `${e.name} moved.` });
    this.attachGizmo();
    return r;
  }

  private async nudge(cmd: Command): Promise<void> {
    if (this.selection.length !== 1) return;
    const id = this.selection[0]!;
    const e = this.entities?.get(id);
    if (!e) return;
    const step = this.snapSettings.grid ?? 0.5;
    const t = structuredClone(e.transform) as Transform;
    let text = "";
    switch (cmd) {
      case "nudge.north":
        t.position[2] += step;
        text = `${step} m north`;
        break;
      case "nudge.south":
        t.position[2] -= step;
        text = `${step} m south`;
        break;
      case "nudge.east":
        t.position[0] += step;
        text = `${step} m east`;
        break;
      case "nudge.west":
        t.position[0] -= step;
        text = `${step} m west`;
        break;
      case "nudge.up":
        t.position[1] += step;
        text = `${step} m up`;
        break;
      case "nudge.down":
        t.position[1] -= step;
        text = `${step} m down`;
        break;
      case "nudge.rotLeft":
      case "nudge.rotRight": {
        const deg = (this.snapSettings.angle ?? 15) * (cmd === "nudge.rotLeft" ? 1 : -1);
        const h = (deg * Math.PI) / 360;
        const q = new pc.Quat(0, Math.sin(h), 0, Math.cos(h)).mul(new pc.Quat(t.rotation[0], t.rotation[1], t.rotation[2], t.rotation[3]));
        t.rotation = [q.x, q.y, q.z, q.w];
        text = `turned ${Math.abs(deg)} degrees`;
        break;
      }
      case "nudge.bigger":
      case "nudge.smaller": {
        const f = cmd === "nudge.bigger" ? 1.1 : 1 / 1.1;
        t.scale = [t.scale[0] * f, t.scale[1] * f, t.scale[2] * f];
        text = cmd === "nudge.bigger" ? "10% bigger" : "10% smaller";
        break;
      }
      default:
        return;
    }
    const r = await this.commitMove(id, t);
    if (r.ok) this.events.emit("announce", { text: `${e.name} ${cmd.startsWith("nudge.rot") || cmd.includes("bigger") || cmd.includes("smaller") ? text : `moved ${text}`}` });
  }

  private async duplicate(): Promise<EditResult> {
    if (this.selection.length === 0) return NOTHING;
    const step = Math.max(1, this.snapSettings.grid ?? 1);
    const right = this.cameraEntity?.right ?? new pc.Vec3(1, 0, 0);
    const changes: ClientProposal["changes"] = [];
    const newIds: string[] = [];
    const names: string[] = [];
    for (const id of this.selection) {
      const e = this.entities?.get(id);
      if (!e) continue;
      const content = entityContentOf(e);
      const nid = createId("entity");
      newIds.push(nid);
      names.push(e.name);
      const w = e.bounds.max[0] - e.bounds.min[0];
      const off = Math.max(step, Math.ceil((w * e.transform.scale[0] + 0.5) / step) * step);
      changes.push({
        op: "add",
        entity: {
          ...content,
          id: nid as Entity["id"],
          anchors: content.anchors,
          transform: { ...content.transform, position: [round3(content.transform.position[0] + right.x * off), content.transform.position[1], round3(content.transform.position[2] + right.z * off)] },
        },
      } as ClientProposal["changes"][number]);
    }
    const label = `Duplicate ${names.length === 1 ? names[0] : `${names.length} things`}`;
    const r = await this.submit(this.proposal(changes, label), label);
    if (r.ok) {
      this.selectIds(newIds, false);
      this.gizmo?.setMode("move");
    }
    return r;
  }

  /**
   * Group tool (spec 4.3): everything whose centre projects inside the rectangle (or lasso) and is
   * visible. Bare group roots (a village) are skipped so their parts can be picked; a part whose
   * ancestor is also inside collapses into that ancestor (the castle, not its 17 parts).
   */
  groupPick(area: { rect: [number, number, number, number] } | { lasso: readonly [number, number][] }): string[] {
    const inside = (sp: { x: number; y: number }): boolean => {
      if ("lasso" in area) return pointInPolygon2([sp.x, sp.y], area.lasso);
      const [ax, ay, bx, by] = area.rect;
      return sp.x >= Math.min(ax, bx) && sp.x <= Math.max(ax, bx) && sp.y >= Math.min(ay, by) && sp.y <= Math.max(ay, by);
    };
    const hits = new Set<string>();
    for (const e of this.entities?.all() ?? []) {
      if (e.type === "group" || e.tags.includes("hidden") || e.tags.includes("noPick")) continue;
      if (!this.entities?.node(e.id)?.enabled) continue;
      const b = this.entities.worldBounds(e.id);
      if (!b) continue;
      const sp = this.project([(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2]);
      if (sp && inside(sp)) hits.add(e.id);
    }
    return [...hits].filter((id) => {
      let p = this.entities?.get(id)?.parent ?? null;
      while (p) {
        if (hits.has(p)) return false;
        p = this.entities?.get(p)?.parent ?? null;
      }
      return true;
    });
  }

  private async deleteSel(confirmed = false): Promise<EditResult> {
    if (this.selection.length === 0) return NOTHING;
    const ids = this.selection.filter((id) => this.entities?.get(id));
    // Children of selected parents go with the cascade.
    const top = ids.filter((id) => {
      let p = this.entities?.get(id)?.parent ?? null;
      while (p) {
        if (ids.includes(p)) return false;
        p = this.entities?.get(p)?.parent ?? null;
      }
      return true;
    });
    const names = top.map((id) => this.entities?.get(id)?.name ?? "thing");
    // Count what goes: the selected roots plus every descendant the cascade takes along.
    const topSet = new Set(top);
    let parts = 0;
    for (const e of this.entities?.all() ?? []) {
      if (topSet.has(e.id)) continue;
      let p = e.parent;
      while (p) {
        if (topSet.has(p)) {
          parts++;
          break;
        }
        p = this.entities?.get(p)?.parent ?? null;
      }
    }
    const count = top.length + parts;
    if (count > 20 && !confirmed) {
      const one = top.length === 1 ? (names[0] ?? "thing") : null;
      const lower = one ? one.charAt(0).toLowerCase() + one.slice(1) : "";
      this.events.emit("deleteConfirm", {
        count,
        title: one ? `Delete the ${lower} and its ${parts} part${parts === 1 ? "" : "s"}?` : `Delete ${count} things?`,
        confirmLabel: one ? `Delete ${lower}` : `Delete ${count} things`,
      });
      return { ok: false, kind: "nothing", message: "Waiting for confirmation." };
    }
    const label = `Delete ${names.length === 1 ? names[0] : `${names.length} things`}`;
    const r = await this.submit(this.proposal(top.map((id) => ({ op: "delete" as const, id: id as Entity["id"], cascade: true })), label), label);
    if (r.ok) {
      this.selection = [];
      this.targetList = this.targetList.filter((t) => t.kind !== "object" && t.kind !== "group");
      this.emitSelection();
      this.events.emit("announce", { text: `Deleted ${names.length === 1 ? names[0] : `${names.length} things`}.` });
    }
    return r;
  }

  private async recolour(hex: string): Promise<EditResult> {
    if (this.selection.length === 0) return NOTHING;
    const changes = this.selection.flatMap((id) => {
      const e = this.entities?.get(id);
      return e ? [{ op: "set" as const, id: id as Entity["id"], field: "material.baseColour", before: e.material.baseColour, value: hex.toUpperCase() }] : [];
    });
    const label = `Recolour ${this.selection.length === 1 ? (this.entities?.get(this.selection[0]!)?.name ?? "thing") : `${this.selection.length} things`}`;
    return this.submit(this.proposal(changes as ClientProposal["changes"], label), label);
  }

  private async undoRedo(kind: "undo" | "redo"): Promise<EditResult> {
    const edits = this.opts.edits;
    if (!edits) return NO_EDITS;
    this.gizmo?.end(true);
    const r = kind === "undo" ? await edits.undo() : await edits.redo();
    if (!this.disposed) this.events.emit("edit", { result: r, label: kind === "undo" ? "Undo" : "Redo" });
    if (r.ok) this.events.emit("announce", { text: r.label });
    this.attachGizmo();
    return r;
  }

  // ------------------------------------------------------------------------------------- commands

  private onCommand(cmd: Command, _e: KeyboardEvent | null): void {
    let handled = true;
    switch (cmd) {
      case "tool.select":
        this.setTool("select");
        break;
      case "tool.mark":
        this.setTool("mark");
        break;
      case "tool.paint":
        this.setTool("paint");
        break;
      case "tool.group":
        this.setTool("group");
        break;
      case "gizmo.move":
        this.gizmo?.setMode("move");
        this.emitGizmoMode();
        break;
      case "gizmo.rotate":
        this.gizmo?.setMode("rotate");
        this.emitGizmoMode();
        break;
      case "gizmo.scale":
        this.gizmo?.setMode("scale");
        this.emitGizmoMode();
        break;
      case "snap.toggle":
        this.snapSettings = this.snapSettings.grid ? { ...this.snapSettings, grid: null, angle: null } : { ...this.snapSettings, grid: 0.5, angle: 15 };
        this.events.emit("announce", { text: this.snapSettings.grid ? "Snapping on" : "Snapping off" });
        break;
      case "delete":
        void this.deleteSel();
        break;
      case "duplicate":
        void this.duplicate();
        break;
      case "undo":
        void this.undoRedo("undo");
        break;
      case "redo":
        void this.undoRedo("redo");
        break;
      case "escape":
        this.escape();
        break;
      case "fly.toggle":
        this.toggleFlight();
        break;
      case "mark.here":
        this.markHere();
        break;
      case "camera.reset":
        this.cam.reset(this.opts.players.local(1).yawDeg, this.motionScale === 0);
        break;
      case "brush.smaller":
        this.brushRadius = Math.max(1, this.brushRadius - 1);
        this.events.emit("announce", { text: `Brush ${this.brushRadius} m` });
        break;
      case "brush.bigger":
        this.brushRadius = Math.min(12, this.brushRadius + 1);
        this.events.emit("announce", { text: `Brush ${this.brushRadius} m` });
        break;
      default:
        if (cmd.startsWith("nudge.")) void this.nudge(cmd);
        else handled = false;
    }
    this.events.emit("command", { cmd, handled });
  }

  private emitGizmoMode(): void {
    if (this.gizmo) this.events.emit("gizmo", { mode: this.gizmo.mode, readout: null, x: 0, y: 0, atLimit: false, active: false });
  }

  /** Escape ladder in walk/Build (spec 4.1 rule 7). */
  private escape(): void {
    if (this.input?.cancelDrag()) return;
    if (this.gizmo?.dragging && this.gizmoTarget) {
      this.gizmo.end(true);
      this.entities?.setTemporaryTransform(this.gizmoTarget.id, null);
      this.attachGizmo();
      return;
    }
    if (this.selection.length > 0 || this.targetList.length > 0) {
      this.selection = [];
      this.targetList = [];
      this.emitSelection();
    }
  }

  private setTool(tool: Tool): void {
    this.tool = tool;
    this.attachGizmo();
    this.events.emit("tool", { tool });
  }

  toggleFlight(): void {
    const next = this.opts.players.requestFlight(!this.flying);
    this.flightToggledAt = this.time;
    this.flying = next;
    if (this.input) this.input.flying = next;
    this.events.emit("flight", { flying: next });
    this.events.emit("announce", { text: next ? "Flying" : "Walking" });
  }

  markHere(): void {
    if (this.mode !== "build") return;
    const pose = this.opts.players.local(1);
    const hf = this.terrain?.heightfield;
    const y = hf && isInsideTerrain(hf, pose.position[0], pose.position[2]) ? heightAt(hf, pose.position[0], pose.position[2]) : pose.position[1];
    this.addSpot([pose.position[0], y, pose.position[2]], [0, 1, 0], pose.yawDeg);
  }

  project(p: Vec3): { x: number; y: number } | null {
    const cam = this.cameraEntity?.camera;
    if (!cam) return null;
    const s = cam.worldToScreen(new pc.Vec3(p[0], p[1], p[2]), new pc.Vec3());
    if (s.z <= 0) return null;
    return { x: s.x, y: s.y };
  }

  // ------------------------------------------------------------------------------------- API

  private buildApi(): WorldView {
    const self = this;
    return {
      events: this.events,
      setMode(mode) {
        self.mode = mode;
        self.input?.setMode(mode);
        if (mode === "play") {
          self.selection = [];
          self.targetList = [];
          self.emitSelection();
        }
        self.attachGizmo();
      },
      setTool: (t) => this.setTool(t),
      setInputEnabled(on) {
        self.inputEnabled = on;
        self.input?.setEnabled(on);
      },
      clearKeys: () => this.input?.clearKeys(),
      setReducedMotion(on) {
        self.motionScale = on ? 0 : 1;
        self.applyEnvironment(self.env, true);
      },
      setQuality(q) {
        self.quality = q;
        if (self.sun?.light) self.sun.light.castShadows = q !== "smooth";
        if (self.device) self.device.maxPixelRatio = Math.min(window.devicePixelRatio, q === "pretty" ? 2 : q === "smooth" ? 1 : 1.5);
        self.resize();
      },
      setBiggerLabels: (on) => this.avatars?.setBiggerLabels(on),
      setLocalTyping(on) {
        self.localTyping = on;
      },
      setSensitivity(s, invertY) {
        if (self.input) {
          self.input.sensitivity = s;
          self.input.invertY = invertY;
        }
      },
      touch: {
        move: (x, y, run) => this.input?.setTouchMove(x, y, run),
        button: (which, down) => this.input?.touchButton(which, down),
        look: (dx, dy) => this.cam.look(dx * 0.3, dy * 0.22),
        zoom: (f) => this.cam.zoom(f),
      },
      camera: {
        reset: () => this.cam.reset(this.opts.players.local(1).yawDeg, this.motionScale === 0),
        zoom: (f) => this.cam.zoom(f),
        frame(point) {
          const pose = self.opts.players.local(1);
          const dx = point[0] - pose.position[0], dz = point[2] - pose.position[2];
          self.cam.reset((Math.atan2(dx, dz) * 180) / Math.PI, self.motionScale === 0);
        },
      },
      targets: () => this.targetList,
      removeTarget(id) {
        const t = self.targetList.find((x) => x.id === id);
        self.targetList = self.targetList.filter((x) => x.id !== id);
        if (t?.kind === "object") self.selection = self.selection.filter((s) => s !== t.entityId);
        if (t?.kind === "group") self.selection = self.selection.filter((s) => !t.entityIds.includes(s));
        self.emitSelection();
      },
      clearTargets() {
        self.selection = [];
        self.targetList = [];
        self.emitSelection();
      },
      select: (ids, additive = false) => this.selectIds(ids, additive),
      setRemoteSelections(list) {
        self.remoteSelections = [...list];
        self.syncOutlines();
      },
      setGizmoMode(mode) {
        self.gizmo?.setMode(mode);
        self.emitGizmoMode();
      },
      setSnap(s) {
        self.snapSettings = { ...self.snapSettings, ...s };
      },
      snap: () => ({ ...this.snapSettings }),
      duplicateSelection: () => this.duplicate(),
      deleteSelection: (confirmed?: boolean) => this.deleteSel(confirmed ?? false),
      recolourSelection: (hex) => this.recolour(hex),
      undo: () => this.undoRedo("undo"),
      redo: () => this.undoRedo("redo"),
      markHere: () => this.markHere(),
      toggleFlight: () => this.toggleFlight(),
      setPreview: (entities) => this.entities?.setPreview(entities),
      captureCover: (o) => this.captureCover(o ?? {}),
      captureSelectionContext() {
        const camE = self.cameraEntity;
        const pos = camE?.getPosition();
        const rot = camE?.getRotation();
        const pose = self.opts.players.local(1);
        const f = cameraForward(self.cam.yaw, self.cam.pitch);
        return buildSelectionContext({
          revision: self.opts.edits?.context().baseRevision ?? self.revision,
          now: Date.now(),
          camera: { position: pos ? [pos.x, pos.y, pos.z] : [0, 0, 0], rotation: rot ? [rot.x, rot.y, rot.z, rot.w] : [0, 0, 0, 1], fovDeg: camE?.camera?.fov ?? 55 },
          ray: self.lastRay ?? (pos ? { origin: [pos.x, pos.y, pos.z], direction: f } : null),
          hit: self.lastHit,
          targets: self.targetList,
          versionOf: (id) => self.entities?.get(id)?.version,
          groupOf: (ids) => {
            const groups = new Set(ids.map((id) => self.entities?.get(id)?.group ?? null));
            const g = groups.size === 1 ? [...groups][0] : null;
            return g ?? null;
          },
          player: { position: pose.position, facingYawDeg: pose.yawDeg },
        });
      },
      debugState: () => this.debugState(),
      project: (p) => this.project(p),
      pointer: () => ({ ray: this.lastRay, hit: this.lastHit ? ([...this.lastHit.point] as Vec3) : null, selection: [...this.selection] }),
      refreshPermissions: () => this.attachGizmo(),
      dispose: () => this.dispose(),
    };
  }

  // ------------------------------------------------------------------------------------- cover pictures

  private captureChain: Promise<unknown> = Promise.resolve();

  private captureCover(o: CoverCaptureOptions): Promise<CoverCapture | null> {
    // One at a time: staging and the resolution switch must not interleave.
    const run = this.captureChain.then(() => this.captureCoverNow(o)).catch((err) => {
      console.warn("cover capture failed", err);
      return null;
    });
    this.captureChain = run;
    return run;
  }

  private async captureCoverNow(o: CoverCaptureOptions): Promise<CoverCapture | null> {
    if (!this.ready || this.disposed || !this.app || !this.entities) return null;
    const ents = this.entities;
    if (o.settle) {
      // Release covers: models in frame must have loaded, and a couple of frames rendered since.
      const t0 = performance.now();
      while (!this.disposed && ents.pendingLoads > 0 && performance.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 50));
      // Two frames (a hidden tab never runs requestAnimationFrame: give up waiting after 250 ms).
      for (let i = 0; i < 2 && !this.disposed; i++) await new Promise((r) => (requestAnimationFrame(() => r(null)), setTimeout(r, 250)));
      if (this.disposed) return null;
    }
    let staged = false;
    if (o.extraEntities?.length) {
      ents.stage(o.extraEntities);
      staged = true;
      const t0 = performance.now();
      while (!this.disposed && ents.pendingLoads > 0 && performance.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 40));
      if (this.disposed) return null;
    }
    try {
      const shot = this.renderCover(o, staged);
      if (!shot) return null;
      const img = await encodeForUpload(shot.canvas, o.maxBytes);
      return img ? { ...img, pose: shot.pose } : null;
    } finally {
      if (staged && !this.disposed) ents.unstage();
    }
  }

  /** World AABB of the render components under some nodes. */
  private nodesBounds(nodes: readonly pc.Entity[]): Box3 | null {
    const boxes: Box3[] = [];
    for (const n of nodes) {
      for (const r of n.findComponents("render") as pc.RenderComponent[]) {
        for (const mi of r.meshInstances) {
          const a = mi.aabb;
          const c = a.center, h = a.halfExtents;
          boxes.push({ min: [c.x - h.x, c.y - h.y, c.z - h.z], max: [c.x + h.x, c.y + h.y, c.z + h.z] });
        }
      }
    }
    return unionBoxes(boxes);
  }

  /** Synchronous: pose, hide, render at the picture size, copy, restore, redraw. */
  private renderCover(o: CoverCaptureOptions, staged: boolean): { canvas: HTMLCanvasElement; pose: CoverPose } | null {
    const app = this.app, camE = this.cameraEntity, camC = camE?.camera, ents = this.entities;
    if (!app || !camE || !camC || !ents) return null;
    const W = Math.max(16, Math.round(o.width ?? COVER_SIZE.width));
    const H = Math.max(16, Math.round(o.height ?? COVER_SIZE.height));
    const hf = this.terrain?.heightfield ?? null;
    const island = hf ? landBounds(hf) : null;
    const islandR = island ? Math.hypot(island.max[0]! - island.min[0]!, island.max[2]! - island.min[2]!) / 2 : 120;
    const SKIP = new Set(["terrainFeature", "spawn", "marker"]);
    let focus = o.focus ?? (staged ? this.nodesBounds([ents.stageRoot]) : null);
    let minRadius = o.minRadius ?? 3;
    let fit = o.fit ?? 1.2;
    if (!focus) {
      // The whole world: what's built (with some surroundings), else the island itself.
      focus = this.nodesBounds(ents.contentRoots(SKIP));
      minRadius = o.minRadius ?? 14;
      if (!focus) {
        focus = island ?? { min: [-60, 0, -60], max: [60, 10, 60] };
        fit = o.fit ?? 1.0;
      }
    }
    let pose = coverPose(focus, { fovDeg: camC.fov, aspect: W / H, elevationDeg: o.elevationDeg ?? 32, azimuthDeg: o.azimuthDeg ?? this.rig.sunAzimuth + 40, fit, minRadius, maxRadius: Math.max(minRadius, islandR * 1.1) });
    if (hf && isInsideTerrain(hf, pose.position[0], pose.position[2])) pose = liftAboveGround(pose, Math.max(heightAt(hf, pose.position[0], pose.position[2]), this.env.waterLevel));
    // --- release covers: explicit camera or hero framing (heroShot.ts).
    let fovOverride: number | null = null;
    let keepCamera = false;
    if (o.pose === "current") {
      const p = camE.getPosition(), f = camE.forward;
      pose = { position: [p.x, p.y, p.z], target: [p.x + f.x * 10, p.y + f.y * 10, p.z + f.z * 10], distance: 10, radius: 0 };
      keepCamera = true;
    } else if (o.pose) {
      const d = Math.hypot(o.pose.target[0] - o.pose.position[0], o.pose.target[1] - o.pose.position[1], o.pose.target[2] - o.pose.position[2]);
      pose = { position: [...o.pose.position], target: [...o.pose.target], distance: d, radius: d * 0.4 };
      fovOverride = o.pose.fovDeg ?? null;
    } else if (o.hero) {
      const groundAt = (x: number, z: number) => Math.max(this.env.waterLevel, hf && isInsideTerrain(hf, x, z) ? heightAt(hf, x, z) : this.env.waterLevel);
      const h = heroPose(o.hero, { fovDeg: 50, aspect: W / H, groundAt });
      pose = { position: h.position, target: h.target, distance: h.distance, radius: h.radius };
      fovOverride = h.fovDeg;
    }
    const prevFov = camC.fov;

    const dev = app.graphicsDevice;
    const prev = { w: dev.width, h: dev.height, pos: camE.getPosition().clone(), rot: camE.getRotation().clone(), layers: [...camC.layers] };
    const fog = app.scene.fog;
    const prevFog = { start: fog.start, end: fog.end };
    const sunLight = this.sun?.light ?? null;
    const prevShadow = sunLight ? sunLight.shadowDistance : 0;
    const hidden: pc.Entity[] = [];
    const hide = (e: pc.Entity | null | undefined) => {
      if (e && e.enabled) {
        e.enabled = false;
        hidden.push(e);
      }
    };
    const hudLayers = new Set(["Immediate", "UI", "Gizmo", "OutlineLayer"].map((n) => app.scene.layers.getLayerByName(n)?.id).filter((x): x is number => typeof x === "number"));
    let out: HTMLCanvasElement | null = null;
    try {
      hide(this.overlays?.root);
      hide(this.gizmo?.root);
      for (const r of this.avatars?.rings() ?? []) hide(r);
      for (const n of ents.previewNodes()) hide(n);
      if (o.hideAvatars) for (const id of this.avatars?.ids() ?? []) hide(this.avatars?.entity(id));
      if (staged) ents.stageRoot.enabled = true;
      camC.layers = prev.layers.filter((id) => !hudLayers.has(id));
      if (fovOverride !== null) camC.fov = fovOverride;
      if (!keepCamera) {
        camE.setPosition(pose.position[0], pose.position[1], pose.position[2]);
        camE.lookAt(pose.target[0], pose.target[1], pose.target[2]);
      }
      this.sky?.update(camE.getPosition(), 0, 0);
      // Keep the subject out of the fog and inside the shadow range from this further camera.
      const band = Math.max(10, prevFog.end - prevFog.start);
      fog.start = Math.max(prevFog.start, pose.distance + pose.radius * 0.5);
      fog.end = Math.max(prevFog.end, fog.start + band);
      if (sunLight) sunLight.shadowDistance = Math.max(prevShadow, pose.distance + pose.radius * 1.5);
      // Fixed resolution so app.render() doesn't size the canvas back to the page.
      app.setCanvasResolution(pc.RESOLUTION_FIXED, W, H);
      dev.setResolution(W, H);
      app.render();
      if (o.settle) app.render(); // second pass: shadow maps and shaders warmed at this pose
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const g = c.getContext("2d");
      if (g) {
        // Same task as the render: the WebGL drawing buffer still holds this frame.
        g.drawImage(this.canvas, 0, 0, W, H);
        out = c;
      }
    } finally {
      for (const e of hidden) e.enabled = true;
      ents.stageRoot.enabled = false;
      camC.layers = prev.layers;
      camC.fov = prevFov;
      camE.setPosition(prev.pos);
      camE.setRotation(prev.rot);
      this.sky?.update(prev.pos, 0, 0);
      fog.start = prevFog.start;
      fog.end = prevFog.end;
      if (sunLight) sunLight.shadowDistance = prevShadow;
      app.setCanvasResolution(pc.RESOLUTION_AUTO);
      dev.setResolution(prev.w, prev.h);
      this.resize();
      // Redraw the live view now, before the browser composites, so the picture never flashes.
      try {
        app.render();
      } catch (err) {
        console.warn("redraw after capture failed", err);
      }
    }
    return out ? { canvas: out, pose } : null;
  }

  /** Camera arm collision against large solid things (structures), so walls never fill the view. */
  private readonly cameraBlocker = (origin: Vec3, dir: Vec3, maxDist: number): number | null => {
    // Physics raycast (props, structures, mounts) when the player source has a physics world.
    const ray = this.opts.players.raycast;
    if (ray) {
      const hit = ray.call(this.opts.players, origin, dir, maxDist);
      if (hit && hit.id !== null) return hit.distance;
      if (hit && hit.id === null) return null;
    }
    const hit = this.entities?.pick(origin, dir, maxDist, (e) => e.type === "structure" && e.collision.mode === "solid");
    return hit ? hit.distance : null;
  };

  private debugState(): WorldDebugState {
    const pose = this.opts.players.local(1);
    const camPos = this.cameraEntity?.getPosition();
    return {
      ready: this.ready,
      disposed: this.disposed,
      entities: this.entities?.size ?? 0,
      instances: this.instances?.count ?? 0,
      instanceTiles: this.instances?.drawTiles ?? 0,
      instanceVisibility: this.instances && this.cameraEntity?.camera ? this.instances.visibility(this.cameraEntity.camera) : null,
      avatars: this.avatars?.count ?? 0,
      chunks: this.terrainView?.chunkTotal ?? 0,
      visibleChunks: this.cameraEntity?.camera && this.terrainView ? this.terrainView.visibleChunks(this.cameraEntity.camera) : 0,
      flags: this.overlays?.flagCount ?? 0,
      areas: this.overlays?.areaCount ?? 0,
      selection: [...this.selection],
      targets: [...this.targetList],
      pose: { position: pose.position, yawDeg: pose.yawDeg, flying: pose.flying },
      camera: camPos ? { position: [camPos.x, camPos.y, camPos.z], yawDeg: this.cam.yaw, pitchDeg: this.cam.pitch, distance: this.cam.distance } : null,
      weather: { kind: this.env.weather.kind, intensity: this.env.weather.intensity, snow: this.snow, frozen: this.lake?.frozenState ?? false },
      timeOfDay: this.env.timeOfDay,
      mode: this.mode,
      tool: this.tool,
      inputEnabled: this.inputEnabled,
      pressedKeys: this.input?.pressed.size ?? 0,
      gizmo: { attached: this.gizmo?.attached ?? false, mode: this.gizmo?.mode ?? "move", screen: this.gizmo && this.cameraEntity?.camera ? this.gizmo.screenPoints(this.cameraEntity.camera) : null },
      stats: this.stats,
      labels: this.lastLabels,
      materials: this.res.materialCount,
      gpuResources: this.res.ownedCount,
      meshCache: this.entities?.cacheStats() ?? { entries: 0, refs: 0, glb: 0 },
      lod: { instanceTiles: this.instances?.lodHistogram() ?? [], entitySwitches: this.entities?.lodSwitches ?? 0 },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubWorld?.();
    this.unsubPlayers?.();
    this.input?.dispose();
    this.d.dispose();
    try {
      this.outline?.destroy();
    } catch (err) {
      console.warn("outline destroy failed", err);
    }
    this.avatars?.dispose();
    this.entities?.dispose();
    this.instances?.dispose();
    this.overlays?.dispose();
    this.terrainView?.clear();
    const app = this.app;
    const device = this.device;
    this.res.dispose();
    if (app) {
      try {
        app.destroy();
      } catch (err) {
        console.warn("app destroy failed", err);
      }
    }
    if (device) {
      const gl = (device as unknown as { gl?: WebGL2RenderingContext }).gl;
      try {
        if (!app) device.destroy();
      } catch {
        /* ignore */
      }
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      bumpCounter("contexts", -1);
    }
    this.app = null;
    this.device = null;
    this.events.clear();
    bumpCounter("views", -1);
    bumpCounter("disposed", 1);
    if (typeof window !== "undefined" && window.__bpDebug?.view === this.api) window.__bpDebug.view = undefined;
  }
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function roundTransform(t: Transform): Transform {
  const l = Math.hypot(...t.rotation) || 1;
  return {
    position: [round3(t.position[0]), round3(t.position[1]), round3(t.position[2])],
    rotation: [t.rotation[0] / l, t.rotation[1] / l, t.rotation[2] / l, t.rotation[3] / l],
    scale: [Math.max(0.01, round3(t.scale[0])), Math.max(0.01, round3(t.scale[1])), Math.max(0.01, round3(t.scale[2]))],
  };
}

function authorText(e: Entity, nameOf?: (userId: string) => string): string {
  const who = nameOf?.(e.author.userId) ?? "someone";
  return e.author.via === "agent" ? `${who}'s agent` : who;
}
