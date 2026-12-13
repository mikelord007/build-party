/**
 * Showcase world checks: per-part recolour of the procgen castle, the shared geometry cache, and a
 * frame-time sample on software GL (draw calls, triangles, entities, memory).
 */
import { expect, test, type Page } from "@playwright/test";
import { SCREENS, debug, openSandbox, seedSettings } from "./helpers";

interface Extra {
  meshCache: { entries: number; refs: number; glb: number };
  lod: { instanceTiles: number[]; entitySwitches: number };
  stats: { fps: number; frameMs: number; drawCalls: number; triangles?: number; vramMB?: number };
  entities: number;
  instances: number;
}

async function extra(page: Page): Promise<Extra> {
  return (await debug(page)) as unknown as Extra;
}

/** Average colour of the pixels covered by an entity's projected bounds centre (5x5 block). */
async function sampleAt(page: Page, id: string): Promise<[number, number, number]> {
  const pt = await page.evaluate((i) => (window as unknown as { __bpDebug: { entityScreen(id: string): { x: number; y: number } | null } }).__bpDebug.entityScreen(i), id);
  expect(pt, `${id} on screen`).not.toBeNull();
  const png = await page.getByTestId("world-canvas").screenshot();
  return page.evaluate(
    async ({ b64, x, y }) => {
      // No fetch(data:): the served app's CSP refuses it.
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext("2d")!;
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(Math.round(x) - 2, Math.round(y) - 2, 5, 5).data;
      const s = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) s[k] = s[k]! + d[i + k]!;
      return s.map((v) => v / 25) as [number, number, number];
    },
    { b64: png.toString("base64"), x: pt!.x, y: pt!.y },
  );
}

test.describe("showcase", () => {
  test.beforeEach(async ({ page }) => {
    await seedSettings(page, { reducedMotion: true });
  });

  test("painting one castle tower recolours only that tower (no new geometry)", async ({ page }) => {
    await openSandbox(page);
    await page.evaluate(() => {
      const w = window as unknown as { __bpDebug: { entityWorld(id: string): [number, number, number]; view: { camera: { frame(p: [number, number, number]): void } } } };
      const a = w.__bpDebug.entityWorld("ent_castle-tower-fl");
      const b = w.__bpDebug.entityWorld("ent_castle-tower-fr");
      w.__bpDebug.view.camera.frame([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]);
    });
    await page.waitForTimeout(1500);
    const before = await extra(page);
    const fl0 = await sampleAt(page, "ent_castle-tower-fl");
    const fr0 = await sampleAt(page, "ent_castle-tower-fr");
    // Recolour the wall slot of one tower through a normal proposal (what the paint tool sends).
    const r = await page.evaluate(async () => {
      const w = window as unknown as { __bpDebug: { sandbox: { world: { worldState: { entities: Record<string, { material: Record<string, unknown> }> }; context(): { worldId: string; branchId: string; baseRevision: number }; propose(p: unknown): Promise<{ ok: boolean }> } } } };
      const sb = w.__bpDebug.sandbox;
      const e = sb.world.worldState.entities["ent_castle-tower-fl"]!;
      const ctx = sb.world.context();
      return sb.world.propose({
        schemaVersion: 1,
        operationId: `op_${Math.random().toString(36).slice(2, 12)}`,
        worldId: ctx.worldId,
        branchId: ctx.branchId,
        baseRevision: ctx.baseRevision,
        label: "Paint Front-left tower",
        reads: [],
        changes: [{ op: "set", id: "ent_castle-tower-fl", field: "material.wallColour", before: e.material.wallColour ?? null, value: "#2F7FD8" }],
      });
    });
    expect(r.ok).toBe(true);
    await page.waitForTimeout(1200);
    const fl1 = await sampleAt(page, "ent_castle-tower-fl");
    const fr1 = await sampleAt(page, "ent_castle-tower-fr");
    const delta = (a: number[], b: number[]) => Math.abs(a[0]! - b[0]!) + Math.abs(a[1]! - b[1]!) + Math.abs(a[2]! - b[2]!);
    console.log(`[paint] tower-fl ${fl0.map(Math.round)} -> ${fl1.map(Math.round)}, tower-fr ${fr0.map(Math.round)} -> ${fr1.map(Math.round)}`);
    expect(fl1[2] - fl1[0], "painted tower turned blue").toBeGreaterThan(fl0[2] - fl0[0] + 20);
    expect(delta(fr0, fr1), "the other tower is unchanged").toBeLessThan(12);
    // Recolouring swapped materials only: the geometry cache is the same size.
    const after = await extra(page);
    expect(after.meshCache.entries).toBe(before.meshCache.entries);
    await page.getByTestId("world-canvas").screenshot({ path: `${SCREENS}desktop-castle-painted.png` });
  });

  test("geometry cache shares castle parts and frees them on delete", async ({ page }) => {
    await openSandbox(page);
    const a = await extra(page);
    // Four towers share one mesh: entries < references.
    expect(a.meshCache.entries).toBeGreaterThan(10);
    expect(a.meshCache.refs).toBeGreaterThan(a.meshCache.entries);
    const del = await page.evaluate(async () => {
      const w = window as unknown as { __bpDebug: { view: { select(ids: string[]): void; deleteSelection(confirmed?: boolean): Promise<unknown> | void } } };
      w.__bpDebug.view.select(["ent_castle"]);
      await w.__bpDebug.view.deleteSelection(true);
      return true;
    });
    expect(del).toBe(true);
    await expect.poll(async () => (await extra(page)).meshCache.entries, { timeout: 20_000 }).toBeLessThan(a.meshCache.entries);
    const b = await extra(page);
    expect(b.meshCache.refs).toBeLessThan(a.meshCache.refs);
    await page.evaluate(async () => (window as unknown as { __bpDebug: { view: { undo(): Promise<unknown> } } }).__bpDebug.view.undo());
    await expect.poll(async () => (await extra(page)).meshCache.entries, { timeout: 20_000 }).toBe(a.meshCache.entries);
    console.log(`[cache] entries ${a.meshCache.entries} refs ${a.meshCache.refs}; after castle delete ${b.meshCache.entries}/${b.meshCache.refs}`);
  });

  test("frame-time sample on software GL (showcase world)", async ({ page }) => {
    await openSandbox(page);
    await page.waitForTimeout(4000);
    const samples: number[] = [];
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(700);
      samples.push((await extra(page)).stats.frameMs);
    }
    const st = await extra(page);
    const heap = await page.evaluate(() => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0);
    const buildMs = await page.evaluate(() => (window as unknown as { __bpDebug: { sandbox: { buildMs: number } } }).__bpDebug.sandbox.buildMs);
    const med = [...samples].sort((x, y) => x - y)[Math.floor(samples.length / 2)]!;
    console.log(
      `[perf] showcase on SwiftShader: frame ${med.toFixed(1)} ms median (${samples.join(", ")}), draw calls ${st.stats.drawCalls}, triangles ${st.stats.triangles}, entities ${st.entities}, instances ${st.instances}, mesh cache ${st.meshCache.entries} meshes / ${st.meshCache.refs} refs, instanced tiles by LOD ${st.lod.instanceTiles.join("/")}, VRAM ${st.stats.vramMB} MB, JS heap ${(heap / 1e6).toFixed(1)} MB, fixture build ${buildMs} ms`,
    );
    expect(st.entities).toBeGreaterThan(40);
    expect(st.instances).toBeGreaterThan(200);
    expect(st.stats.drawCalls).toBeLessThan(1200);
    expect(med).toBeLessThan(400);
  });
});
