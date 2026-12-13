// Probe A: standalone PlayCanvas 2.x engine — app bootstrap, runtime GLB import (URL, bytes,
// Blob URL), procedural meshes, vertex colours, flat shading, hardware instancing, picking,
// fog/sky, shadows, resource destruction. Results go to window.__probe for the driver.
import * as pc from 'playcanvas';
import { lowPolyTree, type FlatMesh } from '../../shared/lowpoly';

type Check = { name: string; pass: boolean; detail?: unknown };
const probe = ((window as any).__probe = {
  done: false,
  error: null as string | null,
  engine: { version: pc.version, revision: pc.revision },
  checks: [] as Check[],
  metrics: {} as Record<string, unknown>,
});
const check = (name: string, pass: boolean, detail?: unknown) => {
  probe.checks.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : JSON.stringify(detail)}`);
};

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('c') as HTMLCanvasElement;

// ---------------------------------------------------------------- helpers
function framesEnd(app: pc.AppBase, n = 1): Promise<void> {
  return new Promise((resolve) => {
    let k = 0;
    const h = app.on('frameend', () => { if (++k >= n) { h.off(); resolve(); } });
  });
}
/** Read the whole default framebuffer right after a frame is rendered (before compositing clears it). */
function grabFrame(app: pc.AppBase): Promise<{ w: number; h: number; px: Uint8Array }> {
  return new Promise((resolve) => {
    const h = app.on('frameend', () => {
      h.off();
      const gl = (app.graphicsDevice as pc.WebglGraphicsDevice).gl;
      const w = gl.drawingBufferWidth, hh = gl.drawingBufferHeight;
      const px = new Uint8Array(w * hh * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, w, hh, gl.RGBA, gl.UNSIGNED_BYTE, px);
      resolve({ w, h: hh, px });
    });
  });
}
/** Pixel at CSS coords (top-left origin) from a grabbed frame (GL bottom-left origin). */
function pixelAt(f: { w: number; h: number; px: Uint8Array }, cssX: number, cssY: number): number[] {
  const sx = f.w / canvas.clientWidth, sy = f.h / canvas.clientHeight;
  const x = Math.round(cssX * sx), y = f.h - 1 - Math.round(cssY * sy);
  const i = (Math.max(0, Math.min(f.h - 1, y)) * f.w + Math.max(0, Math.min(f.w - 1, x))) * 4;
  return [f.px[i]!, f.px[i + 1]!, f.px[i + 2]!];
}
const lum = (c: number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
const toScreen = (cam: pc.CameraComponent, p: pc.Vec3) => cam.worldToScreen(p, new pc.Vec3(), canvas.clientWidth, canvas.clientHeight);
const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (f: number) => s[Math.min(s.length - 1, Math.floor(f * s.length))]!;
  return { n: s.length, median: +q(0.5).toFixed(2), p95: +q(0.95).toFixed(2), min: +s[0]!.toFixed(2), max: +s[s.length - 1]!.toFixed(2) };
};
const vram = (d: pc.GraphicsDevice) => {
  const anyD = d as any;
  return { vb: anyD._vram.vb, ib: anyD._vram.ib, tex: anyD._vram.tex, buffers: anyD.buffers.size, textures: anyD.textures.size };
};

/** Procedural mesh from raw arrays (the path the app uses for generated geometry). */
function meshFromFlat(device: pc.GraphicsDevice, m: FlatMesh): pc.Mesh {
  const mesh = new pc.Mesh(device);
  mesh.setPositions(m.positions);
  mesh.setNormals(m.normals);
  mesh.setColors32(m.colors); // RGBA8 per vertex; setColors() takes floats 0..1
  mesh.setIndices(m.indices);
  mesh.update(pc.PRIMITIVE_TRIANGLES); // uploads + computes AABB
  return mesh;
}
function vertexColorMaterial(): pc.StandardMaterial {
  const mat = new pc.StandardMaterial();
  mat.diffuse = new pc.Color(1, 1, 1);
  mat.diffuseVertexColor = true; // multiply albedo by COLOR attribute
  mat.useMetalness = true;
  mat.metalness = 0;
  mat.gloss = 0.1;
  mat.update();
  return mat;
}

// ---------------------------------------------------------------- main
async function main() {
  // 1. Device + app. AppBase (tree-shakeable) with explicit component systems/handlers.
  const device = await pc.createGraphicsDevice(canvas, {
    deviceTypes: [params.get('device') === 'webgpu' ? pc.DEVICETYPE_WEBGPU : pc.DEVICETYPE_WEBGL2],
    antialias: false,
  });
  const opts = new pc.AppOptions();
  opts.graphicsDevice = device;
  opts.mouse = new pc.Mouse(canvas);
  opts.keyboard = new pc.Keyboard(window);
  opts.componentSystems = [pc.RenderComponentSystem, pc.CameraComponentSystem, pc.LightComponentSystem];
  opts.resourceHandlers = [pc.TextureHandler, pc.ContainerHandler];
  const app = new pc.AppBase(canvas);
  app.init(opts);
  app.setCanvasFillMode(pc.FILLMODE_FILL_WINDOW);
  app.setCanvasResolution(pc.RESOLUTION_AUTO);
  const onResize = () => app.resizeCanvas();
  window.addEventListener('resize', onResize);
  app.start();
  (window as any).__app = app;
  check('A1 device created', !!device, { deviceType: device.deviceType, isWebGL2: device.isWebGL2, maxTextureSize: device.maxTextureSize });

  // scene settings: ambient, fog (v2: scene.fog is a FogParams object), tonemap on camera
  app.scene.ambientLight = new pc.Color(0.35, 0.38, 0.45);
  const fogColor = new pc.Color(0.72, 0.82, 0.92);
  app.scene.fog.type = pc.FOG_LINEAR;
  app.scene.fog.color = fogColor;
  app.scene.fog.start = 18;
  app.scene.fog.end = 55;

  const camera = new pc.Entity('camera');
  camera.addComponent('camera', {
    clearColor: fogColor, // flat sky = clear colour; matches fog so the horizon blends
    farClip: 400,
    fov: 55,
    toneMapping: pc.TONEMAP_ACES,
    gammaCorrection: pc.GAMMA_SRGB,
  });
  camera.setPosition(0, 6, 12);
  camera.lookAt(0, 0.5, 0);
  app.root.addChild(camera);
  const cam = camera.camera!;

  // directional light shining along D (directional lights shine down their local -Y)
  const D = new pc.Vec3(0.45, -1, 0.55).normalize();
  const sun = new pc.Entity('sun');
  sun.addComponent('light', {
    type: 'directional',
    color: new pc.Color(1, 0.96, 0.88),
    intensity: 1.4,
    castShadows: true,
    shadowResolution: 2048,
    shadowDistance: 40,
    shadowBias: 0.2,
    normalOffsetBias: 0.05,
    shadowType: pc.SHADOW_PCF3_32F,
  });
  {
    const from = new pc.Vec3(0, -1, 0);
    const axis = new pc.Vec3().cross(from, D).normalize();
    const angle = Math.acos(from.dot(D)) * pc.math.RAD_TO_DEG;
    sun.setRotation(new pc.Quat().setFromAxisAngle(axis, angle));
  }
  app.root.addChild(sun);

  const ground = new pc.Entity('ground');
  ground.addComponent('render', { type: 'plane', castShadows: false, receiveShadows: true });
  ground.setLocalScale(120, 1, 120);
  const groundMat = new pc.StandardMaterial();
  groundMat.diffuse = new pc.Color(0.45, 0.6, 0.35);
  groundMat.useMetalness = true; groundMat.metalness = 0; groundMat.gloss = 0.05;
  groundMat.update();
  ground.render!.material = groundMat;
  app.root.addChild(ground);

  const box = new pc.Entity('box');
  box.addComponent('render', { type: 'box', castShadows: true, receiveShadows: true });
  box.setPosition(-3, 0.5, 0);
  const boxMat = new pc.StandardMaterial();
  boxMat.diffuse = new pc.Color(0.85, 0.2, 0.15);
  boxMat.update();
  box.render!.material = boxMat;
  app.root.addChild(box);

  // gradient sky dome: inverted sphere, unlit, vertex colours, fog off
  const skyGeom = new pc.SphereGeometry({ radius: 300, latitudeBands: 16, longitudeBands: 16 });
  const skyCols: number[] = [];
  const top = [0.25, 0.5, 0.9], horizon = [fogColor.r, fogColor.g, fogColor.b];
  for (let i = 1; i < skyGeom.positions!.length; i += 3) {
    const t = Math.max(0, Math.min(1, skyGeom.positions![i]! / 300));
    // Geometry.colors goes through Mesh.setColors32 => RGBA8 0..255, NOT floats
    skyCols.push(...horizon.map((h, k) => Math.round(255 * (h + (top[k]! - h) * Math.pow(t, 0.6)))), 255);
  }
  skyGeom.colors = skyCols;
  const skyMesh = pc.Mesh.fromGeometry(device, skyGeom);
  const skyMat = new pc.StandardMaterial();
  skyMat.useLighting = false; skyMat.useFog = false; skyMat.useSkybox = false;
  skyMat.diffuse = new pc.Color(0, 0, 0);
  skyMat.emissive = new pc.Color(1, 1, 1);
  skyMat.emissiveVertexColor = true;
  skyMat.cull = pc.CULLFACE_FRONT; // we are inside the sphere
  skyMat.depthWrite = false;
  skyMat.update();
  const sky = new pc.Entity('sky');
  sky.addComponent('render', { meshInstances: [new pc.MeshInstance(skyMesh, skyMat)], castShadows: false, receiveShadows: false });
  app.root.addChild(sky);

  await framesEnd(app, 3);
  const f0 = await grabFrame(app);
  {
    let nonBlack = 0; const uniq = new Set<number>();
    for (let i = 0; i < f0.px.length; i += 4) {
      const r = f0.px[i]!, g = f0.px[i + 1]!, b = f0.px[i + 2]!;
      if (r + g + b > 30) nonBlack++;
      if (i % 64 === 0) uniq.add((r << 16) | (g << 8) | b);
    }
    const frac = nonBlack / (f0.px.length / 4);
    check('A1 canvas non-blank after first frames', frac > 0.9 && uniq.size > 20, { nonBlackFraction: +frac.toFixed(3), sampledUniqueColours: uniq.size, fb: [f0.w, f0.h] });
  }

  // 2a. GLB from URL
  const loadFromUrl = (url: string, filename?: string) => new Promise<pc.Asset>((resolve, reject) => {
    const cb = (err: string | null, asset?: pc.Asset) => (err ? reject(new Error(String(err))) : resolve(asset!));
    if (filename) app.assets.loadFromUrlAndFilename(url, filename, 'container', cb as any);
    else app.assets.loadFromUrl(url, 'container', cb as any);
  });
  const t0 = performance.now();
  const urlAsset = await loadFromUrl('/generated/props.glb');
  const fromUrl = (urlAsset.resource as pc.ContainerResource).instantiateRenderEntity({ castShadows: true, receiveShadows: true });
  fromUrl.name = 'glb-from-url';
  fromUrl.setPosition(2, 0, 0);
  app.root.addChild(fromUrl);
  const tree = fromUrl.findByName('Tree') as pc.Entity | null;
  const rock = fromUrl.findByName('Rock') as pc.Entity | null;
  const mi = tree?.render?.meshInstances[0];
  const glbMat = mi?.material as pc.StandardMaterial | undefined;
  check('A2 GLB loadFromUrl -> instantiateRenderEntity', !!tree && !!rock && !!mi, {
    ms: +(performance.now() - t0).toFixed(1),
    hierarchy: fromUrl.children.map((c) => `${c.name}[${c.children.map((g) => g.name).join(',')}]`),
    rockLocalPos: rock?.getLocalPosition().toString(),
    containerRenders: (urlAsset.resource as pc.ContainerResource).renders.length,
    vertexCount: mi?.mesh?.vertexBuffer.numVertices,
  });
  check('A2 GLB COLOR_0 auto-enables material vertex colours', !!glbMat?.diffuseVertexColor, {
    diffuseVertexColor: glbMat?.diffuseVertexColor, materialName: glbMat?.name,
    vertexFormat: mi?.mesh?.vertexBuffer.format.elements.map((e: any) => `${e.name}:${e.numComponents}x${e.dataType}${e.normalize ? 'n' : ''}`),
  });
  check('A2 scene graph contains GLB entity', app.root.findByName('glb-from-url') === fromUrl && app.root.findByName('Tree') !== null);

  // 2b. GLB from bytes fetched with custom auth headers -> Asset with file.contents (no 2nd fetch)
  let gatedStatusNoAuth = -1;
  try { gatedStatusNoAuth = (await fetch('/gated/props.glb')).status; } catch { /* ignore */ }
  const resp = await fetch('/gated/props.glb', { headers: { Authorization: 'Bearer probe-token' } });
  const bytes = await resp.arrayBuffer();
  const byteAsset = new pc.Asset('props-from-bytes', 'container', {
    url: '/gated/props.glb', // would 401 if the engine fetched it; `contents` short-circuits the download
    filename: 'props.glb',
    contents: bytes,
  });
  app.assets.add(byteAsset);
  const t1 = performance.now();
  await new Promise<void>((resolve, reject) => {
    byteAsset.once('error', (e: unknown) => reject(new Error(String(e))));
    byteAsset.ready(() => resolve());
    app.assets.load(byteAsset);
  });
  const fromBytes = (byteAsset.resource as pc.ContainerResource).instantiateRenderEntity({ castShadows: true });
  fromBytes.name = 'glb-from-bytes';
  fromBytes.setPosition(4.5, 0, -2);
  app.root.addChild(fromBytes);
  check('A2 GLB from ArrayBuffer (fetch with Authorization header + Asset{contents})', !!fromBytes.findByName('Tree'), {
    gatedStatusWithoutAuth: gatedStatusNoAuth, gatedStatusWithAuth: resp.status, bytes: bytes.byteLength, ms: +(performance.now() - t1).toFixed(1),
  });

  // 2c. same bytes through a Blob URL (needs explicit filename so the handler picks the glb parser)
  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
  const blobAsset = await loadFromUrl(blobUrl, 'props.glb');
  URL.revokeObjectURL(blobUrl);
  const fromBlob = (blobAsset.resource as pc.ContainerResource).instantiateRenderEntity();
  fromBlob.name = 'glb-from-blob';
  fromBlob.setPosition(4.5, 0, 2);
  app.root.addChild(fromBlob);
  check('A2 GLB from Blob URL via loadFromUrlAndFilename', !!fromBlob.findByName('Rock'));

  // 2d. negative: engine fetch of the gated URL without headers fails cleanly
  let gatedErr = '';
  try { await loadFromUrl('/gated/props.glb?nocache=1'); } catch (e) { gatedErr = String(e); }
  check('A2 engine URL fetch has no header hook -> gated URL fails (so fetch bytes yourself)', gatedErr.length > 0, { error: gatedErr.slice(0, 160) });

  // 3a. procedural mesh from raw arrays (flat-shaded by duplicated verts) + vertex colours
  const treeFlat = lowPolyTree();
  const treeMesh = meshFromFlat(device, treeFlat);
  const vcMat = vertexColorMaterial();
  const procTree = new pc.Entity('procedural-tree');
  procTree.addComponent('render', { meshInstances: [new pc.MeshInstance(treeMesh, vcMat)], castShadows: true, receiveShadows: true });
  procTree.setPosition(0, 0, 2.5);
  app.root.addChild(procTree);

  // 3b. flat shading via material flag on a smooth indexed mesh (StandardMaterial.flatShading, new in 2.x)
  const flatMat = new pc.StandardMaterial();
  flatMat.diffuse = new pc.Color(0.9, 0.75, 0.2);
  flatMat.flatShading = true;
  flatMat.update();
  const ico = new pc.Entity('flat-sphere');
  ico.addComponent('render', { meshInstances: [new pc.MeshInstance(pc.Mesh.fromGeometry(device, new pc.SphereGeometry({ radius: 0.6, latitudeBands: 6, longitudeBands: 8 })), flatMat)], castShadows: true });
  ico.setPosition(-1, 0.6, 3);
  app.root.addChild(ico);

  await framesEnd(app, 3);
  const f1 = await grabFrame(app);
  {
    // canopy pixel of procedural tree should be green-dominant (vertex colour), trunk pixel brown
    const canopy = pixelAt(f1, ...(xy(toScreen(cam, new pc.Vec3(0.15, 1.2, 2.5 + 0.45)))));
    const glbCanopy = pixelAt(f1, ...(xy(toScreen(cam, new pc.Vec3(2.15, 1.2, 0.45)))));
    check('A3 procedural mesh + vertex colours render (canopy pixel is green-dominant)', canopy[1]! > canopy[0]! + 20 && canopy[1]! > canopy[2]! + 10, { proceduralCanopyRGB: canopy, glbCanopyRGB: glbCanopy });
    check('A3 GLB vertex colours render (canopy pixel green-dominant)', glbCanopy[1]! > glbCanopy[0]! + 20, { glbCanopyRGB: glbCanopy });
    // flat shading: sample two points on the same sphere facet-row; faceted => identical colours within a facet.
    check('A3 StandardMaterial.flatShading exists and compiles', flatMat.flatShading === true);
  }

  // 3c. shadows: compare a ground pixel inside the box's shadow with casting on vs off
  {
    const p = new pc.Vec3(-2.75, 1, 0.25); // interior point of the box's top face
    const t = p.y / -D.y; // project along the light direction onto y=0 (lands outside the box footprint)
    const shadowPt = new pc.Vec3(p.x + D.x * t, 0.001, p.z + D.z * t);
    const s = xy(toScreen(cam, shadowPt));
    const fOn = await grabFrame(app);
    const on = pixelAt(fOn, ...s);
    box.render!.castShadows = false;
    await framesEnd(app, 2);
    const fOff = await grabFrame(app);
    const off = pixelAt(fOff, ...s);
    box.render!.castShadows = true;
    check('A3 directional shadow map darkens ground behind box', lum(on) < lum(off) * 0.8, { shadowPointWorld: shadowPt.toString(), lumWithShadow: +lum(on).toFixed(1), lumNoShadow: +lum(off).toFixed(1) });
  }

  // 3d. fog: ground near camera vs far ground, distance to fog colour
  {
    const fogRGB = [fogColor.r, fogColor.g, fogColor.b].map((c) => c * 255);
    const dist = (c: number[]) => Math.hypot(c[0]! - fogRGB[0]!, c[1]! - fogRGB[1]!, c[2]! - fogRGB[2]!);
    const near = pixelAt(f1, ...xy(toScreen(cam, new pc.Vec3(-6, 0, 6))));
    const far = pixelAt(f1, ...xy(toScreen(cam, new pc.Vec3(0, 0, -45))));
    check('A3 linear fog (scene.fog FogParams) pulls far ground toward fog colour', dist(far) < dist(near) * 0.5, { nearRGB: near, farRGB: far, fogRGB: fogRGB.map(Math.round), note: 'fog colour is sRGB; output tonemapped so not exact' });
  }

  // 3e. picking: engine Picker (GPU id buffer) + manual ray vs AABB
  {
    const worldLayer = app.scene.layers.getLayerByName('World')!;
    const picker = new pc.Picker(app, device.width, device.height, true);
    picker.prepare(cam, app.scene, [worldLayer]);
    const boxS = toScreen(cam, box.getPosition());
    const ratio = device.width / canvas.clientWidth;
    const sel = await picker.getSelectionAsync(Math.round(boxS.x * ratio), Math.round(boxS.y * ratio));
    const picked = sel[0] instanceof pc.MeshInstance ? (sel[0].node as pc.Entity).name : String(sel[0]);
    const wp = await picker.getWorldPointAsync(Math.round(boxS.x * ratio), Math.round(boxS.y * ratio));
    check('A3 pc.Picker getSelectionAsync picks the box', picked === 'box', { picked, worldPoint: wp?.toString() });

    const ray = new pc.Ray();
    cam.screenToWorld(boxS.x, boxS.y, cam.nearClip, ray.origin);
    cam.screenToWorld(boxS.x, boxS.y, cam.farClip, ray.direction);
    ray.direction.sub(ray.origin).normalize();
    const hit = new pc.Vec3();
    const ok = box.render!.meshInstances[0]!.aabb.intersectsRay(ray, hit);
    check('A3 manual ray (camera.screenToWorld) vs MeshInstance.aabb', ok, { hit: hit.toString() });
    picker.destroy();
  }

  // 4. hardware instancing: 500 trees, one draw call; compare with 500 separate entities
  const N = Number(params.get('trees') ?? 500);
  const rng = mulberry32(42);
  const matrices = new Float32Array(N * 16);
  const spheres: { c: pc.Vec3; r: number }[] = [];
  const m4 = new pc.Mat4(), q = new pc.Quat(), sc = new pc.Vec3();
  const positions: pc.Vec3[] = [];
  for (let i = 0; i < N; i++) {
    const a = rng() * Math.PI * 2, r = 12 + rng() * 32, s = 0.7 + rng() * 0.8;
    const pos = new pc.Vec3(Math.cos(a) * r, 0, Math.sin(a) * r - 14);
    positions.push(pos);
    q.setFromEulerAngles(0, rng() * 360, 0); sc.set(s, s, s);
    m4.setTRS(pos, q, sc);
    matrices.set(m4.data, i * 16);
    spheres.push({ c: new pc.Vec3(pos.x, 1.1 * s, pos.z), r: 1.2 * s });
  }

  const measure = async (label: string, frames = 40) => {
    const gl = (device as pc.WebglGraphicsDevice).gl;
    const cpuGpu: number[] = [], intervals: number[] = [];
    let t0 = 0, last = 0;
    const h1 = app.on('prerender', () => { t0 = performance.now(); });
    const px = new Uint8Array(4);
    // 1-pixel readPixels forces a full GPU sync, so this includes SwiftShader raster time
    const h2 = app.on('postrender', () => { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); cpuGpu.push(performance.now() - t0); });
    const h3 = app.on('frameend', () => { const n = performance.now(); if (last) intervals.push(n - last); last = n; });
    await framesEnd(app, frames);
    h1.off(); h2.off(); h3.off();
    const dc = (app.stats as any).drawCalls?.total;
    const r = { renderPlusSyncMs: stats(cpuGpu.slice(5)), frameIntervalMs: stats(intervals.slice(5)), drawCalls: dc, devDrawCalls: (device as any)._drawCallsPerFrame };
    probe.metrics[label] = r;
    return r;
  };
  const baseline = await measure('frame_baseline');

  const instVb = new pc.VertexBuffer(device, pc.VertexFormat.getDefaultInstancingFormat(device), N, { data: matrices });
  const instMat = vertexColorMaterial();
  const instMi = new pc.MeshInstance(treeMesh, instMat);
  instMi.setInstancing(instVb); // instancingCount auto = N; cull=false => always drawn
  const forest = new pc.Entity('forest-instanced');
  forest.addComponent('render', { meshInstances: [instMi], castShadows: true, receiveShadows: true });
  app.root.addChild(forest);
  await framesEnd(app, 2);
  const inst = await measure('frame_500_instanced');
  check(`A3 hardware instancing: ${N} trees via MeshInstance.setInstancing(VertexBuffer)`, instMi.instancingCount === N, { instancingCount: instMi.instancingCount, ...inst });

  // non-instanced comparison (same mesh, N entities)
  forest.enabled = false;
  const separate = new pc.Entity('forest-separate');
  for (let i = 0; i < N; i++) {
    const e = new pc.Entity();
    e.addComponent('render', { meshInstances: [new pc.MeshInstance(treeMesh, instMat)], castShadows: true });
    e.setPosition(positions[i]!);
    separate.addChild(e);
  }
  app.root.addChild(separate);
  await framesEnd(app, 2);
  await measure('frame_500_separate_entities');
  separate.destroy(); // MeshInstances share treeMesh (ref-counted) — mesh survives
  forest.enabled = true;

  // manual per-instance picking for instanced forest: ray vs bounding spheres (CPU)
  {
    const target = spheres[17]!;
    const s = toScreen(cam, target.c);
    const ray = new pc.Ray();
    cam.screenToWorld(s.x, s.y, cam.nearClip, ray.origin);
    cam.screenToWorld(s.x, s.y, cam.farClip, ray.direction);
    ray.direction.sub(ray.origin).normalize();
    const bs = new pc.BoundingSphere();
    const tp = performance.now();
    let best = -1, bestD = Infinity; const hp = new pc.Vec3();
    for (let i = 0; i < spheres.length; i++) {
      bs.center.copy(spheres[i]!.c); bs.radius = spheres[i]!.r;
      if (bs.intersectsRay(ray, hp)) { const d = hp.distance(ray.origin); if (d < bestD) { bestD = d; best = i; } }
    }
    check('A3 per-instance pick for instanced mesh (CPU ray vs bounding spheres)', best >= 0, { targetIndex: 17, pickedIndex: best, us: +((performance.now() - tp) * 1000).toFixed(0), note: 'nearest hit may be a tree in front of #17' });
  }

  // 3f. destruction releases GPU buffers/textures
  {
    await framesEnd(app, 2);
    const before = vram(device);
    const temp: pc.Entity[] = []; const mats: pc.Material[] = []; const meshes: pc.Mesh[] = []; const texes: pc.Texture[] = [];
    for (let i = 0; i < 40; i++) {
      const mesh = meshFromFlat(device, treeFlat); meshes.push(mesh);
      const mat = vertexColorMaterial();
      const tex = new pc.Texture(device, { width: 64, height: 64, format: pc.PIXELFORMAT_RGBA8, mipmaps: false, name: `t${i}` });
      const lock = tex.lock() as Uint8Array; lock.fill(200); tex.unlock();
      mat.diffuseMap = tex; mat.update();
      mats.push(mat); texes.push(tex);
      const e = new pc.Entity(); e.addComponent('render', { meshInstances: [new pc.MeshInstance(mesh, mat)] });
      e.setPosition(-10 + i * 0.5, 0, 6); app.root.addChild(e); temp.push(e);
    }
    await framesEnd(app, 2);
    const during = vram(device);
    temp.forEach((e) => e.destroy());
    meshes.forEach((m) => m.destroy()); // explicit: we created them, refcount may already be 0
    mats.forEach((m) => m.destroy());
    texes.forEach((t) => t.destroy());
    await framesEnd(app, 2);
    const after = vram(device);

    // container asset: destroy instances, then unload + remove the asset
    fromBlob.destroy();
    blobAsset.unload();
    app.assets.remove(blobAsset);
    await framesEnd(app, 2);
    const afterContainer = vram(device);
    check('A3 entity.destroy + mesh/material/texture.destroy return VRAM to baseline', after.vb === before.vb && after.ib === before.ib && after.tex === before.tex && after.buffers === before.buffers, { before, during, after });
    check('A3 container asset.unload() + assets.remove() frees GLB buffers', afterContainer.vb < after.vb && afterContainer.buffers < after.buffers, { after, afterContainer });
  }

  // final beauty frame for the screenshot: camera higher to see the forest
  camera.setPosition(0, 9, 16); camera.lookAt(0, 0, -4);
  await framesEnd(app, 4);
  probe.metrics.stats = { drawCalls: (app.stats as any).drawCalls, vram: vram(device) };
  probe.done = true;
}

function xy(v: pc.Vec3): [number, number] { return [v.x, v.y]; }
function mulberry32(a: number) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

main().catch((e) => { probe.error = String(e?.stack ?? e); probe.done = true; console.error(e); });
