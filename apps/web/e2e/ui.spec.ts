import { expect, test, type Page } from "@playwright/test";
import { SCREENS, debug, entityScreen, focusCanvas, openSandbox, seedSettings } from "./helpers";

type V3 = [number, number, number];

async function canvasBox(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await page.getByTestId("world-canvas").boundingBox();
  if (!box) throw new Error("canvas has no box");
  return box;
}

async function view<T>(page: Page, fn: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(([f, a]) => {
    const v = (window as unknown as { __bpDebug: { view: Record<string, (...x: unknown[]) => unknown> } }).__bpDebug.view;
    return v[f as string]!(...(a as unknown[])) as T;
  }, [fn, args] as const);
}

/** World centre of an entity (protocol world bounds). */
async function entityCentre(page: Page, id: string): Promise<V3> {
  return page.evaluate((i) => {
    const w = window as unknown as { __bpDebug: { sandbox: { world: { worldState: { entities: Record<string, unknown> } } } } };
    const st = w.__bpDebug.sandbox.world.worldState as unknown as { entities: Record<string, { parent: string | null; transform: { position: V3 } }> };
    // Sum parent chain positions (fixture parts are not rotated relative to their root's yaw for houses).
    let p: V3 = [0, 0, 0];
    let cur: string | null = i;
    while (cur) {
      const e: { parent: string | null; transform: { position: V3 } } | undefined = st.entities[cur];
      if (!e) break;
      p = [p[0] + e.transform.position[0], p[1] + e.transform.position[1], p[2] + e.transform.position[2]];
      cur = e.parent;
    }
    return p;
  }, id);
}

async function frame(page: Page, p: V3): Promise<void> {
  await page.evaluate((pt) => (window as unknown as { __bpDebug: { view: { camera: { frame(p: V3): void } } } }).__bpDebug.view.camera.frame(pt), p);
  await page.waitForTimeout(900);
}

const HOUSES = ["ent_village-house-0", "ent_village-house-1", "ent_village-house-2", "ent_village-house-3", "ent_village-house-4", "ent_village-house-5", "ent_village-house-6"];

async function onScreenHouses(page: Page): Promise<{ id: string; x: number; y: number }[]> {
  const box = await canvasBox(page);
  const out: { id: string; x: number; y: number }[] = [];
  for (const id of HOUSES) {
    const p = await entityScreen(page, id);
    if (p && p.x > 40 && p.y > 90 && p.x < box.width - 90 && p.y < box.height - 190) out.push({ id, ...p });
  }
  return out;
}

async function drag(page: Page, pts: { x: number; y: number }[], mods: ("Shift" | "Alt")[] = []): Promise<void> {
  const box = await canvasBox(page);
  for (const m of mods) await page.keyboard.down(m);
  await page.mouse.move(box.x + pts[0]!.x, box.y + pts[0]!.y);
  await page.mouse.down();
  for (const p of pts.slice(1)) {
    await page.mouse.move(box.x + p.x, box.y + p.y, { steps: 6 });
    await page.waitForTimeout(60);
  }
  await page.mouse.up();
  for (const m of mods) await page.keyboard.up(m);
}

