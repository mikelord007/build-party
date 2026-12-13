import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Page, expect } from "@playwright/test";

export const SCREENS = fileURLToPath(new URL("../test-results/screens/", import.meta.url));
mkdirSync(SCREENS, { recursive: true });

export type Vec3 = [number, number, number];
export interface DebugState {
  ready: boolean;
  entities: number;
  instances: number;
  avatars: number;
  flags: number;
  areas: number;
  selection: string[];
  targets: { kind: string; label: string }[];
  chunks: number;
  tool: string;
  pose: { position: Vec3; yawDeg: number; flying: boolean } | null;
  camera: { position: Vec3; yawDeg: number; pitchDeg: number; distance: number } | null;
  weather: { kind: string; intensity: number; snow: number; frozen: boolean };
  inputEnabled: boolean;
  pressedKeys: number;
  gizmo: { attached: boolean; mode: string; screen: { origin: [number, number]; x: [number, number]; y: [number, number]; z: [number, number] } | null };
  stats: { fps: number; frameMs: number; drawCalls: number };
  labels: { id: string; mode: string }[];
}

export async function debug(page: Page): Promise<DebugState> {
  return page.evaluate(() => (window as unknown as { __bpDebug: { view: { debugState(): unknown } } }).__bpDebug.view.debugState()) as Promise<DebugState>;
}

export async function counters(page: Page): Promise<{ views: number; contexts: number; listeners: number; created: number; disposed: number }> {
  return page.evaluate(() => (window as unknown as { __bpDebug: { counters(): never } }).__bpDebug.counters());
}

/** Prefer reduced motion off but deterministic settings; controls overlay closed unless asked. */
export async function seedSettings(page: Page, patch: Record<string, unknown> = {}): Promise<void> {
  await page.addInitScript((p) => {
    localStorage.setItem("bp.settings.v1", JSON.stringify({ controlsSeen: true, ...p }));
    localStorage.setItem("bp.identity.v1", JSON.stringify({ id: "usr_local", name: "Priya", role: "owner", look: { body: "bean", hat: "party", face: "dots", colourSlot: 1 } }));
  }, patch);
}

export async function openSandbox(page: Page, query = ""): Promise<void> {
  await page.goto(`/sandbox?skipJoin=1${query ? `&${query}` : ""}`);
  await waitReady(page);
}

export async function waitReady(page: Page): Promise<void> {
  await expect(page.getByTestId("hud")).toBeVisible({ timeout: 90_000 });
  await page.waitForFunction(() => {
    const v = (window as unknown as { __bpDebug?: { view?: { debugState(): { ready: boolean } } } }).__bpDebug?.view;
    return !!v && v.debugState().ready;
  });
  await expect(page.getByTestId("loading-screen")).toHaveCount(0, { timeout: 10_000 });
}

export async function focusCanvas(page: Page): Promise<void> {
  await page.getByTestId("world-canvas").focus();
  await expect.poll(async () => (await debug(page)).inputEnabled).toBe(true);
}

/** Hold a key for `ms` of wall time (software GL frames are slow, so poll the pose instead of trusting time). */
export async function hold(page: Page, code: string, ms: number): Promise<void> {
  await page.keyboard.down(code);
  await page.waitForTimeout(ms);
  await page.keyboard.up(code);
}

export function dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export async function entityScreen(page: Page, id: string): Promise<{ x: number; y: number } | null> {
  return page.evaluate((i) => (window as unknown as { __bpDebug: { entityScreen(id: string): { x: number; y: number } | null } }).__bpDebug.entityScreen(i), id);
}

export async function entityPosition(page: Page, id: string): Promise<Vec3> {
  return page.evaluate((i) => (window as unknown as { __bpDebug: { sandbox: { world: { worldState: { entities: Record<string, { transform: { position: Vec3 } }> } } } } }).__bpDebug.sandbox.world.worldState.entities[i]!.transform.position, id);
}

/** Pixel statistics of a screenshot, computed in the page (no PNG decoder needed in node). */
export async function imageStats(page: Page, png: Buffer): Promise<{ mean: number; std: number; distinct: number }> {
  return page.evaluate(async (b64) => {
    // Decode without fetch(): the served app's CSP (connect-src 'self') refuses data: URLs.
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: "image/png" });
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext("2d")!;
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
    let sum = 0, sum2 = 0, n = 0;
    const seen = new Set<number>();
    for (let i = 0; i < d.length; i += 4 * 13) {
      const l = 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
      sum += l;
      sum2 += l * l;
      n++;
      seen.add(((d[i]! >> 3) << 10) | ((d[i + 1]! >> 3) << 5) | (d[i + 2]! >> 3));
    }
    const mean = sum / n;
    return { mean, std: Math.sqrt(Math.max(0, sum2 / n - mean * mean)), distinct: seen.size };
  }, png.toString("base64"));
}

/** Wait until the join card's 3D avatar preview has drawn something (it loads the engine lazily). */
export async function waitAvatarPreview(page: Page): Promise<void> {
  const el = page.getByTestId("avatar-preview");
  await expect(el).toBeVisible();
  await expect.poll(async () => (await imageStats(page, await el.screenshot())).std, { timeout: 30_000 }).toBeGreaterThan(20);
}
