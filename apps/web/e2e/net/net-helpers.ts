/**
 * Helpers for the multi-browser suite: each "friend" is a separate browser context (own cookies,
 * own localStorage, own renderer) against the one real server the harness started.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { type Browser, type BrowserContext, type Page, type WebSocketRoute, expect } from "@playwright/test";
import { REPO } from "../harness";
import { type Vec3, debug, waitReady } from "../helpers";

export const DOCS_SCREENS = path.join(REPO, "docs", "screens");
mkdirSync(DOCS_SCREENS, { recursive: true });

/**
 * Device scale factor for the friends' pages: 1 normally (software GL is slow enough), 2 when
 * `BP_E2E_SHOTS=2` is set to retake the docs/screens screenshots sharply.
 */
export function shotScale(): number {
  return process.env["BP_E2E_SHOTS"] === "2" ? 2 : 1;
}

export function baseUrl(): string {
  const p = process.env["BP_E2E_PORT"];
  if (!p) throw new Error("BP_E2E_PORT is not set (run through playwright.config.ts)");
  return `http://127.0.0.1:${p}`;
}

/** Holds server -> browser room frames while `held` is true (the browser keeps sending). */
export interface Gate {
  held: boolean;
  release(): void;
}

export interface Friend {
  name: string;
  ctx: BrowserContext;
  page: Page;
  gate: Gate | null;
}

export async function newFriend(browser: Browser, name: string, opts: { gate?: boolean; base?: string; viewport?: { width: number; height: number } } = {}): Promise<Friend> {
  const ctx = await browser.newContext({ baseURL: opts.base ?? baseUrl(), viewport: opts.viewport ?? { width: 1024, height: 640 }, deviceScaleFactor: shotScale() });
  await ctx.addInitScript(() => {
    localStorage.setItem("bp.settings.v1", JSON.stringify({ controlsSeen: true }));
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`[${name} pageerror] ${e.message}`));
  let gate: Gate | null = null;
  if (opts.gate) {
    const queue: { ws: WebSocketRoute; m: string | Buffer }[] = [];
    const g: Gate = {
      held: false,
      release() {
        g.held = false;
        for (const q of queue.splice(0)) q.ws.send(q.m);
      },
    };
    gate = g;
    await page.routeWebSocket(/\/rooms\//, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => (g.held ? queue.push({ ws, m }) : ws.send(m)));
      ws.onClose((code, reason) => server.close({ code, reason }));
      server.onClose((code, reason) => ws.close({ code, reason }));
    });
  }
  return { name, ctx, page, gate };
}

export interface NetDebug {
  status: { status: string; detail: string | null; notice: string | null };
  role: string;
  sessionId: string | null;
  revision: number | null;
  manifestHash: string | null;
  entities: number;
  wire: { up: number; down: number; upMsgs: number; downMsgs: number; joins: number; reconnects: number; rejoins: number };
  counters: { snapshots: number; committed: number; gaps: number; resyncs: number; rejected: number; conflicts: number };
  reservations: { granted: number; denied: number; renewed: number; released: number };
  saved: { revision: number; pending: number; lastAckMs?: number };
  players: { position: Vec3; server: Vec3 | null; remotes: { sessionId: string; userId: string; name: string; position: Vec3; connected: boolean; colour: string }[] };
  loadMs: number;
}

export async function net(page: Page): Promise<NetDebug> {
  return page.evaluate(() => (window as unknown as { __bpDebug: { net: { debug(): unknown } } }).__bpDebug.net.debug()) as Promise<NetDebug>;
}

export async function stateHash(page: Page): Promise<string> {
  return page.evaluate(() => (window as unknown as { __bpDebug: { net: { stateHash(): Promise<string> } } }).__bpDebug.net.stateHash());
}

export async function dbHead(page: Page): Promise<{ revision: number; manifestHash: string | null; stateHash: string | null }> {
  return page.evaluate(() => (window as unknown as { __bpDebug: { net: { dbHead(): Promise<never> } } }).__bpDebug.net.dbHead());
}

export async function myUserId(page: Page): Promise<string> {
  return page.evaluate(() => (window as unknown as { __bpDebug: { net: { players: { identity(): { id: string } } } } }).__bpDebug.net.players.identity().id);
}

export async function waitLive(page: Page): Promise<void> {
  await waitReady(page);
  await page.waitForFunction(() => (window as unknown as { __bpDebug?: { net?: { debug(): { status: { status: string } } } } }).__bpDebug?.net?.debug().status.status === "live", undefined, { timeout: 60_000 });
}

