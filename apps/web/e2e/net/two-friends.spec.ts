/**
 * Two real browsers (separate contexts: own cookies, storage and renderer) in one authoritative
 * world on the real server the harness started. Runs serially: each step builds on the last.
 */
import path from "node:path";
import { type Browser, type Page, expect, test } from "@playwright/test";
import { type Vec3, debug, dist, focusCanvas } from "../helpers";
import {
  DOCS_SCREENS,
  type Friend,
  clickEntity,
  closeAll,
  closeShare,
  createEmptyWorld,
  createInvite,
  dragGizmoX,
  entity,
  expectConverged,
  joinViaInvite,
  myUserId,
  net,
  newFriend,
  opId,
  recolourSelection,
  remoteOf,
  seedTowers,
  waitLive,
  compositeRow,
} from "./net-helpers";
import { record, stats } from "./perf-record";

test.describe.configure({ mode: "serial" });

let A: Friend;
let B: Friend;
let worldId = "";
let aId = "";
let bId = "";
let baseEntities = 0;
const T1 = "ent_e2e_tower_1";
const T2 = "ent_e2e_tower_2";
const T3 = "ent_e2e_tower_3";

async function setup(browser: Browser): Promise<void> {
  A = await newFriend(browser, "Asha");
  B = await newFriend(browser, "Bo", { gate: true });
}

test.afterAll(async () => {
  await closeAll([A, B]);
});

/** Positions of a named remote, sampled every animation frame on that page (what is rendered). */
async function sampleRemote(page: Page, name: string, ms: number): Promise<[number, number, number, number][]> {
  return page.evaluate(
    async ({ name, ms }) => {
      const n = (window as unknown as { __bpDebug: { net: { players: { remotes(t: number): { name: string; position: [number, number, number] }[] } } } }).__bpDebug.net;
      const out: [number, number, number, number][] = [];
      const t0 = performance.now();
      // Sampled at ~60 Hz from the interpolator the renderer draws from (rAF is throttled for
      // background headless pages, so it can't be the clock here).
      await new Promise<void>((resolve) => {
        const t = setInterval(() => {
          const now = performance.now();
          const r = n.players.remotes(now).find((x) => x.name === name);
          if (r) out.push([now - t0, r.position[0], r.position[1], r.position[2]]);
          if (now - t0 >= ms) {
            clearInterval(t);
            resolve();
          }
        }, 16);
      });
      return out;
    },
    { name, ms },
  );
}

/** Resolves (Date.now) when the named seat's state row has moved > 5 cm, and when its rendered body has. */
function watchRemoteMove(page: Page, name: string): Promise<{ row: number; rendered: number }> {
  return page.evaluate(
    (name) =>
      new Promise<{ row: number; rendered: number }>((resolve) => {
        const n = (window as unknown as { __bpDebug: { net: { players: { rows(): { name: string; x: number; y: number; z: number }[]; remotes(t: number): { name: string; position: [number, number, number] }[] } } } }).__bpDebug.net;
        const row0 = n.players.rows().find((r) => r.name === name)!;
        const ren0 = n.players.remotes(performance.now()).find((r) => r.name === name)!.position;
        let row = -1;
        let rendered = -1;
        const started = Date.now();
        const t = setInterval(() => {
          const r = n.players.rows().find((x) => x.name === name);
          if (row < 0 && r && Math.hypot(r.x - row0.x, r.z - row0.z) > 0.05) row = Date.now();
          const p = n.players.remotes(performance.now()).find((x) => x.name === name)?.position;
          if (rendered < 0 && p && Math.hypot(p[0] - ren0[0], p[2] - ren0[2]) > 0.05) rendered = Date.now();
          if ((row > 0 && rendered > 0) || Date.now() - started > 8000) {
            clearInterval(t);
            resolve({ row, rendered });
          }
        }, 4);
      }),
    name,
  );
}

