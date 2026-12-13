# Probe results: engine and netcode (PlayCanvas, Colyseus, Rapier)

Run date: 2026-12-13. Machine: Windows 11, Node 22.14.0, npm 10.9.2, headless Chromium 149.0.7827.55 (via Python Playwright 1.61).
Probe project: `probes/engine-net/`. It is a standalone npm project, not part of the pnpm workspace.
Every result below comes from running the probe scripts. No result relies on memory. API names were read from the installed `.d.ts` and source files, and from docs.colyseus.io.

**Overall: 78 of 78 checks pass.** Probe A has 20, Probe B has 28 and Probe C has 30. The schema-decorator config matrix gives its expected results.

---

## 1. Versions to pin (from `probes/engine-net/package-lock.json`)

| Package | Version | Role |
|---|---|---|
| `playcanvas` | **2.24.4** (revision `eac1b5d`) | Client engine |
| `@colyseus/core` | **0.18.30** | Room server. Use this, not the `colyseus` meta package (see note) |
| `@colyseus/ws-transport` | **0.18.5** | Current WebSocket transport. Peer `@colyseus/core ^0.18.5`, `express ^4.16 \|\| ^5` |
| `@colyseus/schema` | **5.0.53** | State sync. Core and SDK both depend on `^5.0.8` |
| `@colyseus/sdk` | **0.18.10** | Client SDK, for Node and browser. Peer `@colyseus/core 0.18.x` |
| `@colyseus/shared-types` | 0.18.3 | Transitive. Shared protocol and close codes |
| `@dimforge/rapier3d-compat` | **0.21.0** | Physics. WASM is inlined as base64 |
| `@dimforge/rapier3d-deterministic-compat` | 0.21.0 | Cross-platform-determinism build, same API |
| `zod` | 4.6.7 | Message validation. Optional peer of core (`^4.1.12`) |
| `express` | 5.3.0 | API on the same port |
| `vite` | 8.4.2 | Bundler (Rolldown/Oxc) |
| `tsx` 4.23.16, `typescript` 5.9.3, `ws` 8.23.2, `msgpackr` 2.1.4 | | Tooling and transitive deps |
| `gltf-validator` | 2.0.0-dev.3.10 | Dev only. Validates the generated GLB |

How the Colyseus versions fit together:
- `colyseus.js` 0.16.22 is the **legacy** client. It depends on `@colyseus/schema ^3`, which is wire-incompatible with schema 5. Do not use it.
- The 0.18 client is `@colyseus/sdk`. Its `latest` tag is 0.18.10.
- The `colyseus` meta package (0.18.12) bundles `@colyseus/auth`, monitor, playground, redis driver/presence, tools and ws-transport. It also has `vite >=6` as a peer.
- We only need `@colyseus/core`, `@colyseus/ws-transport` and `@colyseus/schema`. Add `@colyseus/redis-presence` / `redis-driver` 0.18.x later if we scale out.

TypeScript: npm `latest` is now **7.0.2**, the Go port, while the repo root pins `^5.7.2`. The probes use 5.9.3. Do not jump to 7 as part of this work.

## 2. How to rerun

```bash
cd probes/engine-net
npm install                       # plain npm; not part of the pnpm workspace
npm run probe:pc                  # Probe A  -> out/pc.results.json, out/pc.png
npm run probe:colyseus            # Probe B  -> out/colyseus.results.json
npm run probe:physics             # Probe C  -> out/physics.results.json (+ vite build into dist/)
npm run probe:schema-decorators   # schema decorator tsconfig matrix -> out/schema-decorators.results.json
npm run probe:all                 # A + B + C
npm run typecheck                 # tsc --noEmit over everything (passes)
npm run server                    # standalone Colyseus+Express on :2567 (Ctrl+C = graceful shutdown)
```

Ports used: Vite 5181/5182/5183 and Colyseus 2567. Override them with `PC_PORT`, `NET_VITE_PORT`, `PHYS_VITE_PORT` and `COLYSEUS_PORT`.

Each script exits non-zero if any check fails.

**Browser driver.** The brief said `require('playwright')` works from any directory. It does not on this machine: there is no Node `playwright` anywhere, local or global. What is installed is **Python Playwright 1.61** (`python -m playwright`) with its Chromium builds. I did not install the Node package. Instead, `scripts/browser_check.py` is a tiny generic driver that the Node probes spawn. It loads the URL, waits for `window.__probe.done`, screenshots, and dumps JSON. Set `PYTHON=...` if `python` is not on PATH.

**GL.** Headless Chromium gives **WebGL2 on ANGLE → Vulkan → SwiftShader with no extra flags**. The renderer string is `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)`. To force flags, use `PC_GL_FLAGS="--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader" npm run probe:pc`. That was not needed.

**WebGPU** is not available headless, even with `--enable-unsafe-webgpu` and a secure context (`requestAdapter()` returns null). `createGraphicsDevice` with `deviceTypes: [DEVICETYPE_WEBGPU]` fell back to WebGL2 automatically. All 20 checks still passed (`?device=webgpu` run). So CI is WebGL2-only.