test.describe("ui gaps", () => {
  test.beforeEach(async ({ page }) => {
    await seedSettings(page, { reducedMotion: true });
  });

  test("group tool: box and Alt-lasso select village houses by their centres", async ({ page }) => {
    await openSandbox(page);
    await focusCanvas(page);
    await frame(page, await entityCentre(page, "ent_village"));
    await view(page, "setTool", "group");
    const vis = await onScreenHouses(page);
    expect(vis.length, "several houses on screen").toBeGreaterThanOrEqual(2);

    // Box around every visible house centre.
    const xs = vis.map((v) => v.x), ys = vis.map((v) => v.y);
    const x0 = Math.min(...xs) - 20, x1 = Math.max(...xs) + 20, y0 = Math.min(...ys) - 20, y1 = Math.max(...ys) + 20;
    await drag(page, [{ x: x0, y: y0 }, { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, { x: x1, y: y1 }]);
    await expect.poll(async () => (await debug(page)).selection.filter((id) => HOUSES.includes(id)).length).toBeGreaterThanOrEqual(2);
    const sel = (await debug(page)).selection;
    for (const v of vis) expect(sel, `${v.id} in the box`).toContain(v.id);
    expect(sel, "the group root itself is not picked").not.toContain("ent_village");
    expect((await debug(page)).targets.some((t) => t.kind === "group")).toBe(true);
    await page.screenshot({ path: `${SCREENS}desktop-group-box.png` });

    // Alt+drag: a free lasso around one house only.
    const one = vis[0]!;
    const r = 26;
    const ring = Array.from({ length: 10 }, (_, k) => ({ x: one.x + Math.cos((k / 9) * Math.PI * 2) * r, y: one.y + Math.sin((k / 9) * Math.PI * 2) * r }));
    const others = vis.filter((v) => Math.hypot(v.x - one.x, v.y - one.y) > r + 4);
    await drag(page, ring, ["Alt"]);
    await expect.poll(async () => (await debug(page)).selection).toContain(one.id);
    const sel2 = (await debug(page)).selection;
    for (const o of others) expect(sel2).not.toContain(o.id);
  });

  test("paint tool: Shift+drag erases a painted area", async ({ page }) => {
    await openSandbox(page);
    await focusCanvas(page);
    await view(page, "setTool", "paint");
    const box = await canvasBox(page);
    const y = box.height * 0.6;
    const stroke = [0.38, 0.45, 0.52, 0.6].map((f) => ({ x: box.width * f, y }));
    await drag(page, stroke);
    await expect.poll(async () => (await debug(page)).targets.filter((t) => t.kind === "area").length).toBe(1);
    const area0 = ((await debug(page)).targets.find((t) => t.kind === "area") as unknown as { areaM2: number }).areaM2;

    // Erase the right half: the area shrinks.
    await drag(page, stroke.slice(2), ["Shift"]);
    await expect.poll(async () => ((await debug(page)).targets.find((t) => t.kind === "area") as unknown as { areaM2: number } | undefined)?.areaM2 ?? 0).toBeLessThan(area0);
    // Erase all of it: the area target goes away.
    await drag(page, stroke, ["Shift"]);
    await expect.poll(async () => (await debug(page)).targets.filter((t) => t.kind === "area").length).toBe(0);
  });

  test("deleting more than 20 things asks first; Keep it cancels, confirm deletes, undo restores", async ({ page }) => {
    await openSandbox(page);
    await focusCanvas(page);
    const exists = (id: string) => page.evaluate((i) => Boolean((window as unknown as { __bpDebug: { sandbox: { world: { worldState: { entities: Record<string, unknown> } } } } }).__bpDebug.sandbox.world.worldState.entities[i]), id);
    await view(page, "select", ["ent_castle", "ent_village"]);
    await page.getByTestId("world-canvas").focus();
    await page.keyboard.press("Delete");
    const dlg = page.getByTestId("delete-confirm");
    await expect(dlg).toBeVisible();
    await expect(dlg).toContainText(/Delete \d+ things\?/);
    await expect(page.getByTestId("delete-keep")).toBeFocused();
    await page.screenshot({ path: `${SCREENS}desktop-delete-confirm.png` });
    await page.getByTestId("delete-keep").click();
    await expect(dlg).toHaveCount(0);
    expect(await exists("ent_castle")).toBe(true);

    // Escape also keeps everything.
    await page.getByTestId("world-canvas").focus();
    await page.keyboard.press("Delete");
    await expect(dlg).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dlg).toHaveCount(0);
    expect(await exists("ent_castle")).toBe(true);

    // Confirm deletes everything; undo brings it all back.
    await view(page, "select", ["ent_castle", "ent_village"]);
    await page.getByTestId("world-canvas").focus();
    await page.keyboard.press("Delete");
    await page.getByTestId("delete-confirm-yes").click();
    await expect.poll(() => exists("ent_castle")).toBe(false);
    expect(await exists("ent_village-house-1")).toBe(false);
    await view(page, "undo");
    await expect.poll(() => exists("ent_castle")).toBe(true);
    expect(await exists("ent_castle-tower-fl")).toBe(true);
    expect(await exists("ent_village-house-1")).toBe(true);

    // Small deletes stay immediate (no dialog).
    await view(page, "select", ["ent_chest_2"]);
    await page.getByTestId("world-canvas").focus();
    await page.keyboard.press("Delete");
    await expect.poll(() => exists("ent_chest_2")).toBe(false);
    await expect(dlg).toHaveCount(0);
  });

  test("labels: (you) on the local player, edge indicator for an off-screen pointing bot", async ({ page }) => {
    await openSandbox(page);
    const you = page.locator('.bp-label[data-avatar-id="usr_local"] .bp-label__you');
    await expect(you).toHaveText("(you)");
    await expect(page.locator('.bp-label[data-avatar-id="usr_local"]')).toBeVisible();

    // Turn away from whichever bot is pointing until its indicator shows at a screen edge.
    const box = await canvasBox(page);
    const deadline = Date.now() + 45_000;
    let found: { x: number; y: number; width: number; height: number } | null = null;
    while (Date.now() < deadline && !found) {
      const info = await page.evaluate(() => {
        const w = window as unknown as { __bpDebug: { sandbox: { players: { remotes(n: number): { id: string; position: V3; pointing: V3 | null }[]; local(a: number): { position: V3 } } } } };
        const me = w.__bpDebug.sandbox.players.local(1).position;
        const r = w.__bpDebug.sandbox.players.remotes(performance.now());
        return { me, bots: r.map((b) => ({ id: b.id, position: b.position, pointing: b.pointing !== null })) };
      });
      const bot = info.bots.find((b) => b.pointing) ?? info.bots[0];
      if (bot) {
        const dx = info.me[0] - bot.position[0], dz = info.me[2] - bot.position[2];
        const l = Math.hypot(dx, dz) || 1;
        await frame(page, [info.me[0] + (dx / l) * 25, info.me[1] + 1, info.me[2] + (dz / l) * 25]);
        const ind = page.locator(`[data-testid="edge-indicator"][data-avatar-id="${bot.id}"]:not([hidden])`);
        if (bot.pointing && (await ind.count()) > 0) found = await ind.boundingBox();
      }
      if (!found) await page.waitForTimeout(1000);
    }
    expect(found, "an edge indicator appeared").not.toBeNull();
    const cx = found!.x + found!.width / 2 - box.x, cy = found!.y + found!.height / 2 - box.y;
    // On the border of the HUD-safe rectangle: well away from the screen centre, inside the canvas.
    expect(Math.abs(cx - box.width / 2) > box.width * 0.3 || Math.abs(cy - box.height / 2) > box.height * 0.18).toBe(true);
    expect(cx).toBeGreaterThan(0);
    expect(cy).toBeGreaterThan(0);
    expect(cx).toBeLessThan(box.width);
    expect(cy).toBeLessThan(box.height);
    expect((await debug(page)).labels.some((l) => l.mode === "edge")).toBe(true);
    await page.screenshot({ path: `${SCREENS}desktop-edge-indicator.png` });
  });
});