test("two friends: invite, distinct identities, walking seen smoothly, forged moves ignored", async ({ browser }) => {
  await setup(browser);
  const t0 = Date.now();
  worldId = await createEmptyWorld(A, 0);
  record("sceneLoad.ownerCreateToLiveMs", Date.now() - t0);
  aId = await myUserId(A.page);
  baseEntities = (await net(A.page)).entities;
  expect((await net(A.page)).role).toBe("owner");
  await expect(A.page.locator(".world")).toHaveAttribute("data-kind", "net");
  await expect(A.page.getByTestId("provenance")).toContainText(/Local/i);
  await expect(A.page.getByTestId("provenance")).toContainText(/Fixture/i);

  await seedTowers(A.page, [
    { id: T1, name: "Tower one", offset: [-6, -10], colour: "#C8B8A0" },
    { id: T2, name: "Tower two", offset: [0, -12], colour: "#C8B8A0" },
    { id: T3, name: "Tower three", offset: [6, -10], colour: "#C8B8A0" },
  ]);

  const link = await createInvite(A.page, "Build");
  expect(link).toMatch(/\/join#/);
  const t1 = Date.now();
  await joinViaInvite(B, link, 3);
  record("sceneLoad.inviteToLiveMs", Date.now() - t1);
  bId = await myUserId(B.page);
  expect(bId).not.toBe(aId);
  expect((await net(B.page)).role).toBe("builder");
  record("sceneLoad.firstSnapshotToReady", { owner: (await net(A.page)).loadMs, friend: (await net(B.page)).loadMs });

  // Both see each other with their own names and distinct colours.
  await expect.poll(async () => (await remoteOf(A.page, bId))?.name).toBe("Bo");
  await expect.poll(async () => (await remoteOf(B.page, aId))?.name).toBe("Asha");
  const aOnB = (await remoteOf(B.page, aId))!;
  const bOnA = (await remoteOf(A.page, bId))!;
  expect(aOnB.colour).not.toBe(bOnA.colour);
  await expect.poll(async () => (await debug(A.page)).avatars).toBe(2);
  await expect.poll(async () => (await debug(B.page)).avatars).toBe(2);
  await expect(A.page.getByTestId("people-count")).toHaveAttribute("data-count", "2");
  await expect(B.page.getByTestId("people-count")).toHaveAttribute("data-count", "2");
  expect((await net(B.page)).entities).toBe(baseEntities + 3);

  // Input -> visible on the other browser (5 trials; same machine, so wall clocks agree).
  await focusCanvas(A.page);
  const rowLat: number[] = [];
  const renLat: number[] = [];
  for (let i = 0; i < 5; i++) {
    await A.page.waitForTimeout(700);
    const w = watchRemoteMove(B.page, "Asha");
    await A.page.waitForTimeout(150);
    const pressed = Date.now();
    await A.page.keyboard.down(i % 2 ? "KeyS" : "KeyW");
    const r = await w;
    await A.page.keyboard.up(i % 2 ? "KeyS" : "KeyW");
    expect(r.row, "B saw A's state row move").toBeGreaterThan(0);
    rowLat.push(r.row - pressed);
    renLat.push(r.rendered - pressed);
  }
  record("inputToRemote.stateRowMs", stats(rowLat));
  record("inputToRemote.renderedMs", stats(renLat));

  // A walks with the keyboard; B's rendering of A moves smoothly (interpolated, no jumps).
  await A.page.waitForTimeout(600);
  const before = (await net(A.page)).players.position;
  const sampling = sampleRemote(B.page, "Asha", 3000);
  await A.page.keyboard.down("KeyW");
  await A.page.waitForTimeout(2000);
  await A.page.keyboard.up("KeyW");
  const samples = await sampling;
  const after = (await net(A.page)).players.position;
  record("walk2s", { metres: Math.round(dist(after, before) * 100) / 100, frameMsA: Math.round((await debug(A.page)).stats.frameMs), frameMsB: Math.round((await debug(B.page)).stats.frameMs) });
  expect(dist(after, before), "A walked").toBeGreaterThan(0.8);
  const steps: number[] = [];
  const speeds: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    const d = Math.hypot(samples[i]![1] - samples[i - 1]![1], samples[i]![3] - samples[i - 1]![3]);
    steps.push(d);
    speeds.push(d / Math.max(0.001, (samples[i]![0] - samples[i - 1]![0]) / 1000));
  }
  const moving = steps.filter((s) => s > 0.001);
  const sorted = [...moving].sort((x, y) => x - y);
  const smooth = {
    samples: samples.length,
    movingSamples: moving.length,
    maxStepM: Math.round(Math.max(...steps) * 100) / 100,
    medianStepM: Math.round((sorted[Math.floor(sorted.length / 2)] ?? 0) * 1000) / 1000,
    maxImpliedSpeedMps: Math.round(Math.max(...speeds) * 10) / 10,
    walkSpeedMps: Math.round((dist(after, before) / 2) * 10) / 10,
  };
  record("remoteSmoothness", smooth);  expect(moving.length, "B rendered many distinct positions for A").toBeGreaterThan(30);
  // A teleport would show as a huge implied speed between two consecutive samples.
  expect(smooth.maxImpliedSpeedMps, "no teleport-sized jumps in B's view of A").toBeLessThan(12);
  // Server and client agree on where A ended up.
  await expect.poll(async () => dist((await remoteOf(B.page, aId))!.position, (await net(A.page)).players.position), { timeout: 10_000 }).toBeLessThan(0.5);

  // Forged movement: raw teleport + an input carrying a position are both ignored by the server.
  const settled = (await remoteOf(B.page, aId))!.position;
  await A.page.evaluate(() => {
    const n = (window as unknown as { __bpDebug: { net: { raw(t: string, p: unknown): boolean } } }).__bpDebug.net;
    n.raw("player.teleport", { position: [400, 60, 400] });
    n.raw("player.input", { seq: 999999, dt: 0.033, move: [0, 1], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false, interact: false, position: [400, 60, 400] });
    n.raw("player.state", { x: 400, y: 60, z: 400 });
  });
  await A.page.waitForTimeout(1500);
  expect(dist((await remoteOf(B.page, aId))!.position, settled), "forged teleport ignored").toBeLessThan(0.5);
  expect((await net(A.page)).status.status).toBe("live");
  expect((await net(A.page)).players.server).not.toBeNull();
  expect(dist((await net(A.page)).players.server as Vec3, settled)).toBeLessThan(0.5);
});

