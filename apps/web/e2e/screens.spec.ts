/**
 * Art-pass screenshots (desktop and phone): sunset spawn view, noon, night, snow with the frozen
 * lake, castle close-up with a tower selected, dragon ride and Home. Written to
 * test-results/screens/ (curated copies live in docs/screens/). Assertions are light: the point is
 * the images, plus a sanity check that each frame is not flat.
 */
import { expect, test, type Page } from "@playwright/test";
import { SCREENS, debug, imageStats, openSandbox, seedSettings, type Vec3 } from "./helpers";

const SIZES = [
  { name: "desktop", width: 1280, height: 800, touch: false },
  { name: "phone", width: 390, height: 844, touch: true },
] as const;

type Sb = {
  showcase: { entrance: Vec3; courtyard: Vec3; lake: { centre: Vec3; radius: number }; dragonPerch: Vec3; gateYawDeg: number; spawn: Vec3; spawnYawDeg: number };
  players: { teleport(p: Vec3, yaw?: number): void };
};

async function sandbox<T>(page: Page, fn: (sb: Sb, view: { select(ids: string[]): void; camera: { frame(p: Vec3): void; reset(): void } }) => T): Promise<void> {
  await page.evaluate(`(${fn.toString()})(window.__bpDebug.sandbox, window.__bpDebug.view)`);
}

async function shoot(page: Page, file: string): Promise<void> {
  await page.waitForTimeout(2500);
  const png = await page.screenshot({ path: `${SCREENS}${file}.png` });
  const s = await imageStats(page, png);
  expect(s.std, `${file} luma std`).toBeGreaterThan(10);
}

for (const size of SIZES) {
  test.describe(`screens ${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch });
    test.beforeEach(async ({ page }) => {
      await seedSettings(page);
    });

    test("sunset spawn view", async ({ page }) => {
      await openSandbox(page);
      await shoot(page, `${size.name}-world-sunset`);
      const st = await debug(page);
      console.log(`[screens] ${size.name} sunset: ${st.stats.drawCalls} draw calls, ${st.stats.frameMs} ms`);
    });

    test("noon and night", async ({ page }) => {
      await openSandbox(page, "time=12");
      await shoot(page, `${size.name}-world-noon`);
      await openSandbox(page, "time=23");
      await shoot(page, `${size.name}-world-night`);
    });

    test("snow with the frozen lake", async ({ page }) => {
      await openSandbox(page, "weather=snow&time=11");
      await expect.poll(async () => (await debug(page)).weather.snow, { timeout: 30_000 }).toBeGreaterThan(0.5);
      await sandbox(page, (sb) => {
        const c = sb.showcase.lake.centre;
        const r = sb.showcase.lake.radius;
        sb.players.teleport([c[0] + r + 12, c[1] + 1, c[2] - 10], -110);
      });
      await page.waitForTimeout(500);
      await sandbox(page, (_sb, view) => view.camera.reset());
      await shoot(page, `${size.name}-world-snow-lake`);
    });

    test("castle close-up with a tower selected", async ({ page }) => {
      await openSandbox(page);
      await sandbox(page, (sb, view) => {
        const e = sb.showcase.entrance;
        const a = (sb.showcase.gateYawDeg * Math.PI) / 180;
        sb.players.teleport([e[0] + Math.sin(a) * 6, e[1] + 0.5, e[2] + Math.cos(a) * 6], sb.showcase.gateYawDeg + 180 - 25);
        view.select(["ent_castle-tower-fl"]);
      });
      await page.waitForTimeout(500);
      await sandbox(page, (_sb, view) => view.camera.reset());
      await shoot(page, `${size.name}-castle-selected`);
    });
  });
}

test("home (desktop and phone)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${SCREENS}desktop-home.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${SCREENS}phone-home.png` });
});
