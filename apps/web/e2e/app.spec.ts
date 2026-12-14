import { expect, test, type Page } from "@playwright/test";
import { SCREENS, waitAvatarPreview, debug, dist, entityPosition, entityScreen, focusCanvas, hold, imageStats, openSandbox, seedSettings, waitReady } from "./helpers";

async function canvasOrigin(page: Page): Promise<{ x: number; y: number }> {
  const box = await page.getByTestId("world-canvas").boundingBox();
  if (!box) throw new Error("canvas has no box");
  return { x: box.x, y: box.y };
}

async function clickEntity(page: Page, id: string): Promise<void> {
  await page.evaluate((i) => {
    const w = window as unknown as { __bpDebug: { sandbox: { world: { worldState: { entities: Record<string, { transform: { position: [number, number, number] } }> } } }; view: { camera: { frame(p: [number, number, number]): void } } } };
    // Frame the village so the target is near the middle of the screen.
    const p = (w.__bpDebug as unknown as { entityWorld(id: string): [number, number, number] }).entityWorld(i);
    w.__bpDebug.view.camera.frame(p);
  }, id);
  await page.waitForTimeout(800);
  const pt = await entityScreen(page, id);
  expect(pt, `${id} is on screen`).not.toBeNull();
  const o = await canvasOrigin(page);
  await page.mouse.click(o.x + pt!.x, o.y + pt!.y);
}

