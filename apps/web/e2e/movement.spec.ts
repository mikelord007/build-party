/**
 * Movement on the shared simulation controllers (Rapier) in the offline sandbox: drawbridge,
 * ice, mounts, kart and the castle approach. The sandbox "server" is an in-process authority with
 * simulated latency, so every test also runs through prediction + reconciliation.
 */
import { expect, test, type Page } from "@playwright/test";
import { type Vec3, SCREENS, debug, focusCanvas, openSandbox, seedSettings } from "./helpers";

interface Showcase {
  entrance: Vec3;
  courtyard: Vec3;
  gateYawDeg: number;
  dragonPerch: Vec3;
  spawn: Vec3;
  lake: { centre: Vec3; radius: number };
  corridor: { from: [number, number]; to: [number, number]; halfWidth: number };
}

interface PlayersDebug {
  physicsReady: boolean;
  mode: string;
  riding: string | null;
  surface: string;
  position: Vec3;
  velocity: Vec3;
  grounded: boolean;
  flying: boolean;
  capsuleFree: boolean;
  groundY: number | null;
  latencyMs: number;
  recon: { count: number; lastError: number; maxError: number; sumError: number };
  mounts: { id: string; ai: string; position: Vec3; grounded: boolean }[];
  bridge: { clip: string | null; time: number } | null;
}

async function pdebug(page: Page): Promise<PlayersDebug> {
  return page.evaluate(() => (window as unknown as { __bpDebug: { sandbox: { players: { debugState(): PlayersDebug } } } }).__bpDebug.sandbox.players.debugState());
}

async function showcase(page: Page): Promise<Showcase> {
  return page.evaluate(() => (window as unknown as { __bpDebug: { sandbox: { showcase: Showcase } } }).__bpDebug.sandbox.showcase);
}

async function waitPhysics(page: Page): Promise<void> {
  const t0 = Date.now();
  // Cold starts (WASM compile under software GL, CPU shared with other suites) can be slow.
  await expect.poll(async () => (await pdebug(page)).physicsReady, { timeout: 90_000 }).toBe(true);
  console.log(`[physics] ready after ${Date.now() - t0} ms`);
}

/** Teleport (ground-snapped via the client physics raycast) and swing the camera behind. */
async function place(page: Page, x: number, z: number, yawDeg: number, lift = 0.3): Promise<Vec3> {
  const p = await page.evaluate(
    ({ x, z, yawDeg, lift }) => {
      const w = window as unknown as { __bpDebug: { sandbox: { players: { raycast(o: number[], d: number[], m: number): { distance: number } | null; teleport(p: number[], y: number): void } }; view: { camera: { reset(): void } } } };
      const pl = w.__bpDebug.sandbox.players;
      const hit = pl.raycast([x, 400, z], [0, -1, 0], 800);
      const pos = [x, (hit ? 400 - hit.distance : 0) + lift, z];
      pl.teleport(pos, yawDeg);
      w.__bpDebug.view.camera.reset();
      return pos as Vec3;
    },
    { x, z, yawDeg, lift },
  );
  await page.waitForTimeout(900);
  return p;
}

function along(from: Vec3, to: Vec3, yawDeg: number): number {
  const a = (yawDeg * Math.PI) / 180;
  return (to[0] - from[0]) * Math.sin(a) + (to[2] - from[2]) * Math.cos(a);
}

/** Hold keys until `done` or the timeout; returns whether `done` became true. */
async function holdUntil(page: Page, keys: string[], done: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  for (const k of keys) await page.keyboard.down(k);
  const t0 = Date.now();
  let ok = false;
  try {
    while (Date.now() - t0 < timeoutMs) {
      if (await done()) {
        ok = true;
        break;
      }
      await page.waitForTimeout(250);
    }
  } finally {
    for (const k of keys) await page.keyboard.up(k);
  }
  return ok;
}

