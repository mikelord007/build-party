/**
 * Milestone 6 against the real server (local storage, fixture AI): named save -> edit -> visit ->
 * compare -> restore; fork isolation (+ Bring to my world); publish -> a stranger opens the play
 * link -> plays -> remixes; alternatives with the high-cost confirmation -> preview -> choose.
 * Screenshots for docs/screens are taken at deviceScaleFactor 2.
 */
import path from "node:path";
import { type Browser, type Page, expect, test } from "@playwright/test";
import { type Friend, DOCS_SCREENS, baseUrl, closeAll, createEmptyWorld, entity, net, seedTowers, waitLive } from "./net-helpers";

test.describe.configure({ mode: "serial" });

async function friend(browser: Browser, name: string): Promise<Friend> {
  const ctx = await browser.newContext({ baseURL: baseUrl(), viewport: { width: 1024, height: 640 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => localStorage.setItem("bp.settings.v1", JSON.stringify({ controlsSeen: true })));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`[${name} pageerror] ${e.message}`));
  return { name, ctx, page, gate: null };
}

async function menu(page: Page, item: string | RegExp): Promise<void> {
  await page.getByTestId("menu-button").click();
  await page.getByTestId("menu").getByRole("menuitem", { name: item }).click();
}

async function shot(page: Page, file: string): Promise<void> {
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(DOCS_SCREENS, file) });
}

async function revision(page: Page): Promise<number> {
  return (await net(page)).saved.revision;
}

async function pickProfile(page: Page, name: string, slot: number): Promise<void> {
  await expect(page.getByTestId("join-card")).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("join-name").fill(name);
  await page.locator(".colour-grid [role=radio]").nth(slot).click();
  await page.getByTestId("join-submit").click();
}

/** Select a history row (clicking a selected row collapses it, so only click when it's closed). */
async function openRow(row: ReturnType<Page["locator"]>): Promise<void> {
  if (await row.getByTestId("history-visit").count()) return;
  await row.click();
  await expect(row.getByTestId("history-visit")).toBeVisible();
}

const sceneInfo =(page: Page) => page.evaluate(() => (window as unknown as { __bpDebug: { scene?: { kind: string; ready: boolean; revision: number; entityIds: string[] } } }).__bpDebug.scene ?? null);