---

## 3. Results

### Probe A: PlayCanvas 2.24.4 standalone, runtime GLB (20/20 pass)

| Check | Result | Evidence |
|---|---|---|
| Generated GLB passes the Khronos glTF-Validator | PASS | 7188 bytes. 0 errors, 0 warnings, 0 infos |
| Device created via `createGraphicsDevice` + `AppBase` | PASS | `deviceType: webgl2`, maxTextureSize 8192 |
| Canvas is non-blank | PASS | 100% of pixels are non-black. 316 unique colours sampled. FB 960×600 |
| GLB `loadFromUrl` → `instantiateRenderEntity` | PASS | 36 ms. Hierarchy `Tree`, `Rock` with Rock at `[1.5,0,0]`. 2 render assets. 114 verts |
| `COLOR_0` turns on vertex colours automatically | PASS | `material.diffuseVertexColor === true`. Vertex format `COLOR:4×uint8 normalized` |
| GLB entity is in the scene graph | PASS | `app.root.findByName('glb-from-url')` and `'Tree'` |
| GLB from bytes (fetch with `Authorization` → `new Asset(..., {contents})`) | PASS | Gated URL: 401 without the header, 200 with it. The engine never re-fetched |
| GLB from Blob URL (`loadFromUrlAndFilename`) | PASS | |
| Engine URL fetch has no header hook | PASS (expected) | `loadFromUrl` on the gated URL fails with 401 after 5 retries (~6 s) |
| Procedural `Mesh` + vertex colours render | PASS | Canopy pixel is green-dominant |
| `StandardMaterial.flatShading` exists and compiles | PASS | Faceted sphere is visible in the screenshot |
| Directional shadow darkens the ground | PASS | Luminance 39 in shadow vs 179 without it, at the same pixel |
| Linear fog via `scene.fog` (FogParams) | PASS | Near ground `[159,192,110]`, far ground `[203,216,225]` ≈ fog `[184,209,235]` |
| `pc.Picker.getSelectionAsync` picks the box | PASS | `getWorldPointAsync` returns `[-2.87,0.72,0.50]` |
| Manual ray (`screenToWorld`) vs `MeshInstance.aabb` | PASS | |
| Hardware instancing, 500 trees | PASS | `instancingCount 500`. **22 draw calls** vs **810** for 500 separate entities |
| Per-instance picking on an instanced mesh (CPU ray vs spheres) | PASS | ~0.2–0.4 ms for 500 spheres |
| `destroy()` returns VRAM to baseline | PASS | vb/ib/tex/buffer counts are identical before and after 40 meshes + materials + textures |
| Container `unload()` + `assets.remove()` frees GLB buffers | PASS | Buffers 34 → 29 |

Screenshot: `probes/engine-net/out/pc.png`. It shows the ground, red box, GLB trees and rock, a faceted sphere, 500 instanced trees with shadows, and fog with a gradient sky dome.

**Frame time.** This is software GL (SwiftShader) at 960×600 with a 2048² shadow map, 40 frames each. "Render+sync" is the time from `prerender` to `postrender`, plus a 1-px `readPixels`, so it includes raster time.

| Scene | Render+sync median / p95 | Frame interval median | Draw calls |
|---|---|---|---|
| Baseline (ground, box, 3 GLBs, sky, procedural) | 26 / 31 ms | 28.5 ms | 20 |
| + 500 instanced trees (cast + receive shadows) | 49.5 / 57.5 ms | 51.6 ms | 22 |
| + 500 separate entities (same mesh, for comparison) | 49.4 / 55.9 ms | 51.3 ms | 810 |

Under SwiftShader, the frame is bound by fill and raster, so instancing barely changes wall time here. The CPU side is very different, though. An earlier run measured `prerender`→`postrender` with `gl.finish()`, which does not block in Chrome, so it was effectively CPU time only. That run gave 0.7 ms for the instanced frame vs 3.7 ms for the separate entities. On a real GPU, the 37× draw-call reduction is the part that matters. Do not read these absolute numbers as browser performance targets.

### Probe B: Colyseus 0.18 typed rooms (28/28 pass)

