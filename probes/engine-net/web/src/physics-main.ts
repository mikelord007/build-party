// Probe C (browser): the same shared Rapier simulation running in Chromium after WASM init.
import { runScenarios, runPerf } from '../../shared/physics-sim';

const probe = ((window as any).__probe = { done: false, error: null as string | null, variants: {} as Record<string, unknown> });

async function main() {
  const loaders = {
    'rapier3d-compat': () => import('@dimforge/rapier3d-compat'),
    'rapier3d-deterministic-compat': () => import('@dimforge/rapier3d-deterministic-compat'),
  };
  for (const [name, load] of Object.entries(loaders)) {
    const t0 = performance.now();
    const mod: any = await load();
    const R = mod.default ?? mod;
    await R.init(); // compat build: wasm is inlined as base64, no fetch/plugin needed
    const initMs = performance.now() - t0;
    const sc = runScenarios(R);
    const perf = runPerf(R, { boxes: 500, chars: 8, ticks: 600, now: () => performance.now() });
    probe.variants[name] = { version: R.version(), initMs: Math.round(initMs), scenarioHash: sc.hash, perfHash: perf.hash, checks: sc.checks, perf };
  }
  probe.done = true;
}
main().catch((e) => { probe.error = String(e?.stack ?? e); probe.done = true; });
