// Shared Rapier character simulation used by the Node probe AND the browser page, so the same
// code (and the same results hash) can be compared across runtimes.
// The RAPIER module is injected: `@dimforge/rapier3d-compat` or `-deterministic-compat`.
type R = typeof import('@dimforge/rapier3d-compat');

export const DT = 1 / 30;
export const GRAVITY = -9.81;
export const CAPSULE_HALF = 0.5, CAPSULE_R = 0.3; // centre is 0.8 m above the feet
export const CENTER_H = CAPSULE_HALF + CAPSULE_R;

export interface Character {
  body: import('@dimforge/rapier3d-compat').RigidBody;
  collider: import('@dimforge/rapier3d-compat').Collider;
  vy: number;
  grounded: boolean;
}

export interface SimWorld {
  R: R;
  world: import('@dimforge/rapier3d-compat').World;
  kcc: import('@dimforge/rapier3d-compat').KinematicCharacterController;
  chars: Character[];
  staticColliders: number;
}

/** Heightfield: 128 m x 128 m centred on the origin, flat except a 12° ramp for z in [10, 30]. */
export function terrainHeight(x: number, z: number): number {
  void x;
  const slope = Math.tan((12 * Math.PI) / 180);
  if (z < 10) return 0;
  if (z < 30) return (z - 10) * slope;
  return 20 * slope;
}

export function buildWorld(R: R, opts: { scatterBoxes?: number; seed?: number } = {}): SimWorld {
  const world = new R.World({ x: 0, y: 0, z: 0 }); // we integrate gravity ourselves for kinematic characters
  world.timestep = DT;

  // ---- heightfield ground. VERIFIED layout (0.21): nrows/ncols are CELL counts, heights has
  // (nrows+1)*(ncols+1) entries, consecutive entries run along local Z (rows = z, columns = x),
  // scale = total extents, centred on the collider origin. Passing nrows = vertex count => WASM panic.
  const n = 65, size = 128;
  const heights = new Float32Array(n * n);
  for (let ix = 0; ix < n; ix++) {
    for (let iz = 0; iz < n; iz++) {
      const x = -size / 2 + (ix / (n - 1)) * size;
      const z = -size / 2 + (iz / (n - 1)) * size;
      heights[ix * n + iz] = terrainHeight(x, z);
    }
  }
  world.createCollider(R.ColliderDesc.heightfield(n - 1, n - 1, heights, { x: size, y: 1, z: size }));

  // ---- test fixtures
  const box = (cx: number, cy: number, cz: number, hx: number, hy: number, hz: number) =>
    world.createCollider(R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx, cy, cz));
  box(5, 1.5, 0, 0.25, 1.5, 5); // wall at x=5 (face at x=4.75), lane z=0
  box(-7, 0.125, 0, 1, 0.125, 1.5); // 0.25 m step, lane z=0, x in [-8,-6]
  box(-7, 0.3, -6, 1, 0.3, 1.5); // 0.60 m ledge, lane z=-6 (above autostep max)

  // ---- scatter ~N static boxes far from the test lanes (perf load)
  let s = opts.seed ?? 1234;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const N = opts.scatterBoxes ?? 0;
  for (let i = 0; i < N; i++) {
    const x = -60 + rnd() * 120, z = -60 + rnd() * 120;
    if (Math.abs(x) < 12 && z > -12 && z < 40) { i--; continue; } // keep test area clear
    const h = 0.5 + rnd() * 2;
    box(x, terrainHeight(x, z) + h / 2, z, 0.3 + rnd() * 1.5, h / 2, 0.3 + rnd() * 1.5);
  }

  const kcc = world.createCharacterController(0.02); // skin offset
  kcc.setUp({ x: 0, y: 1, z: 0 });
  kcc.enableAutostep(0.35, 0.2, false); // climb steps <= 35 cm with >= 20 cm landing
  kcc.enableSnapToGround(0.3); // stick to ground when walking down small drops
  kcc.setMaxSlopeClimbAngle((45 * Math.PI) / 180);
  kcc.setMinSlopeSlideAngle((30 * Math.PI) / 180); // gentler slopes than this: no sliding
  kcc.setSlideEnabled(true);
  world.step(); // populate broad-phase so the first KCC queries see the colliders
  return { R, world, kcc, chars: [], staticColliders: 3 + N + 1 };
}