test("shared edit: A drags with the gizmo, B recolours, both converge with the database", async () => {
  const start = (await entity(B.page, T1))!.position;
  await clickEntity(A.page, T1);
  // Drag away from the other towers (-X), so the moved tower never hides tower two.
  await dragGizmoX(A.page, -110);
  await expect
    .poll(async () => dist((await entity(A.page, T1))!.position, start), {
      timeout: 15_000,
      message: `tower one moved (A: ${JSON.stringify({ ...(await net(A.page)).counters, res: (await net(A.page)).reservations, gizmo: (await debug(A.page)).gizmo })})`,
    })
    .toBeGreaterThan(0.4);
  const moved = (await entity(A.page, T1))!.position;
  await expect.poll(async () => dist((await entity(B.page, T1))!.position, moved), { timeout: 10_000 }).toBeLessThan(0.001);
  expect((await net(A.page)).reservations.granted, "drag took a reservation").toBeGreaterThan(0);

  await clickEntity(B.page, T2);
  await recolourSelection(B.page, "Gold");
  await expect.poll(async () => (await entity(B.page, T2))!.colour).not.toBe("#C8B8A0");
  const t2c = (await entity(B.page, T2))!.colour;
  await expect.poll(async () => (await entity(A.page, T2))?.colour).toBe(t2c);

  const head = await expectConverged([A.page, B.page]);
  console.log(`[net] converged at revision ${head.revision}, state ${head.hash}`);
  await expect(A.page.getByTestId("saved-status")).toHaveAttribute("data-state", "saved");
  await expect(B.page.getByTestId("saved-status")).toHaveAttribute("data-state", "saved");

  // Inspector shows who made it and who last changed it.
  await A.page.keyboard.press("Escape");
  await clickEntity(A.page, T2);
  await A.page.getByTestId("open-inspector").click();
  await expect(A.page.getByTestId("inspector-author")).toContainText("Asha");
  await expect(A.page.getByTestId("inspector-last-editor")).toContainText("Bo");
  await A.page.keyboard.press("Escape");

  // Both views framed on the towers for the screenshots.
  for (const f of [A, B]) {
    await f.page.evaluate((i) => {
      const d = (window as unknown as { __bpDebug: { entityWorld(id: string): Vec3; view: { camera: { frame(p: Vec3): void } } } }).__bpDebug;
      d.view.camera.frame(d.entityWorld(i));
    }, T2);
  }
  await A.page.waitForTimeout(1500);
  await A.page.screenshot({ path: path.join(DOCS_SCREENS, "two-browsers-a.png") });
  await B.page.screenshot({ path: path.join(DOCS_SCREENS, "two-browsers-b.png") });
});