| Check | Result | Evidence |
|---|---|---|
| Express API and Colyseus on one http server/port | PASS | `/api/health`, `/api/ticket`, `/api/world-seat` and `/matchmake/*` + WS upgrade, all on :2567 |
| Same world+branch → same room (`filterBy(['worldId','branch'])`) | PASS | alice and bob are in the same room |
| Different world → different room | PASS | |
| Same world, different branch → different room | PASS | |
| Each client sees the other in `players` | PASS | Works both with the shared `WorldState` class and with reflection (no class passed) |
| Static `onAuth` result is `client.auth` in `onJoin` | PASS | |
| Bad tickets are rejected with custom codes | PASS | missing/tampered/expired → `4401`, valid ticket for another world → `4403` |
| Instance `onAuth(client, options, context)` works | PASS | `context.ip = ::ffff:127.0.0.1`, `context.headers` is present |
| **API-issued reservation** (`matchMaker.joinOrCreate` server-side) + `client.consumeSeatReservation` | PASS | Reservation keys are `name, sessionId, roomId, processId` |
| 3 concurrent API reservations for a new world → one room | PASS | The creation lock works |
| `findOneRoomAvailable` + `reserveSeatFor(room, options, authData)` → `client.auth = authData` | PASS | No `onAuth` is called on this path |
| Chat broadcast (`except` sender) arrives exactly once | PASS | |
| `room.request()` round trip (the handler's return value is the reply) | PASS | `{pong:{n:7}, tick:6}` |
| `listen('revision')`: once immediately on register, then once per changed patch | PASS | `[1]` then `[4]`. Two edits in one patch window coalesce |
| 30 Hz fixed step integrates validated input; patches arrive at about patchRate | PASS | x = 4.000 after 1 s at 4 m/s. 17 patches/s. Median interval 62 ms for `patchRate = 50`; the gap is Windows timer granularity |
| `onAdd` fires exactly once per player per client | PASS | Holds across 9 joins and 2 reconnects |
| Pitfall reproduced: registering callbacks inside `onStateChange` | PASS (demo) | 5 registrations → 5 callbacks for one change |
| zod `validate()` rejects a bad payload | PASS | Client closed with `4002`. The server goes `drop:4002 → leave:4002`, with no reconnection window (see pitfalls) |
| `maxMessagesPerSecond = 40` kicks a flooding client | PASS | Close code `4002` |
| ws `maxPayload = 16 KiB`: 8 KiB accepted, 40 KiB rejected | PASS | Client sees close `1009` |
| Manual reconnect: `client.reconnect(token)` within the grace period keeps the session | PASS | Same sessionId. Server events `join, drop(1006), reconnect`, with no `leave`. Others see `connected` flip true→false→true |
| Automatic reconnect: `onDrop` → `onReconnect` on the **same** Room object | PASS | Callbacks keep firing with no re-registration |
| Grace (4 s) expiry → `onLeave`, `onRemove` once, late reconnect rejected | PASS | Removed after 4074 ms. Late reconnect fails with `code 524` "reconnection token invalid or expired" |
| Browser (Vite bundle) `joinOrCreate` sees the Node client | PASS | Cross-origin page :5182 → :2567 works with no CORS setup |
| Browser ↔ Node message round trip | PASS | |
| Browser `onAdd` exactly once | PASS | |
| Browser `consumeSeatReservation` (API reservation) | PASS | |
| `gracefullyShutdown(false)` | PASS | Order is `before-shutdown → drop(4001)×2 → leave×2 → dispose`. Clients get the broadcast, then close `4001` |

### Probe C: Rapier 0.21.0 headless physics (30/30 pass)

All 9 behaviour checks pass in **both** Node and Chromium:

| Check | Result | Evidence (identical in Node and Chromium) |
|---|---|---|
| Heightfield layout verified by raycast | PASS | Hit at y = 2.126 at z = 20, as expected |
| Capsule settles, grounded | PASS | Centre y = 0.82 (0.8 + 0.02 skin offset) |
| Walks on flat ground | PASS | 1 s at 2 m/s → x = 2.000 |
| Blocked by a wall | PASS | Stops at x = 4.43 (wall face 4.75 − radius 0.3 − offset) |
| Autostep climbs a 0.25 m step | PASS | Ends at y = 1.07 on the step |
| 0.6 m ledge (above the 0.35 m autostep max) blocks | PASS | Stops at x = −5.68, y unchanged |
| Idle on a 12° slope does not slide | PASS | Drift 1.9 mm over 3 s |
| Walks up a 12° slope | PASS | dz = 1.81, dy = 0.385 |
| Jump at vy = 5 m/s | PASS | Apex 1.19 m (analytic 1.27; the gap is discrete 30 Hz integration). Lands and is grounded after 29 ticks |

Determinism and performance:

| Check | rapier3d-compat | rapier3d-deterministic-compat |
|---|---|---|
| Same-process rerun is bit-identical | PASS | PASS |
| `takeSnapshot` / `restoreSnapshot` replay is bit-identical (36 KB snapshot) | PASS | PASS |
| Node vs Chromium scenario hash (same x86-64 machine) | PASS (`c2c09773`) | PASS (`c2c09773`) |
| Node vs Chromium 600-tick, 8-character perf-run hash | PASS (`fcf5d565`) | PASS |
| **30 Hz tick, 8 KCC capsules + 512 colliders (heightfield + 3 fixtures + 500 boxes + 8 capsules), Node, 3000 ticks** | mean **0.32 ms**, p95 0.62, p99 0.84, max 2.3 (**0.97%** of the 33 ms budget) | mean 0.41 ms, p95 0.84, p99 1.05 (1.24%) |
| Same tick in Chromium (600 ticks) | mean 0.33 ms, p99 1.4 | mean 0.38 ms, p99 1.4 |
| `await RAPIER.init()` | Node 30 ms, Chromium ~120 ms | Node 33 ms, Chromium ~119 ms |

Bundle sizes from `vite build`, measured on `dist/assets`:

| Chunk | Raw | Gzip |
|---|---|---|
| rapier3d-compat (WASM inlined as base64) | 4264 KB | **1613 KB** |
| rapier3d-deterministic-compat | 4233 KB | 1606 KB |
| PlayCanvas page (`import * as pc`, AppBase) | 1530 KB | **406 KB** |
| Colyseus SDK + schema page | 178 KB | **55 KB** |

For reference, the raw `.wasm` inside the Rapier package is 3.08 MB, or 1.17 MB gzipped. The non-compat `@dimforge/rapier3d` loads that file separately: about 27% less to transfer, but it needs `vite-plugin-wasm` and top-level await. That was not probed.

---

## 4. Verified API cheat-sheet

Every snippet below ran in the probes (`web/src/pc-main.ts`, `server/*.ts`, `scripts/probe-colyseus.ts`, `shared/physics-sim.ts`). The names are what 2.24.4, 0.18.x and 0.21.0 export.

### 4.1 PlayCanvas 2.24.4

**App bootstrap.** Use `AppBase` + `AppOptions`, which is tree-shakeable. `Application` registers every system.
```ts
import * as pc from 'playcanvas';
const device = await pc.createGraphicsDevice(canvas, {
  deviceTypes: [pc.DEVICETYPE_WEBGPU, pc.DEVICETYPE_WEBGL2], // falls back in order (WebGPU→WebGL2 verified)
  antialias: false,
});
const opts = new pc.AppOptions();
opts.graphicsDevice = device;
opts.mouse = new pc.Mouse(canvas); opts.keyboard = new pc.Keyboard(window); // input stays null unless passed
opts.componentSystems = [pc.RenderComponentSystem, pc.CameraComponentSystem, pc.LightComponentSystem];
opts.resourceHandlers = [pc.TextureHandler, pc.ContainerHandler];             // ContainerHandler = glb/gltf
const app = new pc.AppBase(canvas);
app.init(opts);
app.setCanvasFillMode(pc.FILLMODE_FILL_WINDOW);
app.setCanvasResolution(pc.RESOLUTION_AUTO);
window.addEventListener('resize', () => app.resizeCanvas());
app.start();
```

**Camera, light, primitives and shadows**
```ts
const camera = new pc.Entity('camera');
camera.addComponent('camera', { clearColor: new pc.Color(0.72, 0.82, 0.92), farClip: 400, fov: 55,
  toneMapping: pc.TONEMAP_ACES, gammaCorrection: pc.GAMMA_SRGB });
const sun = new pc.Entity('sun');            // directional lights shine along their local -Y
sun.addComponent('light', { type: 'directional', intensity: 1.4, castShadows: true,
  shadowResolution: 2048, shadowDistance: 40, shadowBias: 0.2, normalOffsetBias: 0.05,
  shadowType: pc.SHADOW_PCF3_32F });
const box = new pc.Entity('box');
box.addComponent('render', { type: 'box', castShadows: true, receiveShadows: true });
box.render!.material = mat;                   // ground: { type: 'plane', receiveShadows: true }
```

**Fog, ambient and sky (v2 API).** `scene.fog` is now a `FogParams` object, so `scene.fog = 'linear'` is gone. A camera can override it with `camera.camera.fog = new FogParams()`.
```ts
app.scene.ambientLight = new pc.Color(0.35, 0.38, 0.45);
app.scene.fog.type = pc.FOG_LINEAR;            // FOG_NONE | FOG_LINEAR | FOG_EXP | FOG_EXP2
app.scene.fog.color = new pc.Color(0.72, 0.82, 0.92); // sRGB
app.scene.fog.start = 18; app.scene.fog.end = 55;     // density for EXP/EXP2
```
There are three ways to do the sky:
- **Flat:** set the camera `clearColor` to the fog colour.
- **Gradient (verified):** an inverted sphere with vertex colours and an unlit material: `useLighting=false`, `useFog=false`, `useSkybox=false`, `emissiveVertexColor=true`, `cull=CULLFACE_FRONT`, `depthWrite=false`. Remember that `Geometry.colors` is **RGBA8 0–255** (see the pitfalls).
- **Procedural atmosphere:** 2.24 ships `DynamicSkyEffect`, a `CameraFrame` effect. Not probed: it needs the CameraFrame/HDR path.

**Runtime GLB from a URL**
```ts
app.assets.loadFromUrl('/generated/props.glb', 'container', (err, asset) => {
  const root = (asset!.resource as pc.ContainerResource).instantiateRenderEntity({ castShadows: true, receiveShadows: true });
  app.root.addChild(root);       // children keep glTF node names: root.findByName('Tree')
});
```

**Runtime GLB from bytes, behind an authenticated gateway.** This is the recommended path.
```ts
const buf = await (await fetch(gatewayUrl, { headers: { Authorization: `Bearer ${token}` } })).arrayBuffer();
const asset = new pc.Asset(`glb:${sha256}`, 'container', { url: gatewayUrl, filename: 'model.glb', contents: buf });
app.assets.add(asset);
asset.once('error', (e) => { /* … */ });
asset.ready((a) => { const e = (a.resource as pc.ContainerResource).instantiateRenderEntity(); app.root.addChild(e); });
app.assets.load(asset);          // `contents` short-circuits the download (verified: gated URL never re-fetched)
// Blob-URL alternative (needs the filename so the .glb parser is chosen):
app.assets.loadFromUrlAndFilename(URL.createObjectURL(new Blob([buf])), 'model.glb', 'container', cb);
```

**Procedural mesh from raw arrays, vertex colours and flat shading**
```ts
const mesh = new pc.Mesh(device);
mesh.setPositions(positions);    // Float32Array xyz
mesh.setNormals(normals);        // per-face normals on duplicated verts = flat shading
mesh.setColors32(rgba8);         // Uint8Array RGBA 0..255  (setColors() = floats 0..1)
mesh.setIndices(indices);        // Uint16Array/Uint32Array
mesh.update(pc.PRIMITIVE_TRIANGLES);           // uploads + recomputes AABB
const mat = new pc.StandardMaterial();
mat.diffuse = new pc.Color(1, 1, 1);
mat.diffuseVertexColor = true;                 // REQUIRED for procedural meshes (GLB COLOR_0 sets it automatically)
mat.useMetalness = true; mat.metalness = 0; mat.gloss = 0.1;
mat.flatShading = true;                        // optional: faceted look WITHOUT duplicating vertices (new in 2.x)
mat.update();
entity.addComponent('render', { meshInstances: [new pc.MeshInstance(mesh, mat)], castShadows: true });
```

**Hardware instancing: 500 trees, one draw call (plus shadow passes)**
```ts
const data = new Float32Array(N * 16);         // one mat4 per instance (Mat4.setTRS(...).data)
const vb = new pc.VertexBuffer(device, pc.VertexFormat.getDefaultInstancingFormat(device), N, { data });
const mi = new pc.MeshInstance(treeMesh, mat);
mi.setInstancing(vb);                          // instancingCount auto = N; 2nd arg cull=false => never culled
forest.addComponent('render', { meshInstances: [mi], castShadows: true });
// set render.customAabb to all-instance bounds if you enable culling. Uses TEXCOORD6/7 attribute slots.
```

**Picking.** `Picker` is exported. It works on WebGL2. Use the async methods: the sync `getSelection` is not supported on WebGPU.
```ts
const picker = new pc.Picker(app, device.width, device.height, /*depth*/ true);
picker.prepare(camera.camera!, app.scene, [app.scene.layers.getLayerByName('World')!]);
const [hit] = await picker.getSelectionAsync(xDevicePx, yDevicePx);   // MeshInstance | GSplatComponent
const p = await picker.getWorldPointAsync(xDevicePx, yDevicePx);       // needs depth=true
// manual ray: works for anything with bounds, no GPU readback
const ray = new pc.Ray();
cam.screenToWorld(cssX, cssY, cam.nearClip, ray.origin);
cam.screenToWorld(cssX, cssY, cam.farClip, ray.direction);
ray.direction.sub(ray.origin).normalize();
meshInstance.aabb.intersectsRay(ray, hitPoint);   // also BoundingSphere/OrientedBox/Plane/Tri.intersectsRay
```
`Picker` returns the *whole* instanced `MeshInstance`, not which instance was hit. To pick a single tree, use a CPU ray against per-instance bounds (0.2–0.4 ms for 500), or, later, the server's physics raycast.

**Destroying things so GPU memory is freed (verified with `device._vram`)**
```ts
entity.destroy();                  // removes components + children; mesh refcounts drop
mesh.destroy(); material.destroy(); texture.destroy(); vertexBuffer.destroy();  // things you created yourself
// GLB containers: destroy every instantiated entity first, then
asset.unload(); app.assets.remove(asset);
```

### 4.2 Colyseus 0.18 server (`@colyseus/core` + `@colyseus/ws-transport`)

**Shared state using the schema v5 builder.** It needs no decorators and no tsconfig flags, and the same module works in the server, in Node clients and in a Vite browser bundle.
```ts
import { schema, t, type SchemaType } from '@colyseus/schema';
export const Player = schema({ name: t.string(), x: t.float32(), y: t.float32(), z: t.float32(),
  yaw: t.float32(), connected: t.boolean().default(true) }, 'Player');
export type Player = SchemaType<typeof Player>;
export const WorldState = schema({ worldId: t.string(), branch: t.string(), revision: t.uint32(),
  tick: t.uint32(), players: t.map(Player) }, 'WorldState');
export type WorldState = SchemaType<typeof WorldState>;
```

**Colyseus and Express on one port**
```ts
const app = express(); app.use(express.json({ limit: '16kb' }));   // your API routes on `app`
const httpServer = http.createServer(app);
const transport = new WebSocketTransport({ server: httpServer, maxPayload: 16 * 1024, pingInterval: 3000, pingMaxRetries: 2 });
const gameServer = new Server({ transport, greet: false });         // `gracefullyShutdown: true` (default) installs SIGINT/SIGTERM handlers
gameServer.define('world', WorldRoom, { patchRateMs: 50, tickHz: 30 } as WorldRoomCreateOptions)
          .filterBy(['worldId', 'branch']);                          // matchmaking key
await gameServer.listen(2567);                                       // also serves /matchmake/* on the same port
```
The docs show the same server through `defineServer({ rooms: { world: defineRoom(WorldRoom) } })`. Both APIs exist in 0.18.30. `TransportOptions` extends `ws` `ServerOptions`, so `maxPayload`, `verifyClient` and `perMessageDeflate` pass straight through. There is also a `beforeUpgrade(request, context)` hook.

**Room.** Every name below is from `Room.d.ts` in 0.18.30.
```ts
class WorldRoom extends Room<{ state: WorldState; client: Client<{ auth: TicketClaims; userData: {...} }> }> {
  maxClients = 16;
  maxMessagesPerSecond = 40;          // per-client rate limit; exceeding => close 4002
  // Static onAuth: runs during the HTTP matchmake request (before a room is chosen/created).
  static async onAuth(token: string | undefined, options: WorldJoinOptions, context: AuthContext) {
    const claims = verifyTicket(options.ticket, SECRET);       // throw new ServerError(4401, '…') to reject
    if (claims.worldId !== options.worldId || claims.branch !== options.branch) throw new ServerError(4403, '…');
    return claims;                                             // => client.auth (instance onAuth then skipped)
  }
  // Alternative: instance onAuth(client, options, context) runs at WS connect; return value => client.auth.
  // context = { token?: string, ip?: string, headers: Headers, req? (static/HTTP only) }

  messages = {                                                 // declarative handlers (or this.onMessage(type, schema?, cb))
    move: validate(z.object({ ix: z.number().min(-1).max(1), iz: z.number().min(-1).max(1), yaw: z.number() }),
                   (client, m) => { client.userData = m; }),   // invalid payload => client closed 4002
    ping: (client, payload) => ({ pong: payload }),            // return value answers client room.request('ping', …)
  };
  onCreate(options) {
    this.state = new WorldState();                             // `this.setState()` is deprecated
    this.patchRate = options.patchRateMs ?? 50;                // ms; `setPatchRate()` is deprecated; null = manual broadcastPatch()
    this.setFixedTimestep((ctx) => { /* ctx.dt === 1/30 exactly, ctx.tick */ }, 30);  // setSimulationInterval→setTimestep (variable dt)
  }
  onJoin(client, options) { client.auth /* claims */; this.state.players.set(client.sessionId, new Player()); }
  onDrop(client, code) {                                        // NEW in 0.18: unexpected disconnects land here
    if (code === CloseCode.WITH_ERROR || code === CloseCode.SERVER_SHUTDOWN) return;   // kicked => no grace
    this.allowReconnection(client, 10).catch(() => {});         // seconds | "manual"; timeout => onLeave
  }
  onReconnect(client) { /* same sessionId, same client.auth */ }
  onLeave(client, code) { this.state.players.delete(client.sessionId); } // consented (4000) or after grace
  onBeforeShutdown() { this.broadcast('server-shutdown', {}); void this.disconnect(CloseCode.SERVER_SHUTDOWN); }
  onDispose() { /* persist */ }
}
```
Graceful shutdown: call `await gameServer.gracefullyShutdown(false)`. Each room then runs `onBeforeShutdown`; the default calls `disconnect()`. Clients get `4001`, then each room runs `onDispose`.

Close codes (`CloseCode`): `CONSENTED 4000`, `SERVER_SHUTDOWN 4001`, `WITH_ERROR 4002` (validation, rate limit, unhandled message type), `FAILED_TO_RECONNECT 4003`, `MAY_TRY_RECONNECT 4010`. A ws payload over the limit gives `1009`.

**Server-issued seat reservations.** This is the flow our API server will use.
```ts
// in the API route, after authenticating the user:
const ticket = mintTicket(user.id, worldId, branch, role, 30);
const reservation = await matchMaker.joinOrCreate('world', { worldId, branch, ticket },
                                                  createAuthContext({ headers: {} }));
res.json(reservation);            // { name, sessionId, roomId, processId }; consume within seatReservationTimeout (15 s)
// lower level, when you already have auth data and want no onAuth at all:
const listing = await matchMaker.findOneRoomAvailable('world', { worldId, branch });   // or matchMaker.createRoom('world', opts)
const r = await matchMaker.reserveSeatFor(listing, { worldId, branch }, claims);       // claims => client.auth
```
Without an `AuthContext` argument, `matchMaker.joinOrCreate/create/join` **skip `onAuth` entirely**, and `client.auth` stays undefined. `joinOrCreate` takes a per-filter lock: 3 concurrent requests for a new world produced exactly one room. Prefer it over hand-rolled `findOneRoomAvailable` + `createRoom`, which can race.

### 4.3 Colyseus client (`@colyseus/sdk` 0.18.10, same code in Node and browser)

```ts
import { Client, Callbacks } from '@colyseus/sdk';
const client = new Client('http://127.0.0.1:2567');             // http(s) URL; ws URL is derived
const room = await client.joinOrCreate('world', { worldId, branch, ticket }, WorldState); // 3rd arg optional
const room2 = await client.consumeSeatReservation(reservationFromApi, WorldState);

// State callbacks — register ONCE per Room object, right after join:
const cb = Callbacks.get(room);
cb.onAdd('players', (player, sessionId) => {                     // immediate: fires for existing entries too
  cb.listen(player, 'x', (value, prev) => { /* … */ });
  cb.onChange(player, () => { /* any field */ });
});
cb.onRemove('players', (player, sessionId) => { /* … */ });
cb.listen('revision', (value, prev) => { /* … */ });             // fires once immediately, then per changed patch
// (getStateCallbacks(room) / Callbacks.getLegacy(room) = the older `$` proxy API; still exported)

room.onMessage('chat', (m) => {});
room.send('move', { ix: 1, iz: 0, yaw: 0 });
const reply = await room.request('ping', { n: 7 });             // request/response (0.18)

// Reconnection
room.reconnection.minUptime = 5000;                              // default: no auto-reconnect in first 5 s
room.onDrop((code) => {});  room.onReconnect(() => {});          // auto: SAME Room object, callbacks survive
const token = room.reconnectionToken;                            // manual (e.g. after page reload):
const again = await client.reconnect(token, WorldState);         // NEW Room object => register callbacks again
await room.leave();                                              // consented (4000); leave(false) = simulated drop
```
The client needs no shared classes. Without a `rootSchema` the state is rebuilt by **reflection** and works the same (verified). Passing the shared class gives `instanceof WorldState` and type inference.

### 4.4 Rapier 0.21 (`@dimforge/rapier3d-compat`, same code in Node and browser)

```ts
import RAPIER from '@dimforge/rapier3d-compat';
await RAPIER.init();                                             // compat: inlined WASM, no bundler plugin
const world = new RAPIER.World({ x: 0, y: 0, z: 0 });           // characters integrate gravity themselves
world.timestep = 1 / 30;
// Heightfield: nrows/ncols = CELL counts; heights.length = (nrows+1)*(ncols+1);
// consecutive entries run along Z: heights[ix * (ncols+1) + iz]; scale = total extents, centred.
world.createCollider(RAPIER.ColliderDesc.heightfield(64, 64, heights, { x: 128, y: 1, z: 128 }));
world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z));
// (trimesh: ColliderDesc.trimesh(Float32Array verts, Uint32Array indices))

const kcc = world.createCharacterController(0.02);              // skin offset
kcc.setUp({ x: 0, y: 1, z: 0 });
kcc.enableAutostep(0.35, 0.2, false);                           // max step height, min landing width, dynamic bodies?
kcc.enableSnapToGround(0.3);
kcc.setMaxSlopeClimbAngle(45 * Math.PI / 180);
kcc.setMinSlopeSlideAngle(30 * Math.PI / 180);
kcc.setSlideEnabled(true);

const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(x, y, z));
const capsule = world.createCollider(RAPIER.ColliderDesc.capsule(0.5, 0.3), body);   // halfHeight, radius

// per tick, per character:
vy = grounded && vy <= 0 ? -0.5 : vy + -9.81 * dt;  if (grounded && jump) vy = 5;
kcc.computeColliderMovement(capsule, { x: vx * dt, y: vy * dt, z: vz * dt });
const mv = kcc.computedMovement(); const p = body.translation();
body.setNextKinematicTranslation({ x: p.x + mv.x, y: p.y + mv.y, z: p.z + mv.z });
grounded = kcc.computedGrounded();
// once per tick after all characters:
world.step();
// rollback: const snap = world.takeSnapshot(); const w2 = RAPIER.World.restoreSnapshot(snap);
// (character controllers are NOT in the snapshot: recreate + reconfigure them, and snapshot your vy/grounded)
```

---

## 5. Pitfalls hit, and how each was resolved

1. **No Node Playwright on this machine** (the brief said there was). The fix was a Python Playwright driver, `scripts/browser_check.py`, spawned from the Node probes. Nothing was installed.
2. **PlayCanvas `Geometry.colors` is RGBA8 0–255, not floats.** `Mesh.fromGeometry` calls `setColors32`. Float 0–1 colours rendered a black sky. `Mesh.setColors()` takes floats and `setColors32()` takes bytes.
3. **Engine URL loading cannot add auth headers, and it retries failures.** `AppBase` enables retry by default, so a 401 cost about 6 s over 5 retries. For the gateway: `fetch()` the bytes yourself, then use `new Asset(name, 'container', { url, filename, contents })`. To turn retries off: `app.loader.getHandler('container').maxRetries = 0`. Blob URLs need `loadFromUrlAndFilename(..., 'x.glb', ...)`.
4. **Procedural meshes need `diffuseVertexColor = true`** on the material. GLBs with `COLOR_0` get it automatically.
5. **`Picker` can't identify the instance inside an instanced `MeshInstance`.** Use CPU ray tests against per-instance bounds.
6. **Colyseus 0.18 split leave handling into `onDrop` and `onLeave`.** `allowReconnection` belongs in `onDrop`. Server kicks (4002 for validation or rate limit) and shutdown (4001) also arrive in `onDrop`. Without a guard, a kicked client gets a reconnection window. Fix: `if (code === CloseCode.WITH_ERROR || code === CloseCode.SERVER_SHUTDOWN) return;`.
7. **`allowReconnection()` returns a plain rejected Promise ("disposing") during shutdown.** Left unhandled, it **crashed the Node process**. Always use `.catch(() => {})`, or await it inside try/catch.
8. **Server-side `matchMaker.joinOrCreate` without an `AuthContext` silently skips `onAuth`.** Pass `createAuthContext({ headers: {} })` so the static `onAuth` runs. Alternatively, call `reserveSeatFor(room, options, authData)` directly.
9. **`define()` default options override client options.** They are merged as `merge({}, clientOptions, defineOptions)`, so server config such as `patchRateMs` cannot be spoofed. Keys you don't define still come from the client: treat `onCreate(options)` as untrusted except for fields verified in `onAuth`. `define()` types its defaults as the *full* onCreate options, which needs a cast for partial defaults.
10. **Callback double-registration.** Registering callbacks inside `onStateChange` gave 5× callbacks for one change. Register once per Room object, right after join. After `client.reconnect()` you get a *new* Room object, so register again. Automatic reconnect keeps the same object, so don't re-register.
11. **The SDK does not auto-reconnect during the first 5 s** (`reconnection.minUptime = 5000`). Tests that drop early need `room.reconnection.minUptime = 0`.
12. **Schema decorators** (`npm run probe:schema-decorators`). `@type()` works **only** with `experimentalDecorators: true` and `useDefineForClassFields: false`:
    - `useDefineForClassFields: true`: schema throws "own property that hides its synced accessor".
    - Without `experimentalDecorators` (TC39 decorators): it throws `TypeError` in `annotations.ts`.
    - Our tsconfig targets ES2022, where `useDefineForClassFields` defaults to true.
    - **Recommendation:** use the `schema()`/`t` builder, which needs no flags and is what the docs now recommend. It also avoids worrying about Vite 8's Oxc decorator handling.
13. **Rapier heightfield parameters are not what the doc comment implies.** `nrows`/`ncols` are cell counts, and heights has `(nrows+1)*(ncols+1)` entries, with consecutive entries along Z. Passing vertex counts gave `RuntimeError: unreachable`, a WASM panic with no message. I verified the layout with raycasts.
14. **Rapier snapshots exclude the character controller and your own character state.** Recreate the KCC, and store `vy`/`grounded` yourself. With that, replay is bit-identical.
15. **A validation error is logged with a stack trace on the server**, from `standardValidate`. That is noisy under attack. Define `onUncaughtException` or a logger filter in the real server.
16. **The ws `maxPayload` default in the docs is 4 KiB.** Set it explicitly: we used 16 KiB, and over-limit frames close with 1009. Large data (GLBs, manifests) must go over HTTP, never through room messages.

## 6. Decisions and open questions

- **Colyseus stack:** `@colyseus/core` + `@colyseus/ws-transport` + `@colyseus/schema` 5 on the server, `@colyseus/sdk` 0.18 on the client. Put state classes in `packages/protocol`, built with `schema()`. Room tickets are HMAC-signed by the API. The API issues seat reservations through `matchMaker.joinOrCreate(..., createAuthContext(...))` with `filterBy(['worldId','branch'])`, and the client only calls `consumeSeatReservation`. All of this is proven end to end, including concurrency.
- **Rapier works well enough to adopt.** The KCC covers walk, wall, step, ledge, slope and jump with very little code. The 30 Hz tick costs ~0.3 ms with 8 characters and 512 colliders, and the same module runs in the browser with bit-identical results on this machine. The cost is bundle size: **~1.6 MB gzipped** for the compat build.
  - For the client, lazy-load physics only in Play mode.
  - Consider the non-compat `@dimforge/rapier3d` with `vite-plugin-wasm` (~1.17 MB gzipped wasm, cacheable separately).
  - If the client only needs prediction for its own capsule, a small shared capsule-vs-heightfield/AABB solver in `packages/simulation` would be tens of KB. It could run alongside server-side Rapier for authority, with reconciliation absorbing small differences.
- **Determinism caveat.** The bit-identical results are only proven for Node vs Chromium on one x86-64 machine, for both builds. Cross-architecture determinism (ARM/mobile, other browsers) needs `rapier3d-deterministic-compat`. It is about 25% slower per tick here (0.41 vs 0.32 ms) and is untested on other CPUs. If client prediction only needs to be *close*, with the server authoritative, the regular compat build is fine.
- **Uncertain or not probed:**
  - WebGPU rendering (no adapter headless).
  - `DynamicSkyEffect` / `CameraFrame`.
  - PlayCanvas bundle tree-shaking. 406 KB gzipped with `import * as pc`. Try named imports.
  - Redis presence/driver for multi-process matchmaking.
  - `@colyseus/sdk` `Predict`/`defineInput` client prediction.
  - uWebSockets transport.
  - Real-GPU frame times.