export function addCharacter(sw: SimWorld, x: number, z: number): Character {
  const { R, world } = sw;
  const y = terrainHeight(x, z) + CENTER_H + 0.05;
  const body = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(x, y, z));
  const collider = world.createCollider(R.ColliderDesc.capsule(CAPSULE_HALF, CAPSULE_R), body);
  const c = { body, collider, vy: 0, grounded: false };
  sw.chars.push(c);
  return c;
}

/** One character tick: desired horizontal velocity (m/s) + jump flag. Does NOT step the world. */
export function moveCharacter(sw: SimWorld, c: Character, vx: number, vz: number, jump: boolean) {
  if (c.grounded && jump) c.vy = 5;
  c.vy = c.grounded && c.vy <= 0 ? -0.5 : c.vy + GRAVITY * DT; // small downward bias keeps contact
  const desired = { x: vx * DT, y: c.vy * DT, z: vz * DT };
  sw.kcc.computeColliderMovement(c.collider, desired);
  const mv = sw.kcc.computedMovement();
  const p = c.body.translation();
  c.body.setNextKinematicTranslation({ x: p.x + mv.x, y: p.y + mv.y, z: p.z + mv.z });
  c.grounded = sw.kcc.computedGrounded();
  if (c.grounded && c.vy < 0) c.vy = 0;
  // hit a ceiling while rising
  if (c.vy > 0 && mv.y < desired.y * 0.5) c.vy = 0;
}

export function step(sw: SimWorld) {
  sw.world.step();
}