test("undo is per person: A undoes the move, B's later recolour survives", async () => {
  const t1Before = (await entity(A.page, T1))!.position;
  const t2Colour = (await entity(A.page, T2))!.colour;
  await expect(A.page.getByTestId("undo")).not.toHaveAttribute("aria-disabled", "true");
  await A.page.getByTestId("undo").click();
  await expect.poll(async () => dist((await entity(A.page, T1))!.position, t1Before), { timeout: 10_000 }).toBeGreaterThan(0.4);
  const undone = (await entity(A.page, T1))!.position;
  await expect.poll(async () => dist((await entity(B.page, T1))!.position, undone)).toBeLessThan(0.001);
  expect((await entity(A.page, T2))!.colour).toBe(t2Colour);
  expect((await entity(B.page, T2))!.colour).toBe(t2Colour);
  // Redo is available to A only; B's undo would undo B's own recolour, not A's move.
  await expect(A.page.getByTestId("redo")).not.toHaveAttribute("aria-disabled", "true");
  await expectConverged([A.page, B.page]);
});

test("conflict: both recolour the same tower from the same base; the second sees a card and resolves", async () => {
  const base = (await entity(A.page, T3))!.colour;
  await A.page.keyboard.press("Escape");
  await B.page.keyboard.press("Escape");
  await clickEntity(A.page, T3);
  await clickEntity(B.page, T3);
  const baseRev = (await net(B.page)).revision;

  // Hold everything the server sends B, so B is still looking at the base when it edits.
  B.gate!.held = true;
  await recolourSelection(A.page, "Roof blue");
  await expect.poll(async () => (await entity(A.page, T3))!.colour).not.toBe(base);
  const theirs = (await entity(A.page, T3))!.colour;
  expect((await net(B.page)).revision, "B has not seen A's change").toBe(baseRev);
  await recolourSelection(B.page, "Grass");
  await B.page.waitForTimeout(800);
  B.gate!.release();

  const card = B.page.getByTestId("conflict-card");
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.getByTestId("conflict-mine").first()).toBeVisible();
  await expect(card.getByTestId("conflict-theirs").first()).toBeVisible();
  await expect(card).toContainText("Asha");
  await expect(card).toContainText(/you/i);
  expect((await net(B.page)).counters.conflicts).toBe(1);
  // Both players at the same moment: A (whose blue landed first) | B choosing on the conflict card.
  await compositeRow(A.ctx, [await A.page.screenshot(), await B.page.screenshot()], path.join(DOCS_SCREENS, "conflict-card.png"));
  await card.getByTestId("conflict-keep-mine").click();
  await expect(card).toHaveCount(0);
  await expect.poll(async () => (await entity(A.page, T3))!.colour, { timeout: 10_000 }).not.toBe(theirs);
  const mine = (await entity(A.page, T3))!.colour;
  expect(mine).not.toBe(base);
  expect((await entity(B.page, T3))!.colour).toBe(mine);
  await expectConverged([A.page, B.page]);
});

test("measure: edit -> ack and edit -> other browser, bandwidth at rest, room tick", async () => {
  const ack: number[] = [];
  const other: number[] = [];
  for (let i = 0; i < 12; i++) {
    const seen = B.page.evaluate(
      (want) =>
        new Promise<number>((resolve) => {
          const w = (window as unknown as { __bpDebug: { net: { world: { worldState: { entities: Record<string, { name: string }> } } } } }).__bpDebug.net.world;
          const started = Date.now();
          const t = setInterval(() => {
            if (w.worldState.entities["ent_e2e_tower_2"]?.name === want || Date.now() - started > 8000) {
              clearInterval(t);
              resolve(Date.now());
            }
          }, 2);
        }),
      `Tower two #${i}`,
    );
    await A.page.waitForTimeout(150);
    const r = await A.page.evaluate(
      async ({ i, op }) => {
        const w = (window as unknown as { __bpDebug: { net: { world: { worldState: { worldId: string; branchId: string; revision: number; entities: Record<string, { name: string }> }; propose(p: unknown): Promise<{ ok: boolean }> } } } }).__bpDebug.net.world;
        const s = w.worldState;
        const before = s.entities["ent_e2e_tower_2"]!.name;
        const sent = Date.now();
        const res = await w.propose({ schemaVersion: 1, operationId: op, worldId: s.worldId, branchId: s.branchId, baseRevision: s.revision, label: "Rename tower", reads: [], changes: [{ op: "set", id: "ent_e2e_tower_2", field: "name", before, value: `Tower two #${i}` }] });
        return { ok: res.ok, sent, acked: Date.now() };
      },
      { i, op: opId() },
    );
    expect(r.ok).toBe(true);
    const s = await seen;
    ack.push(r.acked - r.sent);
    other.push(s - r.sent);
  }
  record("edit.ackMs", stats(ack.slice(2)));
  record("edit.toOtherBrowserMs", stats(other.slice(2)));

  // Bandwidth per client at rest (both idle, 10 s).
  await A.page.waitForTimeout(1000);
  const w0 = await Promise.all([net(A.page), net(B.page)]);
  const t0 = Date.now();
  await A.page.waitForTimeout(10_000);
  const w1 = await Promise.all([net(A.page), net(B.page)]);
  const secs = (Date.now() - t0) / 1000;
  record(
    "bandwidth.twoAtRest",
    w1.map((w, i) => ({ upBps: Math.round((w.wire.up - w0[i]!.wire.up) / secs), downBps: Math.round((w.wire.down - w0[i]!.wire.down) / secs) })),
  );

  const behind = await (await A.page.request.get(`/api/worlds/${worldId}/behind`)).json();
  record("room.tick.twoPlayers", behind.rooms?.[0]?.tick ?? null);
  record("commit.timings.mean", behind.commitTimings?.mean ?? null);
  const frames = await Promise.all([debug(A.page), debug(B.page)]);
  record("frame.twoBrowsers.softwareGL", frames.map((d) => ({ fps: Math.round(d.stats.fps * 10) / 10, frameMs: Math.round(d.stats.frameMs * 10) / 10, drawCalls: d.stats.drawCalls })));
  await expectConverged([A.page, B.page]);
});