async function pickProfile(page: Page, name: string, slot: number): Promise<void> {
  await expect(page.getByTestId("join-card")).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("join-name").fill(name);
  await page.locator(".colour-grid [role=radio]").nth(slot).click();
  await page.getByTestId("join-submit").click();
}

/** Home -> Start Empty -> /w/:id (a real world on the server) -> pick name & colour -> live. */
export async function createEmptyWorld(f: Friend, slot: number): Promise<string> {
  await f.page.goto("/");
  await f.page.getByTestId("start-empty").click();
  await f.page.waitForURL(/\/w\/[^/?#]+/, { timeout: 60_000 });
  await pickProfile(f.page, f.name, slot);
  await waitLive(f.page);
  return new URL(f.page.url()).pathname.split("/")[2]!;
}

/** Owner: Share -> choose role -> Create link; returns the link. */
export async function createInvite(owner: Page, role: "Build" | "Play" | "Watch"): Promise<string> {
  // In Play the top bar keeps only the people count; Share lives in the Build Party menu there.
  if (await owner.getByTestId("share").isVisible()) await owner.getByTestId("share").click();
  else {
    await owner.getByRole("button", { name: "Build Party menu" }).click();
    await owner.getByTestId("menu").getByRole("menuitem", { name: "Share" }).click();
  }
  await expect(owner.getByTestId("share-dialog")).toBeVisible();
  await owner.getByTestId("invite-role").getByRole("radio", { name: role }).click();
  await owner.getByTestId("invite-create").click();
  await expect(owner.getByTestId("invite-link")).not.toHaveValue("", { timeout: 20_000 });
  const link = await owner.getByTestId("invite-link").inputValue();
  await closeShare(owner);
  return link;
}

export async function closeShare(owner: Page): Promise<void> {
  await owner.getByTestId("share-dialog").getByRole("button", { name: "Close" }).click();
  await expect(owner.getByTestId("share-dialog")).toHaveCount(0);
}

/** /join#code -> inspect -> pick name & colour -> redeem -> /w/:id -> live. */
export async function joinViaInvite(f: Friend, link: string, slot: number): Promise<void> {
  const u = new URL(link);
  const t0 = Date.now();
  await f.page.goto(`${u.pathname}${u.hash}`);
  await pickProfile(f.page, f.name, slot);
  const t1 = Date.now();
  await f.page.waitForURL(/\/w\/[^/?#]+/, { timeout: 60_000 });
  const t2 = Date.now();
  await waitLive(f.page);
  console.log(`[join] ${f.name}: card+pick ${t1 - t0} ms, redeem ${t2 - t1} ms, world live ${Date.now() - t2} ms`);
}

export interface TowerSpec {
  id: string;
  name: string;
  offset: [number, number];
  colour: string;
}

type RayHit = { distance: number } | null;
interface SeedNet {
  world: { worldState: { worldId: string; branchId: string; revision: number }; propose(p: unknown): Promise<{ ok: boolean; message?: string }> };
  players: { debugState(): { position: [number, number, number] }; raycast(o: number[], d: number[], max: number): RayHit };
}

let opSeq = 0;
export function opId(): string {
  opSeq++;
  return `op_e2e${Date.now().toString(36)}${String(opSeq).padStart(4, "0")}`;
}

/** Add towers near this player's position through the real client edit path (edit.propose). */
export async function seedTowers(page: Page, towers: TowerSpec[]): Promise<void> {
  const r = await page.evaluate(
    async ({ towers, op }) => {
      const net = (window as unknown as { __bpDebug: { net: SeedNet } }).__bpDebug.net;
      const s = net.world.worldState;
      const p = net.players.debugState().position;
      const r2 = (n: number) => Math.round(n * 100) / 100;
      // Stand each tower on the ground under it (the island is hilly): lowest of 5 probes across the base.
      const ground = (x: number, z: number) => {
        let y = Infinity;
        for (const [dx, dz] of [[0, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
          const hit = net.players.raycast([x + dx, p[1] + 60, z + dz], [0, -1, 0], 200);
          if (hit) y = Math.min(y, p[1] + 60 - hit.distance);
        }
        return Number.isFinite(y) ? y : p[1];
      };
      const changes = towers.map((t) => ({
        op: "add",
        entity: {
          id: t.id,
          parent: null,
          group: null,
          type: "prop",
          name: t.name,
          transform: { position: [r2(p[0] + t.offset[0]), r2(ground(p[0] + t.offset[0], p[2] + t.offset[1]) - 0.1), r2(p[2] + t.offset[1])], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
          bounds: { min: [-1.2, 0, -1.2], max: [1.2, 6, 1.2] },
          tags: [],
          material: { baseColour: t.colour, roughness: 0.8, metalness: 0, opacity: 1 },
          assets: {},
          collision: { shape: { kind: "box", halfExtents: [1.2, 3, 1.2], centre: [0, 3, 0] }, mode: "solid", friction: 0.6 },
          behaviours: [],
          anchors: {},
        },
      }));
      return net.world.propose({ schemaVersion: 1, operationId: op, worldId: s.worldId, branchId: s.branchId, baseRevision: s.revision, label: `Build ${towers.length} towers`, reads: [], changes });
    },
    { towers, op: opId() },
  );
  expect(r.ok, r.message).toBe(true);
}

export async function entity(page: Page, id: string): Promise<{ position: Vec3; colour: string } | null> {
  return page.evaluate((i) => {
    const e = (window as unknown as { __bpDebug: { net: { world: { worldState: { entities: Record<string, { transform: { position: Vec3 }; material: { baseColour: string } }> } } } } }).__bpDebug.net.world.worldState.entities[i];
    return e ? { position: e.transform.position, colour: e.material.baseColour } : null;
  }, id);
}

async function canvasOrigin(page: Page): Promise<{ x: number; y: number }> {
  const box = await page.getByTestId("world-canvas").boundingBox();
  if (!box) throw new Error("canvas has no box");
  return { x: box.x, y: box.y };
}

/** Frame the entity with the camera and click it (real picking through the renderer). */
export async function clickEntity(page: Page, id: string): Promise<void> {
  await page.evaluate((i) => {
    const d = (window as unknown as { __bpDebug: { entityWorld(id: string): Vec3; view: { select(ids: string[]): void; camera: { frame(p: Vec3): void } } } }).__bpDebug;
    // Clear the old selection first so its gizmo can't sit over the new target and eat the click.
    d.view.select([]);
    d.view.camera.frame(d.entityWorld(i));
  }, id);
  // The camera eases to the framing over several (slow, software-GL) frames: wait until it settles.
  const screenOf = () => page.evaluate((i) => (window as unknown as { __bpDebug: { entityScreen(id: string): { x: number; y: number } | null } }).__bpDebug.entityScreen(i), id);
  let pt = await screenOf();
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(250);
    const next = await screenOf();
    const still = !!pt && !!next && Math.hypot(next.x - pt.x, next.y - pt.y) < 2;
    pt = next;
    if (still) break;
  }
  expect(pt, `${id} is on screen`).not.toBeNull();
  const o = await canvasOrigin(page);
  // The open conversation panel sits over the middle of the world: when it covers the target,
  // fold it (Ctrl+.) for the click and open it again afterwards.
  const covered = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return !!el && el.getAttribute("data-testid") !== "world-canvas" && !el.closest("[data-testid=world-canvas]");
  }, { x: o.x + pt!.x, y: o.y + pt!.y });
  let folded = false;
  if (covered) {
    await page.keyboard.press("Control+Period");
    folded = await page.getByTestId("prompt-pill").waitFor({ timeout: 3000 }).then(() => true, () => false);
  }
  const unfold = async () => {
    if (folded && (await page.getByTestId("prompt-pill").isVisible().catch(() => false))) await page.getByTestId("prompt-pill").click();
  };
  await page.getByTestId("world-canvas").focus();
  // Under heavy software-GL load the camera can still drift a little between reading the target's
  // screen point and the click landing; re-read and retry a few times (each try is a real click).
  for (let attempt = 0; attempt < 4; attempt++) {
    pt = (await screenOf()) ?? pt;
    await page.mouse.move(o.x + pt!.x, o.y + pt!.y);
    await page.waitForTimeout(300);
    pt = (await screenOf()) ?? pt;
    await page.mouse.click(o.x + pt!.x, o.y + pt!.y);
    try {
      await expect.poll(async () => (await debug(page)).selection, { timeout: 3000 }).toContain(id);
      await unfold();
      return;
    } catch {
      /* try again */
    }
  }
  await page.screenshot({ path: path.join(REPO, "apps", "web", "test-results", `click-miss-${id}-${Date.now()}.png`) });
  await unfold();
  throw new Error(`could not select ${id} by clicking at ${Math.round(pt!.x)},${Math.round(pt!.y)}`);
}

/** Drag the move gizmo's X arrow by `px` pixels along its own screen direction. */
export async function dragGizmoX(page: Page, px = 120): Promise<void> {
  await expect.poll(async () => (await debug(page)).gizmo.attached).toBe(true);
  let g = (await debug(page)).gizmo.screen!;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(200);
    const n = (await debug(page)).gizmo.screen!;
    const still = Math.hypot(n.x[0] - g.x[0], n.x[1] - g.x[1]) < 1.5;
    g = n;
    if (still) break;
  }
  const o = await canvasOrigin(page);
  const [tx, ty] = g.x;
  const [ox, oy] = g.origin;
  const len = Math.hypot(tx - ox, ty - oy) || 1;
  const dx = ((tx - ox) / len) * px;
  const dy = ((ty - oy) / len) * px;
  // Several software-GL pages share the CPU: give the view a frame or two to see hover and each move.
  await page.mouse.move(o.x + tx, o.y + ty);
  await page.waitForTimeout(400);
  await page.mouse.down();
  await page.waitForTimeout(150);
  for (let i = 1; i <= 8; i++) {
    await page.mouse.move(o.x + tx + (dx * i) / 8, o.y + ty + (dy * i) / 8);
    await page.waitForTimeout(60);
  }
  await page.waitForTimeout(250);
  await page.mouse.up();
}

/** Recolour the current selection with the quick-actions material popover. */
export async function recolourSelection(page: Page, material: string): Promise<void> {
  await page.getByTestId("material").click();
  await page.getByRole("dialog", { name: "Material" }).getByRole("button", { name: material, exact: true }).click();
}

/** Every page sees the same revision, the same state hash, and the database head agrees. */
export async function expectConverged(pages: Page[], timeout = 30_000): Promise<{ revision: number; hash: string }> {
  let last = { revision: -1, hash: "" };
  await expect
    .poll(
      async () => {
        const revs = await Promise.all(pages.map(async (p) => (await net(p)).revision));
        const hashes = await Promise.all(pages.map((p) => stateHash(p)));
        const ok = revs.every((r) => r === revs[0]) && hashes.every((h) => h === hashes[0]);
        if (ok) last = { revision: revs[0]!, hash: hashes[0]! };
        return ok;
      },
      { timeout },
    )
    .toBe(true);
  const head = await dbHead(pages[0]!);
  expect(head.revision).toBe(last.revision);
  expect(head.manifestHash).toBe((await net(pages[0]!)).manifestHash);
  expect(head.stateHash, "database head state equals the clients' state").toBe(last.hash);
  return last;
}

export async function remoteOf(page: Page, userId: string): Promise<{ position: Vec3; connected: boolean; name: string; colour: string } | null> {
  return (await net(page)).players.remotes.find((r) => r.userId === userId) ?? null;
}

/** 2x2 composite of four PNG screenshots, drawn in a page canvas (no image library in node). */
export async function composite2x2(ctx: BrowserContext, pngs: Buffer[], out: string): Promise<void> {
  return compositeGrid(ctx, pngs, out, 2);
}

/** Screenshots side by side in one row (e.g. two players' views of the same moment). */
export async function compositeRow(ctx: BrowserContext, pngs: Buffer[], out: string): Promise<void> {
  return compositeGrid(ctx, pngs, out, pngs.length);
}

async function compositeGrid(ctx: BrowserContext, pngs: Buffer[], out: string, cols: number): Promise<void> {
  // A blank page: the app's CSP (correctly) refuses data: fetches.
  const page = await ctx.newPage();
  const b64 = await page.evaluate(async ({ imgs, cols }) => {
    const bmps = await Promise.all(imgs.map(async (s) => createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob())));
    const w = bmps[0]!.width;
    const h = bmps[0]!.height;
    const gap = 6;
    const rows = Math.ceil(bmps.length / cols);
    const c = new OffscreenCanvas(w * cols + gap * (cols - 1), h * rows + gap * (rows - 1));
    const g = c.getContext("2d")!;
    g.fillStyle = "#16110d";
    g.fillRect(0, 0, c.width, c.height);
    bmps.forEach((b, i) => g.drawImage(b, (i % cols) * (w + gap), Math.floor(i / cols) * (h + gap), w, h));
    const blob = await c.convertToBlob({ type: "image/png" });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  }, { imgs: pngs.map((p) => p.toString("base64")), cols });
  await page.close();
  const { writeFileSync } = await import("node:fs");
  writeFileSync(out, Buffer.from(b64, "base64"));
}

export async function closeAll(friends: (Friend | null | undefined)[]): Promise<void> {
  for (const f of friends) await f?.ctx.close().catch(() => undefined);
}