/** FNV-1a over the float32 bytes of every character position (cross-runtime determinism check). */
export function stateHash(sw: SimWorld): string {
  const f = new Float32Array(sw.chars.length * 3);
  sw.chars.forEach((c, i) => { const t = c.body.translation(); f[i * 3] = t.x; f[i * 3 + 1] = t.y; f[i * 3 + 2] = t.z; });
  const b = new Uint8Array(f.buffer);
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) { h ^= b[i]!; h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

export const round = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;

/** Runs every behavioural scenario; returns checks. Pure function of RAPIER build => comparable. */
export function runScenarios(R: R): { checks: { name: string; pass: boolean; detail?: unknown }[]; hash: string } {
  const checks: { name: string; pass: boolean; detail?: unknown }[] = [];
  const check = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const sw = buildWorld(R, { scatterBoxes: 0 });
  const run = (c: Character, ticks: number, vx: number, vz: number, jumpAt = -1, trace?: number[]) => {
    for (let t = 0; t < ticks; t++) { moveCharacter(sw, c, vx, vz, t === jumpAt); step(sw); trace?.push(c.body.translation().y); }
  };

  // heightfield orientation sanity: ray down at z=20 should hit at ~ (20-10)*tan12 = 2.126
  const hit = sw.world.castRay(new R.Ray({ x: 0, y: 50, z: 20 }, { x: 0, y: -1, z: 0 }), 100, true);
  check('C heightfield layout (cells, rows along z, cols along x) verified by raycast', !!hit && Math.abs(50 - hit.timeOfImpact - terrainHeight(0, 20)) < 0.01, { hitY: hit ? round(50 - hit.timeOfImpact) : null, expected: round(terrainHeight(0, 20)) });

  const walker = addCharacter(sw, 0, 0);
  run(walker, 20, 0, 0); // settle
  const settledY = walker.body.translation().y;
  check('C capsule settles on heightfield (centre at ground + 0.8 m, grounded)', Math.abs(settledY - CENTER_H) < 0.05 && walker.grounded, { y: round(settledY), grounded: walker.grounded });

  run(walker, 30, 2, 0); // 1 s at 2 m/s
  const x1 = walker.body.translation().x;
  check('C walks on flat ground (1 s @ 2 m/s => ~2 m)', Math.abs(x1 - 2) < 0.05, { x: round(x1) });

  run(walker, 60, 2, 0); // 2 s more toward the wall at x=4.75
  const xw = walker.body.translation().x;
  check('C blocked by wall (stops at wall face - radius - offset)', xw < 4.75 - CAPSULE_R + 0.01 && xw > 4.3, { x: round(xw), wallFace: 4.75 });

  const stepper = addCharacter(sw, -3, 0);
  run(stepper, 10, 0, 0);
  run(stepper, 60, -2, 0); // walk onto the 0.25 m step (x in [-8,-6])
  const sp = stepper.body.translation();
  check('C autostep climbs a 0.25 m step', sp.x < -6.2 && Math.abs(sp.y - (0.25 + CENTER_H)) < 0.06, { x: round(sp.x), y: round(sp.y), expectedY: 0.25 + CENTER_H });

  const ledge = addCharacter(sw, -3, -6);
  run(ledge, 10, 0, 0);
  run(ledge, 60, -2, 0); // 0.6 m ledge: too high for autostep
  const lp = ledge.body.translation();
  check('C 0.6 m ledge (> autostep max 0.35) blocks', lp.x > -6 - 0.01 && lp.y < CENTER_H + 0.05, { x: round(lp.x), y: round(lp.y) });

  const sloper = addCharacter(sw, 2, 20); // on the 12° ramp
  run(sloper, 30, 0, 0);
  const s0 = sloper.body.translation();
  run(sloper, 90, 0, 0); // 3 s idle
  const s1 = sloper.body.translation();
  const drift = Math.hypot(s1.x - s0.x, s1.z - s0.z);
  check('C idle on 12° slope does not slide (minSlopeSlideAngle 30°)', drift < 0.01 && sloper.grounded, { driftM: round(drift, 4), y: round(s1.y), expectedY: round(terrainHeight(2, s1.z) + CENTER_H) });
  run(sloper, 30, 0, 2); // walk uphill 1 s
  const s2 = sloper.body.translation();
  check('C walks up the 12° slope', s2.y > s1.y + 0.3 && s2.z > s1.z + 1.8, { dz: round(s2.z - s1.z), dy: round(s2.y - s1.y) });

  const jumper = addCharacter(sw, -2, 5);
  run(jumper, 20, 0, 0);
  const trace: number[] = [];
  const y0 = jumper.body.translation().y;
  run(jumper, 50, 0, 0, 0, trace);
  const apex = Math.max(...trace) - y0;
  const landTick = trace.findIndex((y, i) => i > 5 && Math.abs(y - y0) < 0.02);
  check('C jump (vy=5 m/s) reaches ~1.27 m apex and lands grounded', Math.abs(apex - 1.27) < 0.12 && landTick > 0 && jumper.grounded, { apexM: round(apex), landedAfterTicks: landTick, expectedApex: round(25 / (2 * 9.81)) });

  return { checks, hash: stateHash(sw) };
}

/** Perf: 8 characters random-walking + jumping among N static boxes, 30 Hz. */
export function runPerf(R: R, opts: { boxes: number; chars: number; ticks: number; now: () => number }) {
  const sw = buildWorld(R, { scatterBoxes: opts.boxes, seed: 99 });
  for (let i = 0; i < opts.chars; i++) addCharacter(sw, -10 + i * 2.5, -8 + (i % 3) * 4);
  let s = 7; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const dirs = sw.chars.map(() => ({ x: 0, z: 0 }));
  const times: number[] = [];
  for (let t = 0; t < opts.ticks; t++) {
    const t0 = opts.now();
    sw.chars.forEach((c, i) => {
      if (t % 45 === 0) { const a = rnd() * Math.PI * 2; dirs[i] = { x: Math.cos(a) * 4, z: Math.sin(a) * 4 }; }
      moveCharacter(sw, c, dirs[i]!.x, dirs[i]!.z, t % 60 === i);
    });
    step(sw);
    times.push(opts.now() - t0);
  }
  const sorted = [...times].sort((a, b) => a - b);
  const q = (f: number) => round(sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))]!, 4);
  const warm = times.slice(30);
  return {
    colliders: sw.world.colliders.len(), characters: opts.chars, ticks: opts.ticks,
    meanMs: round(warm.reduce((a, b) => a + b, 0) / warm.length, 4), p50Ms: q(0.5), p95Ms: q(0.95), p99Ms: q(0.99), maxMs: q(1),
    budgetUsedAt30HzPct: round((warm.reduce((a, b) => a + b, 0) / warm.length) / (1000 / 30) * 100, 2),
    hash: stateHash(sw),
  };
}