test("reconnect inside the grace window keeps the same seat and catches up", async () => {
  const sid = (await net(B.page)).sessionId;
  const reconnects = (await net(B.page)).wire.reconnects;
  await B.ctx.setOffline(true);
  await expect(B.page.getByTestId("net-banner")).toHaveAttribute("data-status", "offline");
  // B closes its socket on the browser's offline event; the server marks the seat as away.
  await expect.poll(async () => (await remoteOf(A.page, bId))?.connected, { timeout: 30_000 }).toBe(false);
  // A changes the world while B is away.
  await A.page.keyboard.press("Escape");
  await clickEntity(A.page, T1);
  await recolourSelection(A.page, "Metal");
  await expect.poll(async () => (await entity(A.page, T1))!.colour).not.toBe("#C8B8A0");
  await A.page.waitForTimeout(2000);
  await B.ctx.setOffline(false);
  await expect.poll(async () => (await net(B.page)).status.status, { timeout: 20_000 }).toBe("live");
  await expect(B.page.getByTestId("net-banner")).toHaveCount(0);
  const after = await net(B.page);
  expect(after.sessionId, "same seat").toBe(sid);
  expect(after.wire.reconnects).toBe(reconnects + 1);
  await expect.poll(async () => (await remoteOf(A.page, bId))?.connected).toBe(true);
  expect((await entity(B.page, T1))!.colour).toBe((await entity(A.page, T1))!.colour);
  await expectConverged([A.page, B.page]);
});

test("offline longer than the grace window rejoins with a fresh seat and an identical world", async () => {
  test.setTimeout(240_000);
  const sid = (await net(B.page)).sessionId;
  const rejoins = (await net(B.page)).wire.rejoins;
  await B.ctx.setOffline(true);
  await expect(B.page.getByTestId("net-banner")).toHaveAttribute("data-status", "offline");
  // The server's grace is 20 s; after it the seat is gone for everyone.
  await expect.poll(async () => (await remoteOf(A.page, bId)) === null, { timeout: 40_000 }).toBe(true);
  await B.ctx.setOffline(false);
  await expect.poll(async () => (await net(B.page)).status.status, { timeout: 30_000 }).toBe("live");
  const after = await net(B.page);
  expect(after.sessionId).not.toBe(sid);
  expect(after.wire.rejoins).toBe(rejoins + 1);
  expect(await myUserId(B.page), "same person").toBe(bId);
  await expect.poll(async () => (await remoteOf(A.page, bId))?.connected, { timeout: 15_000 }).toBe(true);
  await expectConverged([A.page, B.page]);
});

test("refresh keeps identity and world", async () => {
  const name = (await remoteOf(A.page, bId))!.name;
  const colour = (await remoteOf(A.page, bId))!.colour;
  await B.page.reload();
  await waitLive(B.page);
  expect(await myUserId(B.page)).toBe(bId);
  await expect(B.page.getByTestId("join-card")).toHaveCount(0);
  await expect.poll(async () => (await remoteOf(A.page, bId))?.connected).toBe(true);
  expect((await remoteOf(A.page, bId))!.name).toBe(name);
  expect((await remoteOf(A.page, bId))!.colour).toBe(colour);
  expect((await net(B.page)).entities).toBe(baseEntities + 3);
  await expectConverged([A.page, B.page]);
});

