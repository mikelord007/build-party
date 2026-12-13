// Probe C driver: Rapier in Node (both compat builds), determinism + snapshot, 30 Hz perf with
// 8 characters / ~500 static colliders, then the same code in headless Chromium, then a Vite
// production build to measure bundle size. Run: npm run probe:physics
import { writeFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import RC from '@dimforge/rapier3d-compat';
import RD from '@dimforge/rapier3d-deterministic-compat';
import { runScenarios, runPerf, buildWorld, addCharacter, moveCharacter, step, stateHash } from '../shared/physics-sim';
import { OUT, ROOT, runBrowser, startVite, summarize } from './lib';

type Check = { name: string; pass: boolean; detail?: unknown };
const checks: Check[] = [];
const out: Record<string, any> = { node: {}, browser: {} };

for (const [name, R] of [['rapier3d-compat', RC], ['rapier3d-deterministic-compat', RD]] as const) {
  const t0 = performance.now();
  await R.init();
  const initMs = Math.round(performance.now() - t0);
  const a = runScenarios(R as any), b = runScenarios(R as any);
  if (name === 'rapier3d-compat') for (const c of a.checks) checks.push({ ...c, name: `${c.name} [node]` });
  const perf = runPerf(R as any, { boxes: 500, chars: 8, ticks: 3000, now: () => performance.now() });
  const perfAgain = runPerf(R as any, { boxes: 500, chars: 8, ticks: 600, now: () => performance.now() });

  // snapshot/restore for rollback: snapshot at tick 60, run 60 more, restore, rerun => same hash
  const sw = buildWorld(R as any, { scatterBoxes: 50 });
  const c = addCharacter(sw, 0, 0);
  let gt = 0; // global tick => inputs are a pure function of tick, as in a rollback buffer
  const input = (t: number) => ({ vx: 1.5, vz: 0.7, jump: t === 70 });
  const tick = (n: number) => { for (let i = 0; i < n; i++, gt++) { const u = input(gt); moveCharacter(sw, c, u.vx, u.vz, u.jump); step(sw); } };
  tick(60);
  const snap = sw.world.takeSnapshot();
  const charState = { vy: c.vy, grounded: c.grounded }; // KCC state lives in OUR code, snapshot it too
  tick(60);
  const hA = stateHash(sw);
  const w2 = (R as any).World.restoreSnapshot(snap);
  const sw2 = { ...sw, world: w2, kcc: w2.createCharacterController(0.02), chars: [] as any[] };
  sw2.kcc.enableAutostep(0.35, 0.2, false); sw2.kcc.enableSnapToGround(0.3);
  sw2.kcc.setMaxSlopeClimbAngle((45 * Math.PI) / 180); sw2.kcc.setMinSlopeSlideAngle((30 * Math.PI) / 180);
  const body2 = w2.getRigidBody(c.body.handle);
  sw2.chars.push({ body: body2, collider: w2.getCollider(c.collider.handle), ...charState });
  for (let t = 60; t < 120; t++) { const u = input(t); moveCharacter(sw2 as any, sw2.chars[0], u.vx, u.vz, u.jump); w2.step(); }
  const hB = stateHash(sw2 as any);

  out.node[name] = { version: R.version(), initMs, scenarioHash: a.hash, repeatHash: b.hash, perf, perfShortHash: perfAgain.hash, snapshotBytes: snap.byteLength, snapshotReplayEqual: hA === hB, hA, hB };
  checks.push({ name: `C ${name}: same-process rerun is bit-identical`, pass: a.hash === b.hash, detail: { a: a.hash, b: b.hash } });
  checks.push({ name: `C ${name}: takeSnapshot/restoreSnapshot replay is bit-identical`, pass: hA === hB, detail: { hA, hB, snapshotBytes: snap.byteLength } });
  checks.push({ name: `C ${name}: 30 Hz tick, 8 KCC capsules + ${perf.colliders} colliders`, pass: perf.p99Ms < 33.3 / 4, detail: perf });
}

// ---- browser
const PORT = Number(process.env.PHYS_VITE_PORT ?? 5183);
const vite = await startVite(PORT);
try {
  const br = await runBrowser(`http://127.0.0.1:${PORT}/physics.html`, 'physics', { timeout: 180 });
  out.browser = br.result;
  if (br.result?.error) checks.push({ name: 'C browser page error', pass: false, detail: br.result.error });
  for (const [name, v] of Object.entries<any>(br.result?.variants ?? {})) {
    if (name === 'rapier3d-compat') for (const c of v.checks) checks.push({ ...c, name: `${c.name} [chromium]` });
    const n = out.node[name];
    checks.push({ name: `C ${name}: WASM init in Chromium (${v.initMs} ms) and same API works`, pass: v.checks.every((c: Check) => c.pass), detail: { version: v.version, initMs: v.initMs } });
    checks.push({ name: `C ${name}: Node vs Chromium scenario hash identical`, pass: v.scenarioHash === n.scenarioHash, detail: { node: n.scenarioHash, chromium: v.scenarioHash } });
    checks.push({ name: `C ${name}: Node vs Chromium 600-tick perf-run hash identical`, pass: v.perfHash === n.perfShortHash, detail: { node: n.perfShortHash, chromium: v.perfHash, chromiumPerf: v.perf } });
  }
} finally {
  await vite.close();
}

// ---- bundle size (production build of all probe pages)
await build({ configFile: resolve(ROOT, 'vite.config.ts'), logLevel: 'warn' });
const assets = resolve(ROOT, 'dist/assets');
const files = readdirSync(assets).filter((f) => f.endsWith('.js')).map((f) => {
  const buf = readFileSync(resolve(assets, f));
  return { file: f, kb: Math.round(statSync(resolve(assets, f)).size / 1024), gzipKb: Math.round(gzipSync(buf).length / 1024) };
}).sort((a, b) => b.kb - a.kb);
out.bundle = files;
console.log('bundle (dist/assets/*.js):', files);

const s = summarize(checks);
writeFileSync(resolve(OUT, 'physics.results.json'), JSON.stringify({ checks, ...out, ...s }, null, 2));
process.exit(s.failed ? 1 : 0);