test("save, edit, visit, compare and restore", async ({ browser }) => {
  test.setTimeout(480_000);
  const A = await friend(browser, "Maya");
  try {
    await createEmptyWorld(A, 0);
    await seedTowers(A.page, [{ id: "ent_e2e_hist_red", name: "Red tower", offset: [-4, -10], colour: "#B5452F" }]);
    await expect.poll(() => entity(A.page, "ent_e2e_hist_red")).not.toBeNull();
    await expect.poll(async () => (await net(A.page)).saved.pending).toBe(0);

    // Named save from the menu.
    await menu(A.page, "Save a named version…");
    await expect(A.page.getByTestId("save-dialog")).toBeVisible();
    await A.page.getByTestId("save-name").fill("Before the blue tower");
    await A.page.getByTestId("save-confirm").click();
    await expect(A.page.getByTestId("save-dialog")).toHaveCount(0, { timeout: 30_000 });
    const savedRev = await revision(A.page);

    // Edit after the save.
    await seedTowers(A.page, [{ id: "ent_e2e_hist_blue", name: "Blue tower", offset: [4, -10], colour: "#3E6EA8" }]);
    await expect.poll(() => revision(A.page)).toBeGreaterThan(savedRev);

    // History shows the named save with its (client-drawn map) thumbnail.
    await menu(A.page, "History");
    const panel = A.page.getByTestId("history-panel");
    await expect(panel).toBeVisible();
    const named = panel.locator('[data-testid=history-row][data-named="true"]').first();
    await expect(named).toBeVisible({ timeout: 30_000 });
    await expect(named).toContainText("Before the blue tower");
    await expect(named.getByTestId("history-thumb")).toBeVisible();
    await expect(A.page.getByTestId("toast")).toHaveCount(0, { timeout: 20_000 });
    await shot(A.page, "history-panel.png");

    // Visit the save: read-only scene without the blue tower; the live world still has it.
    await openRow(named);
    await panel.getByTestId("history-visit").click();
    await expect(A.page.getByTestId("scene")).toHaveAttribute("data-ready", "true", { timeout: 120_000 });
    await expect(A.page.getByTestId("scene-banner")).toContainText("You're visiting “Before the blue tower”");
    const visited = await sceneInfo(A.page);
    expect(visited?.revision).toBe(savedRev);
    expect(visited?.entityIds).toContain("ent_e2e_hist_red");
    expect(visited?.entityIds).not.toContain("ent_e2e_hist_blue");
    await A.page.getByTestId("scene-back").click();
    await expect(A.page.getByTestId("scene")).toHaveCount(0);
    expect(await entity(A.page, "ent_e2e_hist_blue")).not.toBeNull();

    // Compare the save with now: the blue tower is listed as added.
    await openRow(named);
    await panel.getByTestId("history-compare").click();
    await panel.getByTestId("history-compare-now").click();
    await expect(A.page.getByTestId("scene")).toHaveAttribute("data-kind", "compare", { timeout: 60_000 });
    await expect(A.page.locator('[data-testid=compare-list] [data-change="added"]')).toContainText("Blue tower");
    await A.page.keyboard.press("Escape");
    await A.page.getByTestId("scene-back").click({ timeout: 5000 }).catch(() => undefined);
    await expect(A.page.getByTestId("scene")).toHaveCount(0);

    // Restore the save: a new version without the blue tower.
    const before = await revision(A.page);
    await openRow(named);
    await panel.getByTestId("history-restore").click();
    await expect(A.page.getByTestId("restore-confirm")).toBeVisible();
    await A.page.getByTestId("restore-confirm-yes").click();
    await expect.poll(() => entity(A.page, "ent_e2e_hist_blue"), { timeout: 60_000 }).toBeNull();
    expect(await entity(A.page, "ent_e2e_hist_red")).not.toBeNull();
    expect(await revision(A.page)).toBeGreaterThan(before);

    // Phone width: the panel fits the screen and the restore dialog's keyboard path still works.
    await A.page.setViewportSize({ width: 390, height: 844 });
    await expect(panel).toBeVisible();
    const box = await panel.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await openRow(named);
    await panel.getByTestId("history-restore").focus();
    await A.page.keyboard.press("Enter");
    await expect(A.page.getByTestId("restore-confirm")).toBeVisible();
    await A.page.keyboard.press("Escape");
    await expect(A.page.getByTestId("restore-confirm")).toHaveCount(0);
    await A.page.screenshot({ path: path.join(path.dirname(DOCS_SCREENS), "..", "apps", "web", "test-results", "history-390.png") });
  } finally {
    await closeAll([A]);
  }
});