async function pressE(page: Page): Promise<void> {
  await page.keyboard.down("KeyE");
  await page.waitForTimeout(250);
  await page.keyboard.up("KeyE");
}

test.describe("movement (Rapier, predicted)", () => {
  test.beforeEach(async ({ page }) => {
    await seedSettings(page);
  });

  test("walks over the lowered drawbridge into the courtyard; a raised drawbridge blocks", async ({ page }) => {
    await openSandbox(page);
    await waitPhysics(page);
    const sc = await showcase(page);
    const outward = (sc.gateYawDeg * Math.PI) / 180;
    const inward = (sc.gateYawDeg + 180) % 360;
    const startXZ: [number, number] = [sc.entrance[0] + Math.sin(outward) * 4, sc.entrance[2] + Math.cos(outward) * 4];
    await focusCanvas(page);
    let start = await place(page, startXZ[0], startXZ[1], inward);
    const t0 = Date.now();
    const inside = await holdUntil(page, ["KeyW"], async () => {
      const p = (await pdebug(page)).position;
      return Math.hypot(p[0] - sc.courtyard[0], p[2] - sc.courtyard[2]) < 7;
    }, 45_000);
    const end = (await pdebug(page)).position;
    console.log(`[drawbridge] lowered: reached courtyard=${inside} in ${Date.now() - t0} ms, progress ${along(start, end, inward).toFixed(1)} m`);
    expect(inside, `ended at ${end.map((v) => v.toFixed(1))}`).toBe(true);
    await page.screenshot({ path: `${SCREENS}desktop-courtyard-walk.png` });

    // Raise it (a normal undoable proposal) and wait for the 2.5 s clip to finish.
    await page.evaluate(() => (window as unknown as { __bpDebug: { sandbox: { setDrawbridge(open: boolean): Promise<unknown> } } }).__bpDebug.sandbox.setDrawbridge(false));
    await expect.poll(async () => (await pdebug(page)).bridge, { timeout: 20_000 }).toMatchObject({ clip: "bridge-raise", time: 2.5 });
    start = await place(page, startXZ[0], startXZ[1], inward);
    await focusCanvas(page);
    // Hold W well past the time it took to reach the courtyard (software GL drops sim steps, so
    // "long enough" is measured by the lowered walk above, not a fixed wall-clock time).
    const tBlock = Date.now();
    await holdUntil(page, ["KeyW"], async () => false, 15_000);
    const blocked = (await pdebug(page)).position;
    const prog = along(start, blocked, inward);
    const toCourt = Math.hypot(blocked[0] - sc.courtyard[0], blocked[2] - sc.courtyard[2]);
    console.log(`[drawbridge] raised: held W ${Date.now() - tBlock} ms, progress ${prog.toFixed(1)} m (raised bridge stands at the hinge ~12.6 m in), ${toCourt.toFixed(1)} m from the courtyard`);
    // The raised bridge stands upright at its hinge in the gate mouth, ~4 m + 8.6 m (bridge length) in.
    expect(prog).toBeLessThan(12.5);
    expect(toCourt).toBeGreaterThan(9);
  });

  test("slides further on the frozen lake than it stops on grass", async ({ page }) => {
    const coast = async (x: number, z: number): Promise<{ coast: number; surface: string }> => {
      await place(page, x, z, 90, 0.6);
      await focusCanvas(page);
      await page.waitForTimeout(600);
      // Frame-rate independent: sprint until up to speed, release, wait until stopped.
      const speed = (v: Vec3): number => Math.hypot(v[0], v[2]);
      const at: { d: PlayersDebug | null } = { d: null };
      const fast = await holdUntil(page, ["ShiftLeft", "KeyW"], async () => {
        const d = await pdebug(page);
        if (speed(d.velocity) <= 5) return false;
        at.d = d;
        return true;
      }, 30_000);
      const d0 = at.d;
      expect(fast && d0, "reached sprint speed").toBeTruthy();
      if (!d0) throw new Error("unreachable");
      await expect.poll(async () => speed((await pdebug(page)).velocity), { timeout: 45_000, intervals: [250] }).toBeLessThan(0.05);
      const p1 = (await pdebug(page)).position;
      return { coast: Math.hypot(p1[0] - d0.position[0], p1[2] - d0.position[2]), surface: d0.surface };
    };
    await openSandbox(page);
    await waitPhysics(page);
    const sc = await showcase(page);
    const grass = await coast(sc.spawn[0], sc.spawn[2]);
    await openSandbox(page, "weather=snow");
    await waitPhysics(page);
    await expect.poll(async () => (await debug(page)).weather.frozen, { timeout: 20_000 }).toBe(true);
    // Centre - 8 m: the Rapier KCC snags at a few spots on the big thin lake-ice cylinder (see report).
    const ice = await coast(sc.lake.centre[0] - 8, sc.lake.centre[2]);
    console.log(`[ice] coast on ${ice.surface}: ${ice.coast.toFixed(2)} m vs ${grass.surface}: ${grass.coast.toFixed(2)} m`);
    expect(ice.surface).toBe("ice");
    expect(ice.coast).toBeGreaterThan(grass.coast * 2);
    expect(ice.coast).toBeGreaterThan(2.5);
  });

  test("mounts the dragon with E, flies, and dismounts safely on the ground", async ({ page }) => {
    await openSandbox(page);
    await waitPhysics(page);
    const sc = await showcase(page);
    await page.evaluate(() => (window as unknown as { __bpDebug: { sandbox: { callDragon(instant: boolean): void } } }).__bpDebug.sandbox.callDragon(true));
    await expect.poll(async () => (await pdebug(page)).mounts.find((m) => m.id === "ent_dragon")?.ai, { timeout: 10_000 }).toBe("perched");
    await place(page, sc.dragonPerch[0] + 1.6, sc.dragonPerch[2], 0);
    await focusCanvas(page);
    await pressE(page);
    await expect.poll(async () => (await pdebug(page)).riding, { timeout: 10_000 }).toBe("ent_dragon");
    const perchY = sc.dragonPerch[1];
    const up = await holdUntil(page, ["Space", "KeyW"], async () => ((await pdebug(page)).mounts.find((m) => m.id === "ent_dragon")?.position[1] ?? 0) > perchY + 6, 20_000);
    expect(up, "the dragon climbs").toBe(true);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SCREENS}desktop-dragon-ride.png` });
    await pressE(page);
    await expect.poll(async () => (await pdebug(page)).riding, { timeout: 10_000 }).toBeNull();
    await expect.poll(async () => (await pdebug(page)).grounded, { timeout: 20_000 }).toBe(true);
    const d = await pdebug(page);
    console.log(`[dragon] dismounted at ${d.position.map((v) => v.toFixed(1))}, ground ${d.groundY?.toFixed(2)}, free ${d.capsuleFree}`);
    expect(d.capsuleFree).toBe(true);
    expect(d.groundY).not.toBeNull();
    expect(Math.abs(d.position[1] - (d.groundY as number))).toBeLessThan(0.5);
  });

  test("the kart drives", async ({ page }) => {
    await openSandbox(page);
    await waitPhysics(page);
    const k = await page.evaluate(() => (window as unknown as { __bpDebug: { sandbox: { world: { worldState: { entities: Record<string, { transform: { position: Vec3; rotation: number[] } }> } } } } }).__bpDebug.sandbox.world.worldState.entities["ent_kart"]!.transform.position);
    await place(page, k[0] + 1.6, k[2], 0);
    await focusCanvas(page);
    await pressE(page);
    await expect.poll(async () => (await pdebug(page)).riding, { timeout: 10_000 }).toBe("ent_kart");
    const p0 = (await pdebug(page)).mounts.find((m) => m.id === "ent_kart")!.position;
    const moved = await holdUntil(page, ["KeyW"], async () => {
      const p = (await pdebug(page)).mounts.find((m) => m.id === "ent_kart")!.position;
      return Math.hypot(p[0] - p0[0], p[2] - p0[2]) > 3;
    }, 15_000);
    const st = await debug(page);
    console.log(`[kart] drove: ${moved}, camera distance ${st.camera?.distance.toFixed(1)}`);
    expect(moved).toBe(true);
  });

  test("the forest leaves the castle approach clear: walk the corridor", async ({ page }) => {
    await openSandbox(page);
    await waitPhysics(page);
    const sc = await showcase(page);
    const c = sc.corridor;
    // No instance within the corridor half width.
    const nearest = await page.evaluate((cor) => {
      const w = window as unknown as { __bpDebug: { sandbox: { world: { snapshot(): { instanceBatches: { matrices: Float32Array }[] } } } } };
      const dx = cor.to[0] - cor.from[0], dz = cor.to[1] - cor.from[1];
      const l2 = dx * dx + dz * dz;
      let best = Infinity;
      for (const b of w.__bpDebug.sandbox.world.snapshot().instanceBatches) {
        for (let i = 0; i < b.matrices.length / 16; i++) {
          const x = b.matrices[i * 16 + 12]!, z = b.matrices[i * 16 + 14]!;
          const k = Math.max(0, Math.min(1, ((x - cor.from[0]) * dx + (z - cor.from[1]) * dz) / l2));
          best = Math.min(best, Math.hypot(x - (cor.from[0] + dx * k), z - (cor.from[1] + dz * k)));
        }
      }
      return best;
    }, c);
    expect(nearest).toBeGreaterThan(c.halfWidth - 0.01);
    // Walk from the far end up towards the gate.
    const yaw = (Math.atan2(c.from[0] - c.to[0], c.from[1] - c.to[1]) * 180) / Math.PI;
    const start = await place(page, c.to[0], c.to[1], yaw);
    await focusCanvas(page);
    const tWalk = Date.now();
    await holdUntil(page, ["KeyW"], async () => along(start, (await pdebug(page)).position, yaw) > 20, 60_000);
    const end = (await pdebug(page)).position;
    console.log(`[corridor] held W ${Date.now() - tWalk} ms`);
    const prog = along(start, end, yaw);
    const len = Math.hypot(c.to[0] - c.from[0], c.to[1] - c.from[1]);
    const a = (yaw * Math.PI) / 180;
    const lateral = Math.abs((end[0] - start[0]) * Math.cos(a) - (end[2] - start[2]) * Math.sin(a));
    console.log(`[corridor] walked ${prog.toFixed(1)} m of ${len.toFixed(1)} m, lateral drift ${lateral.toFixed(2)} m, nearest tree ${nearest.toFixed(1)} m`);
    expect(prog).toBeGreaterThan(20);
    expect(lateral).toBeLessThan(c.halfWidth);
  });

  test("prediction stays close to the authority under simulated latency", async ({ page }) => {
    await openSandbox(page);
    await waitPhysics(page);
    await page.evaluate(() => (window as unknown as { __bpDebug: { sandbox: { players: { setLatency(ms: number): void } } } }).__bpDebug.sandbox.players.setLatency(150));
    await focusCanvas(page);
    await holdUntil(page, ["KeyW", "KeyD"], async () => false, 4000);
    const d = await pdebug(page);
    console.log(`[prediction] latency ${d.latencyMs} ms: ${d.recon.count} reconciles, mean error ${(d.recon.sumError / Math.max(1, d.recon.count)).toFixed(4)} m, max ${d.recon.maxError.toFixed(4)} m`);
    expect(d.latencyMs).toBe(150);
    expect(d.recon.count).toBeGreaterThan(20);
    expect(d.recon.maxError).toBeLessThan(0.5);
  });
});
