/**
 * Restart durability (its own server on its own data dir: stop it, start a fresh process on the same
 * dir, reopen from a brand-new browser context via the owner recovery link) and repeat-visit memory.
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { freePort, startTestServer, type TestServer } from "../harness";
import { debug, focusCanvas, waitReady } from "../helpers";
import { type Friend, closeAll, closeShare, createEmptyWorld, net, newFriend, seedTowers, stateHash, waitLive } from "./net-helpers";
import { record } from "./perf-record";

test("restart: a fresh server on the same data dir serves the identical world", async ({ browser }) => {
  test.setTimeout(600_000);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bp-e2e-restart-"));
  const port = await freePort();
  let server: TestServer | null = await startTestServer({ port, dataDir, logFile: path.join(dataDir, "server.log") });
  let a: Friend | null = null;
  let fresh: Friend | null = null;
  try {
    a = await newFriend(browser, "Asha", { base: server.url });
    const worldId = await createEmptyWorld(a, 1);
    await seedTowers(a.page, [
      { id: "ent_e2e_keep_1", name: "North tower", offset: [-4, -10], colour: "#B5452F" },
      { id: "ent_e2e_keep_2", name: "South tower", offset: [4, -10], colour: "#3E6EA8" },
    ]);
    // Owner recovery link from the Share dialog (the only way back in from a new browser).
    await a.page.getByTestId("share").click();
    await a.page.getByTestId("recovery-create").click();
    await expect(a.page.getByTestId("recovery-link")).not.toHaveValue("", { timeout: 15_000 });
    const recovery = await a.page.getByTestId("recovery-link").inputValue();
    await closeShare(a.page);
    const before = await net(a.page);
    const hashBefore = await stateHash(a.page);
    const renderedBefore = (await debug(a.page)).entities;
    expect(before.entities).toBeGreaterThanOrEqual(2);
    await a.ctx.close();
    a = null;

    await server.stop();
    server = null;
    server = await startTestServer({ port, dataDir, logFile: path.join(dataDir, "server.log") });

    fresh = await newFriend(browser, "Asha again", { base: server.url });
    const u = new URL(recovery);
    await fresh.page.goto(`${u.pathname}${u.hash}`);
    await fresh.page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
    await fresh.page.goto(`/w/${worldId}`);
    const card = fresh.page.getByTestId("join-card");
    await expect(card.or(fresh.page.getByTestId("hud"))).toBeVisible({ timeout: 60_000 });
    if (await card.isVisible()) await fresh.page.getByTestId("join-submit").click();
    await waitLive(fresh.page);
    const after = await net(fresh.page);
    expect(after.role, "recovered owner").toBe("owner");
    expect(after.revision).toBe(before.revision);
    expect(after.manifestHash).toBe(before.manifestHash);
    expect(await stateHash(fresh.page)).toBe(hashBefore);
    await expect.poll(async () => (await debug(fresh!.page)).entities).toBe(renderedBefore);
    record("restart", { revision: after.revision, manifestHash: after.manifestHash, entities: after.entities, rendered: renderedBefore });
  } finally {
    await closeAll([a, fresh]);
    await server?.stop();
  }
});

test("repeat visits to a shared world do not leak", async ({ browser }) => {
  test.setTimeout(420_000);
  const f = await newFriend(browser, "Mira");
  try {
    const worldId = await createEmptyWorld(f, 5);
    const page = f.page;
    const go = async (p: string) =>
      page.evaluate((to) => {
        history.pushState(null, "", to);
        dispatchEvent(new PopStateEvent("popstate"));
      }, p);
    const heap = async () => {
      await page.evaluate(() => (window as unknown as { gc?: () => void }).gc?.());
      await page.waitForTimeout(300);
      await page.evaluate(() => (window as unknown as { gc?: () => void }).gc?.());
      return page.evaluate(() => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0);
    };
    type C = { views: number; contexts: number; listeners: number; created: number; disposed: number; meshes: number; physicsWorlds: number };
    const counters = () => page.evaluate(() => (window as unknown as { __bpDebug: { counters(): C } }).__bpDebug.counters());
    await go("/");
    await expect(page.getByTestId("home-prompt")).toBeVisible();
    await page.waitForTimeout(500);
    const base = { c: await counters(), h: await heap() };
    const heaps: number[] = [];
    const loads: number[] = [];
    for (let i = 0; i < 4; i++) {
      const t0 = Date.now();
      await go(`/w/${worldId}`);
      await waitReady(page);
      await waitLive(page);
      loads.push(Date.now() - t0);
      expect((await net(page)).wire.joins).toBe(1);
      await focusCanvas(page);
      await page.keyboard.press("KeyW");
      await go("/");
      await expect(page.getByTestId("home-prompt")).toBeVisible();
      await page.waitForTimeout(400);
      const c = await counters();
      expect(c.views, `views after visit ${i}`).toBe(0);
      expect(c.contexts, `contexts after visit ${i}`).toBe(0);
      expect(c.meshes, `GPU meshes after visit ${i}`).toBe(0);
      expect(c.physicsWorlds, `physics worlds after visit ${i}`).toBe(0);
      expect(c.listeners, `engine listeners after visit ${i}`).toBe(base.c.listeners);
      expect(await page.evaluate(() => (window as unknown as { __bpDebug: { net?: unknown } }).__bpDebug.net)).toBeUndefined();
      // Gameplay client + audio (src/play, src/audio): the key press unlocked an AudioContext; route exit closes it.
      const au = await page.evaluate(() => (window as unknown as { __bpDebug: { audio?: () => { contexts: number; engines: number; listeners: number; created: number } } }).__bpDebug.audio?.() ?? null);
      expect(au, "audio counters exposed").not.toBeNull();
      expect(au!.created, `audio graph created on visit ${i}`).toBeGreaterThan(i);
      expect(au!.contexts, `audio contexts after visit ${i}`).toBe(0);
      expect(au!.engines, `audio engines after visit ${i}`).toBe(0);
      expect(au!.listeners, `audio listeners after visit ${i}`).toBe(0);
      expect(await page.evaluate(() => (window as unknown as { __bpDebug: { play?: unknown } }).__bpDebug.play)).toBeUndefined();
      heaps.push(await heap());
    }
    const mb = (n: number) => Math.round((n / 1e6) * 10) / 10;
    record("memory.repeatVisits", { baselineMB: mb(base.h), afterEachVisitMB: heaps.map(mb), revisitLoadMs: loads });
    expect((heaps[3]! - base.h) / 1e6, "heap growth over 4 visits (MB)").toBeLessThan(15);
    expect(heaps[3]! - heaps[1]!).toBeLessThan(8e6);
  } finally {
    await closeAll([f]);
  }
});