test.describe("home", () => {
  test("brand, title, favicon, OG and logo names", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/Build Party/);
    await expect(page.locator('link[rel="icon"]').first()).toHaveAttribute("href", /brand/);
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", /manifest/);
    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute("content", /Build Party/);
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", /.+/);
    await expect(page.getByRole("link", { name: "Build Party home" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByTestId("home-prompt")).toBeVisible();
    const fav = await page.request.get((await page.locator('link[rel="icon"]').first().getAttribute("href"))!);
    expect(fav.ok()).toBe(true);
    await page.screenshot({ path: `${SCREENS}desktop-home.png` });
  });

  test("ideas: four random prompts fill the box, Shuffle shows four others", async ({ page }) => {
    // The ideas are random per visit, so nothing here depends on their text.
    await page.goto("/");
    const ideas = page.getByTestId("home-idea");
    await expect(ideas).toHaveCount(4);
    const modes = await ideas.evaluateAll((els) => els.map((e) => e.getAttribute("data-mode")));
    expect(new Set(modes).size).toBe(4);
    const before = await page.locator(".example__text").allTextContents();
    await ideas.first().click();
    await expect(page.getByTestId("home-prompt")).toHaveValue(before[0]!);
    await expect(ideas.first()).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Show other ideas" }).click();
    await expect(ideas).toHaveCount(4);
    const after = await page.locator(".example__text").allTextContents();
    expect(after.some((t) => before.includes(t))).toBe(false);
    // An idea from before the shuffle is still "an idea", so tapping a new one replaces it without asking.
    await ideas.nth(1).click();
    await expect(page.getByTestId("home-prompt")).toHaveValue(after[1]!);
    await expect(page.getByRole("group", { name: "Replace what you wrote?" })).toHaveCount(0);
  });

  test("Start Empty creates a real empty world on the server", async ({ page }) => {
    await seedSettings(page);
    await page.goto("/");
    await page.getByTestId("start-empty").click();
    await expect(page).toHaveURL(/\/w\/[^/?#]+/, { timeout: 30_000 });
    await expect(page.getByTestId("join-card")).toBeVisible({ timeout: 30_000 });
    await waitAvatarPreview(page);
    await page.screenshot({ path: `${SCREENS}desktop-join.png` });
    await page.getByTestId("join-name").fill("Priya");
    await page.getByTestId("join-submit").click();
    await waitReady(page);
    // A server "empty" world holds only its spawn point.
    expect((await debug(page)).entities).toBeLessThanOrEqual(1);
    await expect(page.locator(".world")).toHaveAttribute("data-kind", "net");
  });
});

test.describe("world", () => {
  test.beforeEach(async ({ page }) => {
    await seedSettings(page);
  });

  test("canvas renders a non-blank sunset world", async ({ page }) => {
    await openSandbox(page);
    await page.waitForTimeout(1500);
    const shot = await page.getByTestId("world-canvas").screenshot();
    const s = await imageStats(page, shot);
    expect(s.std, `luma std ${s.std}`).toBeGreaterThan(12);
    expect(s.distinct, `distinct colours ${s.distinct}`).toBeGreaterThan(60);
    const st = await debug(page);
    expect(st.entities).toBeGreaterThan(5);
    expect(st.instances).toBeGreaterThan(20);
    expect(st.chunks).toBeGreaterThan(0);
    await page.screenshot({ path: `${SCREENS}desktop-world-sunset.png` });
    console.log(`[perf] software GL frame: ${st.stats.frameMs.toFixed(1)} ms (${st.stats.fps.toFixed(1)} fps), draw calls ${st.stats.drawCalls}`);
  });

  test("WASD moves the avatar and the camera follows; typing does not", async ({ page }) => {
    await openSandbox(page);
    await focusCanvas(page);
    const a = await debug(page);
    await hold(page, "KeyW", 1500);
    await expect.poll(async () => dist((await debug(page)).pose!.position, a.pose!.position), { timeout: 10_000 }).toBeGreaterThan(1);
    const b = await debug(page);
    expect(dist(b.camera!.position, a.camera!.position)).toBeGreaterThan(0.5);

    // Typing "wasd" into the prompt must not move the avatar.
    await page.getByTestId("prompt-field").click();
    await expect.poll(async () => (await debug(page)).inputEnabled).toBe(false);
    const before = (await debug(page)).pose!.position;
    await page.keyboard.type("wasd wasd wasd", { delay: 60 });
    await page.waitForTimeout(500);
    expect(dist((await debug(page)).pose!.position, before)).toBeLessThan(0.05);
    await expect(page.getByTestId("prompt-field")).toHaveValue("wasd wasd wasd");
    expect((await debug(page)).pressedKeys).toBe(0);

    // Escape returns to walking (focus goes back to the world).
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("world-canvas")).toBeFocused();
    await expect.poll(async () => (await debug(page)).inputEnabled).toBe(true);
    const c = (await debug(page)).pose!.position;
    await hold(page, "KeyS", 1200);
    await expect.poll(async () => dist((await debug(page)).pose!.position, c), { timeout: 10_000 }).toBeGreaterThan(0.5);
  });

  test("click-select shows a chip, mark ground places a flag", async ({ page }) => {
    await openSandbox(page);
    await focusCanvas(page);
    await clickEntity(page, "ent_village-house-1");
    await expect.poll(async () => (await debug(page)).selection).toContain("ent_village-house-1");
    await expect(page.getByTestId("target-chip").first()).toBeVisible();
    await expect(page.getByTestId("target-chip").first()).toContainText(/Shop/);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SCREENS}desktop-selection.png` });

    // Mark: press 2, click open ground just below the middle of the screen.
    await page.getByTestId("world-canvas").focus();
    await page.keyboard.press("Digit2");
    await expect.poll(async () => (await debug(page)).tool).toBe("mark");
    const box = (await page.getByTestId("world-canvas").boundingBox())!;
    const flagsBefore = (await debug(page)).flags;
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.8);
    await expect.poll(async () => (await debug(page)).flags).toBe(flagsBefore + 1);
    await expect(page.getByTestId("target-chip")).toHaveCount(2);
  });

  test("gizmo move, then undo and redo", async ({ page }) => {
    await openSandbox(page);
    await focusCanvas(page);
    await clickEntity(page, "ent_village-house-1");
    await expect.poll(async () => (await debug(page)).gizmo.attached).toBe(true);
    const start = await entityPosition(page, "ent_village-house-1");
    const g = (await debug(page)).gizmo.screen!;
    const o = await canvasOrigin(page);
    // Drag the X arrow tip along its own screen direction.
    const [tx, ty] = g.x;
    const [ox, oy] = g.origin;
    const len = Math.hypot(tx - ox, ty - oy) || 1;
    const dx = ((tx - ox) / len) * 120, dy = ((ty - oy) / len) * 120;
    await page.mouse.move(o.x + tx, o.y + ty);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(o.x + tx + (dx * i) / 8, o.y + ty + (dy * i) / 8);
    await page.mouse.up();
    await expect.poll(async () => Math.abs((await entityPosition(page, "ent_village-house-1"))[0] - start[0]), { timeout: 10_000 }).toBeGreaterThan(0.4);
    const moved = await entityPosition(page, "ent_village-house-1");

    await expect(page.getByTestId("undo")).not.toHaveAttribute("aria-disabled", "true");
    await page.getByTestId("undo").click();
    await expect.poll(async () => dist(await entityPosition(page, "ent_village-house-1"), start)).toBeLessThan(0.01);
    await page.getByTestId("redo").click();
    await expect.poll(async () => dist(await entityPosition(page, "ent_village-house-1"), moved)).toBeLessThan(0.01);

    // Keyboard undo from the world as well.
    await page.getByTestId("world-canvas").focus();
    await page.keyboard.press("Control+z");
    await expect.poll(async () => dist(await entityPosition(page, "ent_village-house-1"), start)).toBeLessThan(0.01);
  });

  test("toggle snow from settings", async ({ page }) => {
    await openSandbox(page);
    await page.getByTestId("open-settings").click();
    await expect(page.getByTestId("settings")).toBeVisible();
    await page.getByTestId("weather").getByRole("radio", { name: "Snow" }).click();
    await expect.poll(async () => (await debug(page)).weather.kind).toBe("snow");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("settings")).toHaveCount(0);
    await expect.poll(async () => (await debug(page)).weather.snow, { timeout: 60_000 }).toBeGreaterThan(0.5);
    await expect.poll(async () => (await debug(page)).weather.frozen, { timeout: 60_000 }).toBe(true);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SCREENS}desktop-snow.png` });
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });

  test("home and join on a phone", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("home-prompt")).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${SCREENS}phone-home.png` });
    await page.goto("/sandbox");
    await expect(page.getByTestId("join-card")).toBeVisible();
    await waitAvatarPreview(page);
    await page.screenshot({ path: `${SCREENS}phone-join.png` });
  });

  test("touch controls and small-screen layout", async ({ page }) => {
    await seedSettings(page);
    await openSandbox(page);
    await expect(page.getByTestId("touch-controls")).toBeVisible();
    await expect(page.getByTestId("touch-jump")).toBeVisible();
    // Small screens hide the feed and keep everything inside the viewport.
    await expect(page.locator(".feed")).toBeHidden();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${SCREENS}phone-world-sunset.png` });

    // Drag the stick upward: the avatar walks.
    const stick = (await page.getByTestId("touch-stick").boundingBox())!;
    const a = (await debug(page)).pose!.position;
    const sx = stick.x + stick.width * 0.5, sy = stick.y + stick.height * 0.6;
    // Real touch input through CDP (Playwright has no touch-drag API).
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: sx, y: sy, id: 1 }] });
    for (let i = 1; i <= 6; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: sx, y: sy - i * 10, id: 1 }] });
      await page.waitForTimeout(30);
    }
    await page.waitForTimeout(1800);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(async () => dist((await debug(page)).pose!.position, a), { timeout: 10_000 }).toBeGreaterThan(0.5);

    // Tap-select on the phone, then snow.
    await clickEntityTouch(page, "ent_village-house-1");
    await expect(page.getByTestId("target-chip").first()).toBeVisible();
    await page.screenshot({ path: `${SCREENS}phone-selection.png` });
    await page.evaluate(() => (window as unknown as { __bpDebug: { sandbox: { setWeather(k: string, i: number): void } } }).__bpDebug.sandbox.setWeather("snow", 0.8));
    await expect.poll(async () => (await debug(page)).weather.snow, { timeout: 60_000 }).toBeGreaterThan(0.5);
    await page.screenshot({ path: `${SCREENS}phone-snow.png` });
  });
});