test.describe("phone ui", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });

  test("two-finger pinch zooms the camera; zoom buttons do too", async ({ page }) => {
    await seedSettings(page, { reducedMotion: true });
    await openSandbox(page);
    await expect(page.getByTestId("touch-controls")).toBeVisible();
    const box = await canvasBox(page);
    const d0 = (await debug(page)).camera!.distance;
    const cdp = await page.context().newCDPSession(page);
    const y = box.y + box.height * 0.33;
    const cx = box.x + box.width * 0.55;
    const pinch = async (from: number, to: number) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: cx - from, y, id: 1 }, { x: cx + from, y, id: 2 }] });
      for (let i = 1; i <= 8; i++) {
        const s = from + ((to - from) * i) / 8;
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: cx - s, y, id: 1 }, { x: cx + s, y, id: 2 }] });
        await page.waitForTimeout(40);
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(400);
    };
    const yaw0 = (await debug(page)).camera!.yawDeg;
    await pinch(30, 110); // spread: zoom in
    await expect.poll(async () => (await debug(page)).camera!.distance).toBeLessThan(d0 - 0.3);
    expect(Math.abs((await debug(page)).camera!.yawDeg - yaw0), "a symmetric pinch does not turn the camera").toBeLessThan(2);
    const d1 = (await debug(page)).camera!.distance;
    await pinch(110, 30); // squeeze: zoom out
    await expect.poll(async () => (await debug(page)).camera!.distance).toBeGreaterThan(d1 + 0.3);
    const d2 = (await debug(page)).camera!.distance;
    await page.getByTestId("touch-zoom-in").tap();
    await expect.poll(async () => (await debug(page)).camera!.distance).toBeLessThan(d2 - 0.1);
    await page.screenshot({ path: `${SCREENS}phone-pinch.png` });
  });
});