test("fork world is isolated, and things can be brought back", async ({ browser }) => {
  test.setTimeout(540_000);
  const A = await friend(browser, "Theo");
  try {
    const original = await createEmptyWorld(A, 1);
    await seedTowers(A.page, [{ id: "ent_e2e_fork_base", name: "Old tower", offset: [-4, -10], colour: "#B5452F" }]);
    await expect.poll(async () => (await net(A.page)).saved.pending).toBe(0);

    await menu(A.page, "Fork World");
    await expect(A.page.getByTestId("fork-dialog")).toBeVisible();
    await A.page.getByTestId("fork-name").fill("Theo's experiment");
    await A.page.getByTestId("fork-start").click();
    await expect(A.page.getByTestId("fork-open")).toBeVisible({ timeout: 60_000 });
    await expect(A.page.getByTestId("fork-storage")).toContainText(/server's disk|Archil/);
    await shot(A.page, "fork-world.png");
    await A.page.getByTestId("fork-open").click();
    await A.page.waitForURL((u) => /\/w\//.test(u.pathname) && !u.pathname.includes(original), { timeout: 60_000 });
    const fork = new URL(A.page.url()).pathname.split("/")[2]!;
    await waitLive(A.page);
    expect(await entity(A.page, "ent_e2e_fork_base")).not.toBeNull();

    // Lineage shows where it came from.
    await menu(A.page, "History");
    await expect(A.page.getByTestId("history-forked-from")).toContainText("Forked from", { timeout: 30_000 });
    await A.page.getByTestId("history-tab").getByRole("radio", { name: "Family tree" }).click();
    await expect(A.page.getByTestId("lineage-tree")).toBeVisible();
    await expect(A.page.getByTestId("lineage-node")).toHaveCount(2);
    await shot(A.page, "lineage.png");
    await A.page.getByTestId("history-panel").getByRole("button", { name: "Close" }).click();

    // Change the fork only.
    await seedTowers(A.page, [{ id: "ent_e2e_fork_new", name: "Fork tower", offset: [4, -10], colour: "#3E6EA8" }]);
    await expect.poll(() => entity(A.page, "ent_e2e_fork_new")).not.toBeNull();
    await expect.poll(async () => (await net(A.page)).saved.pending).toBe(0);

    // The original doesn't have it.
    await A.page.goto(`/w/${original}`);
    await waitLive(A.page);
    expect(await entity(A.page, "ent_e2e_fork_base")).not.toBeNull();
    expect(await entity(A.page, "ent_e2e_fork_new")).toBeNull();

    // Bring the fork's tower over (preview, then apply), credited to its source.
    const countBefore = (await net(A.page)).entities;
    await menu(A.page, "Bring to my world…");
    const dlg = A.page.getByTestId("import-dialog");
    await expect(dlg).toBeVisible();
    await dlg.locator(`[data-testid=import-source][data-world-id="${fork}"]`).click();
    await dlg.locator('[data-testid=import-item][data-entity-id="ent_e2e_fork_new"]').click();
    await dlg.getByTestId("import-preview").click();
    await expect(dlg.getByTestId("import-preview-result")).toBeVisible({ timeout: 60_000 });
    await dlg.getByTestId("import-apply").click();
    await expect(dlg).toHaveCount(0, { timeout: 60_000 });
    await expect.poll(async () => (await net(A.page)).entities, { timeout: 60_000 }).toBeGreaterThan(countBefore);
    // Select the imported thing: its credit shows.
    const imported = await A.page.evaluate(() => {
      const s = (window as unknown as { __bpDebug: { net: { world: { worldState: { entities: Record<string, { parent: string | null; name: string }> } } } } }).__bpDebug.net.world.worldState;
      return Object.entries(s.entities).find(([, e]) => e.parent === null && e.name === "Fork tower")?.[0] ?? null;
    });
    expect(imported).not.toBeNull();
    await A.page.evaluate((id) => (window as unknown as { __bpDebug: { view: { select(ids: string[]): void } } }).__bpDebug.view.select([id]), imported!);
    await expect(A.page.getByTestId("import-attribution")).toContainText("Theo's experiment");
  } finally {
    await closeAll([A]);
  }
});

test("publish, a stranger plays from the link, then remixes", async ({ browser }) => {
  test.setTimeout(600_000);
  const A = await friend(browser, "Priya");
  let S: Friend | null = null;
  try {
    await createEmptyWorld(A, 2);
    await seedTowers(A.page, [{ id: "ent_e2e_pub_tower", name: "Lighthouse", offset: [-4, -10], colour: "#FFC24B" }]);
    await expect.poll(async () => (await net(A.page)).saved.pending).toBe(0);

    await menu(A.page, "Publish");
    const dlg = A.page.getByTestId("publish-dialog");
    await expect(dlg).toBeVisible();
    await dlg.getByTestId("publish-title").fill("Lighthouse Run");
    await dlg.getByTestId("publish-description").fill("Race to the top of the lighthouse.");
    await dlg.locator('[data-testid=publish-visibility] [data-value="public"]').click();
    await shot(A.page, "publish-dialog.png");
    await dlg.getByTestId("publish-confirm").click();
    const link = dlg.getByTestId("publish-link");
    await expect(link).toHaveValue(/\/play\//, { timeout: 120_000 });
    const url = new URL(await link.inputValue());
    const releaseId = url.pathname.split("/")[2]!;

    // A stranger (fresh browser context, no membership) opens the link.
    S = await friend(browser, "Stranger");
    await S.page.goto("/");
    await expect(S.page.locator(`[data-testid=gallery-card][data-release-id="${releaseId}"]`)).toBeVisible({ timeout: 60_000 });
    await S.page.getByTestId("discover").scrollIntoViewIfNeeded();
    await shot(S.page, "gallery.png");
    await S.page.goto(url.pathname);
    await expect(S.page.getByTestId("play-page")).toBeVisible({ timeout: 60_000 });
    await expect(S.page.getByText("Lighthouse Run").first()).toBeVisible();
    await S.page.getByTestId("play-start").click();
    await pickProfile(S.page, "Stranger", 3);
    await waitLive(S.page);
    const sNet = await net(S.page);
    expect(sNet.role).toBe("player");
    expect(await entity(S.page, "ent_e2e_pub_tower")).not.toBeNull();

    // Remix from the play page: a new world of their own with the same things.
    await S.page.goto(url.pathname);
    await S.page.getByTestId("play-remix").click();
    await expect(S.page.getByTestId("remix-dialog")).toBeVisible();
    await S.page.getByTestId("remix-confirm").click();
    await S.page.waitForURL(/\/w\/[^/?#]+/, { timeout: 120_000 });
    await waitLive(S.page);
    expect((await net(S.page)).role).toBe("owner");
    expect(await entity(S.page, "ent_e2e_pub_tower")).not.toBeNull();

    // Bring to my world from the published game itself (GET /releases/:id/state says canImport:
    // remixing is allowed): one more lighthouse, credited to the game.
    const countBefore = (await net(S.page)).entities;
    await menu(S.page, "Bring to my world…");
    const imp = S.page.getByTestId("import-dialog");
    await expect(imp).toBeVisible();
    await imp.locator(`[data-testid=import-release][data-release-id="${releaseId}"]`).click();
    await expect(imp.getByTestId("import-not-allowed")).toHaveCount(0);
    await imp.locator('[data-testid=import-item][data-entity-id="ent_e2e_pub_tower"]').click({ timeout: 60_000 });
    await imp.getByTestId("import-preview").click();
    await expect(imp.getByTestId("import-preview-result")).toBeVisible({ timeout: 60_000 });
    await imp.getByTestId("import-apply").click();
    await expect(imp).toHaveCount(0, { timeout: 60_000 });
    const sPage = S.page;
    await expect.poll(async () => (await net(sPage)).entities, { timeout: 60_000 }).toBeGreaterThan(countBefore);
    const copy = await S.page.evaluate(() => {
      const s = (window as unknown as { __bpDebug: { net: { world: { worldState: { entities: Record<string, { parent: string | null; name: string }> } } } } }).__bpDebug.net.world.worldState;
      return Object.entries(s.entities).find(([id, e]) => e.parent === null && e.name === "Lighthouse" && id !== "ent_e2e_pub_tower")?.[0] ?? null;
    });
    expect(copy, "the imported lighthouse").not.toBeNull();
    await S.page.evaluate((id) => (window as unknown as { __bpDebug: { view: { select(ids: string[]): void } } }).__bpDebug.view.select([id]), copy!);
    await expect(S.page.getByTestId("import-attribution")).toContainText("Lighthouse Run");
  } finally {
    await closeAll([A, S]);
  }
});

test("alternatives: confirm the estimate, preview one, choose it", async ({ browser }) => {
  test.setTimeout(600_000);
  const A = await friend(browser, "Kai");
  try {
    await createEmptyWorld(A, 4);
    const before = (await net(A.page)).entities;
    await A.page.getByTestId("prompt-field").fill("build a house here and show me 3 alternatives");
    await A.page.getByTestId("prompt-field").press("Enter");
    const hc = A.page.getByTestId("high-cost-dialog");
    await expect(hc).toBeVisible({ timeout: 60_000 });
    await expect(hc.getByTestId("high-cost-estimate")).toContainText("Estimated cost");
    await hc.getByTestId("high-cost-confirm").click();
    await expect(hc).toHaveCount(0);

    // The job builds (Apply if it stops for a preview), then the alternatives set fans out.
    const tray = A.page.getByTestId("alternatives");
    const deadline = Date.now() + 360_000;
    while (Date.now() < deadline) {
      if ((await tray.count()) && (await tray.getAttribute("data-status")) === "ready") break;
      const apply = A.page.getByTestId("preview-apply").first();
      if (await apply.isVisible().catch(() => false)) await apply.click().catch(() => undefined);
      await A.page.waitForTimeout(1500);
    }
    await expect(tray).toHaveAttribute("data-status", "ready", { timeout: 5000 });
    await expect(tray.getByTestId("alternative-card")).toHaveCount(3);
    await expect(tray.getByTestId("alternatives-provider")).toContainText(/Local|Archil/);
    await shot(A.page, "alternatives.png");

    // Preview B in isolation: the live world is unchanged.
    const liveCount = (await net(A.page)).entities;
    await tray.locator('[data-testid=alternative-card][data-index="1"]').click();
    await tray.getByTestId("alternative-preview").click();
    await expect(A.page.getByTestId("scene")).toHaveAttribute("data-ready", "true", { timeout: 120_000 });
    await expect(A.page.getByTestId("scene-banner")).toContainText("Previewing option B");
    expect((await net(A.page)).entities).toBe(liveCount);
    await A.page.getByTestId("scene-back").click();
    await expect(A.page.getByTestId("scene")).toHaveCount(0);

    // Choose B: it lands in the world, the others are discarded and the tray goes away.
    await tray.getByTestId("alternative-choose").click();
    await expect(tray).toHaveCount(0, { timeout: 60_000 });
    await expect.poll(async () => (await net(A.page)).entities, { timeout: 60_000 }).toBeGreaterThan(before);
  } finally {
    await closeAll([A]);
  }
});