async function clickEntityTouch(page: Page, id: string): Promise<void> {
  await page.evaluate((i) => {
    const w = window as unknown as { __bpDebug: { sandbox: { world: { worldState: { entities: Record<string, { transform: { position: [number, number, number] } }> } } }; view: { camera: { frame(p: [number, number, number]): void } } } };
    w.__bpDebug.view.camera.frame((w.__bpDebug as unknown as { entityWorld(id: string): [number, number, number] }).entityWorld(i));
  }, id);
  await page.waitForTimeout(800);
  const pt = await entityScreen(page, id);
  expect(pt).not.toBeNull();
  const o = await canvasOrigin(page);
  await page.touchscreen.tap(o.x + pt!.x, o.y + pt!.y);
}

test.describe("lifecycle", () => {
  test("mount/unmount repeatedly without leaks", async ({ page }) => {
    await seedSettings(page, { reducedMotion: true });
    await page.goto("/");
    const cdp = await page.context().newCDPSession(page);
    const listenerCount = async () => {
      let total = 0;
      for (const expr of ["window", "document"]) {
        const { result } = await cdp.send("Runtime.evaluate", { expression: expr });
        const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId! });
        total += listeners.length;
      }
      return total;
    };
    const heap = async () => {
      await page.evaluate(() => (window as unknown as { gc?: () => void }).gc?.());
      await page.waitForTimeout(300);
      await page.evaluate(() => (window as unknown as { gc?: () => void }).gc?.());
      return page.evaluate(() => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0);
    };
    const go = async (path: string) => {
      await page.evaluate((p) => {
        history.pushState(null, "", p);
        dispatchEvent(new PopStateEvent("popstate"));
      }, path);
    };

    // Warm up once so lazy chunks and caches are loaded before taking the baseline.
    await go("/sandbox?skipJoin=1");
    await waitReady(page);
    await go("/");
    await expect(page.getByTestId("home-prompt")).toBeVisible();
    await page.waitForTimeout(500);
    const base = { c: await page.evaluate(() => (window as unknown as { __bpDebug: { counters(): { views: number; contexts: number; listeners: number; created: number; disposed: number; meshes: number; physicsWorlds: number } } }).__bpDebug.counters()), l: await listenerCount(), h: await heap() };
    expect(base.c.views).toBe(0);
    expect(base.c.contexts).toBe(0);
    expect(base.c.meshes, "GPU meshes alive on Home").toBe(0);
    expect(base.c.physicsWorlds, "physics worlds alive on Home").toBe(0);

    const heaps: number[] = [];
    for (let i = 0; i < 4; i++) {
      await go("/sandbox?skipJoin=1");
      await waitReady(page);
      // While mounted the shared geometry cache holds the showcase's procgen meshes.
      const live = await page.evaluate(() => {
        const d = (window as unknown as { __bpDebug: { view: { debugState(): { meshCache?: { entries: number; refs: number } } }; counters(): { meshes: number; physicsWorlds: number } } }).__bpDebug;
        return { cache: d.view.debugState().meshCache, c: d.counters() };
      });
      expect(live.cache?.entries ?? 0, `cache entries in cycle ${i}`).toBeGreaterThan(10);
      expect(live.c.meshes, `GPU meshes in cycle ${i}`).toBeGreaterThan(10);
      expect(live.c.physicsWorlds, `physics worlds in cycle ${i}`).toBeGreaterThan(0);
      await focusCanvas(page);
      await page.keyboard.press("KeyW");
      await go("/");
      await expect(page.getByTestId("home-prompt")).toBeVisible();
      await page.waitForTimeout(300);
      const c = await page.evaluate(() => (window as unknown as { __bpDebug: { counters(): { views: number; contexts: number; listeners: number; created: number; disposed: number; meshes: number; physicsWorlds: number } } }).__bpDebug.counters());
      expect(c.views, `views after cycle ${i}`).toBe(0);
      expect(c.contexts, `contexts after cycle ${i}`).toBe(0);
      expect(c.meshes, `GPU meshes after cycle ${i} (geometry cache released)`).toBe(0);
      expect(c.physicsWorlds, `physics worlds after cycle ${i}`).toBe(0);
      expect(c.listeners, `engine listeners after cycle ${i}`).toBe(base.c.listeners);
      expect(c.created - c.disposed, `undisposed engine objects after cycle ${i}`).toBe(base.c.created - base.c.disposed);
      expect(await page.locator("canvas").count()).toBe(0);
      expect(await listenerCount(), `window+document listeners after cycle ${i}`).toBeLessThanOrEqual(base.l);
      heaps.push(await heap());
    }
    const growth = (heaps[heaps.length - 1]! - base.h) / 1e6;
    console.log(`[leak] heap baseline ${(base.h / 1e6).toFixed(1)} MB, after cycles ${heaps.map((h) => (h / 1e6).toFixed(1)).join(", ")} MB`);
    expect(growth, `heap growth ${growth.toFixed(1)} MB`).toBeLessThan(12);
    // Growth must not be monotonic per cycle beyond noise.
    expect(heaps[3]! - heaps[1]!).toBeLessThan(8e6);
  });
});