test("undo survives a refresh: B recolours, reloads, and undoes from the server's history", async () => {
  await B.page.keyboard.press("Escape");
  await clickEntity(B.page, T2);
  const before = (await entity(B.page, T2))!.colour;
  await recolourSelection(B.page, "Roof blue");
  await expect.poll(async () => (await entity(B.page, T2))!.colour, { timeout: 10_000 }).not.toBe(before);
  const painted = (await entity(B.page, T2))!.colour;
  await expectConverged([A.page, B.page]);

  await B.page.reload();
  await waitLive(B.page);
  expect((await entity(B.page, T2))!.colour, "the edit is still there after the refresh").toBe(painted);
  // The undo stack comes from the server (world.snapshot.undo), not from this tab's memory.
  const undo = B.page.getByTestId("undo");
  await expect(undo).not.toHaveAttribute("aria-disabled", "true", { timeout: 15_000 });
  await expect(undo).toHaveAttribute("aria-label", /^Undo: /);
  await undo.click();
  await expect.poll(async () => (await entity(B.page, T2))!.colour, { timeout: 10_000 }).toBe(before);
  await expect.poll(async () => (await entity(A.page, T2))!.colour, { timeout: 10_000 }).toBe(before);
  await expect(B.page.getByTestId("redo")).not.toHaveAttribute("aria-disabled", "true");
  await expectConverged([A.page, B.page]);
});

test("roles: owner downgrades B live; B's editing UI goes away and raw edits are refused", async () => {
  await expect(B.page.getByTestId("undo")).toBeVisible();
  await A.page.getByTestId("share").click();
  const row = A.page.locator(`[data-testid=member-row][data-user="${bId}"]`);
  await expect(row).toBeVisible();
  await row.getByTestId("member-role").selectOption("spectator");
  await closeShare(A.page);

  await expect.poll(async () => (await net(B.page)).role, { timeout: 15_000 }).toBe("spectator");
  await expect(B.page.getByTestId("undo")).toHaveCount(0);
  await expect(B.page.getByTestId("material")).toHaveCount(0);
  expect((await debug(B.page)).gizmo.attached).toBe(false);

  // The UI is not the guard: a raw edit.propose from the spectator is rejected by the server.
  const rejected = (await net(B.page)).counters.rejected;
  const rev = (await net(A.page)).revision;
  await B.page.evaluate((op) => {
    const n = (window as unknown as { __bpDebug: { net: { world: { worldState: { worldId: string; branchId: string; revision: number } }; raw(t: string, p: unknown): boolean } } }).__bpDebug.net;
    const s = n.world.worldState;
    n.raw("edit.propose", { schemaVersion: 1, operationId: op, worldId: s.worldId, branchId: s.branchId, baseRevision: s.revision, label: "Sneaky", reads: [], changes: [{ op: "set", id: "ent_e2e_tower_1", field: "name", before: "Tower one", value: "Mine now" }] });
  }, opId());
  await expect.poll(async () => (await net(B.page)).counters.rejected, { timeout: 10_000 }).toBe(rejected + 1);
  await A.page.waitForTimeout(500);
  expect((await net(A.page)).revision).toBe(rev);
  expect(await A.page.evaluate(() => (window as unknown as { __bpDebug: { net: { world: { worldState: { entities: Record<string, { name: string }> } } } } }).__bpDebug.net.world.worldState.entities["ent_e2e_tower_1"]!.name)).toBe("Tower one");
});

test("leaving the world disposes the session and frees the seat", async () => {
  await B.page.evaluate(() => {
    history.pushState(null, "", "/");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(B.page.getByTestId("home-prompt")).toBeVisible();
  await expect.poll(async () => (await remoteOf(A.page, bId)) === null, { timeout: 15_000 }).toBe(true);
  const c = await B.page.evaluate(() => (window as unknown as { __bpDebug: { counters(): { views: number; contexts: number; physicsWorlds: number }; net?: unknown } }).__bpDebug);
  expect(c.net).toBeUndefined();
  const counters = await B.page.evaluate(() => (window as unknown as { __bpDebug: { counters(): { views: number; contexts: number; physicsWorlds: number } } }).__bpDebug.counters());
  expect(counters.views).toBe(0);
  expect(counters.contexts).toBe(0);
  expect(counters.physicsWorlds).toBe(0);
});
