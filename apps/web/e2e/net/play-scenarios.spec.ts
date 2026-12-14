/**
 * Scenario UX in real browsers (race, frozen lake, farm, ride, NPC, obstacle course, phone) on the
 * real server. Worlds are built with real proposals (procgen prefabs with built-in behaviours and
 * `rules.set`); players move with real input frames and interact with `player.interact`.
 */
import path from "node:path";
import { type Browser, type Page, expect, test } from "@playwright/test";
import { DOCS_SCREENS, type Friend, closeAll, createInvite, joinViaInvite, myUserId, newFriend, shotScale, waitLive } from "./net-helpers";
import { approach, createFlatWorld, createWorld, holdInput, interact, myPos, play, playMode, prefabNear, propose, walkPath, walkTo, withBehaviour } from "./play-helpers";

// Not serial: the tests share A / B's world while they pass, but each can set up on its own
// (`if (!A) await setup(browser)`), so one failure does not hide the results of the rest.
test.describe.configure({ mode: "default" });

let A: Friend;
let B: Friend;
let phone: { page: Page; close(): Promise<void> } | null = null;
let aId = "";
let bId = "";

test.afterAll(async () => {
  await closeAll([A, B]);
  await phone?.close();
});

async function setup(browser: Browser): Promise<void> {
  A = await newFriend(browser, "Ari");
  B = await newFriend(browser, "Bea");
  await createFlatWorld(A, 1);
  aId = await myUserId(A.page);
  await joinViaInvite(B, await createInvite(A.page, "Build"), 4);
  bId = await myUserId(B.page);
  await expect.poll(() => A.page.evaluate(() => !!(window as unknown as { __bpDebug: { play?: unknown } }).__bpDebug.play)).toBe(true);
}

async function backToLobby(): Promise<void> {
  const st = (await play(A.page)).round.stage;
  if (st === "active" || st === "countdown") await A.page.evaluate(() => (window as unknown as { __bpDebug: { play: { endRound(): boolean } } }).__bpDebug.play.endRound());
  await expect.poll(async () => (await play(A.page)).round.stage, { timeout: 15_000 }).toMatch(/results|lobby/);
  if ((await play(A.page)).round.stage === "results") await A.page.evaluate(() => (window as unknown as { __bpDebug: { play: { returnToBuild(): boolean } } }).__bpDebug.play.returnToBuild());
  await expect.poll(async () => (await play(A.page)).round.stage, { timeout: 15_000 }).toBe("lobby");
}

test("race: grid, countdown lights, gates in order (wrong gate hint), laps, finish order", async ({ browser }) => {
  // Two laps on foot take about 4 minutes at 1x; 2x screenshot runs render far slower.
  test.setTimeout(shotScale() > 1 ? 720_000 : 420_000);
  await setup(browser);
  await propose(A.page, [await prefabNear(A.page, "ent_e2e_track", "race-track", 0, 45, { size: 30, width: 8, startSlots: 4, checkpoints: 4, barriers: false })], "Add a race track");
  await propose(
    A.page,
    [
      { op: "rules.set", field: "mode", value: "race" },
      { op: "rules.set", field: "winCondition", value: { kind: "firstToFinish" } },
      { op: "rules.set", field: "laps", value: 2 },
      { op: "rules.set", field: "flightAllowed", value: false },
    ],
    "Race rules",
  );
  await expect.poll(async () => (await play(A.page)).checkpoints.length, { timeout: 20_000 }).toBe(4);
  await A.page.evaluate(() => (window as unknown as { __bpDebug: { play: { startRound(o: unknown): boolean } } }).__bpDebug.play.startRound({ countdownSec: 3 }));
  await expect(B.page.getByTestId("countdown")).toBeVisible({ timeout: 10_000 });
  await expect(B.page.locator(".play-countdown__lights .play-light")).toHaveCount(3);
  await expect.poll(async () => (await play(A.page)).round.stage, { timeout: 15_000 }).toBe("active");
  await expect(A.page.getByTestId("objective-rule")).toContainText("Race 2 laps");
  await expect(A.page.getByTestId("objective-progress")).toHaveText("Lap 1 of 2");
  await expect(A.page.getByTestId("next-gate")).toBeVisible();

  // The track is a loop through the gates (it may sit above the terrain in places): walk along it,
  // not straight across the infield.
  const cps = (await play(B.page)).checkpoints.sort((a, b) => a.index - b.index);
  const cx = cps.reduce((s, c) => s + c.position[0], 0) / cps.length;
  const cz = cps.reduce((s, c) => s + c.position[2], 0) / cps.length;
  const ang = (p: number[]) => Math.atan2(p[0]! - cx, p[2]! - cz);
  const rad = (p: number[]) => Math.hypot(p[0]! - cx, p[2]! - cz);
  const wrapA = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
  const travel = Math.sign(wrapA(ang(cps[1]!.position) - ang(cps[0]!.position))) || 1;
  // The banked deck has a ledge at its edges: find the deck's middle along rays from the infield
  // (client physics raycasts against the same colliders the server runs) and walk on it.
  const deck = await A.page.evaluate(({ cx, cz }) => {
    const n = (window as unknown as { __bpDebug: { net: { players: { raycast(o: number[], d: number[], m: number): { distance: number } | null } } } }).__bpDebug.net.players;
    const h = (x: number, z: number) => {
      const hit = n.raycast([x, 120, z], [0, -1, 0], 240);
      return hit ? 120 - hit.distance : -Infinity;
    };
    const base = h(cx, cz);
    const out: { a: number; x: number; z: number }[] = [];
    for (let k = 0; k < 64; k++) {
      const a = (k / 64) * 2 * Math.PI;
      let r0 = -1;
      let r1 = -1;
      for (let r = 2; r < 80; r += 0.5) {
        const on = h(cx + Math.sin(a) * r, cz + Math.cos(a) * r) > base + 0.12;
        if (on && r0 < 0) r0 = r;
        if (on) r1 = r;
        else if (r0 >= 0 && r - r1 > 3) break;
      }
      if (r0 > 0) out.push({ a, x: cx + Math.sin(a) * ((r0 + r1) / 2), z: cz + Math.cos(a) * ((r0 + r1) / 2) });
    }
    return out;
  }, { cx, cz });
  const along = async (page: Page, from: number[], to: number[], dir: number) => {
    const a0 = ang(from);
    let da = wrapA(ang(to) - a0);
    if (Math.sign(da) !== dir) da += dir * 2 * Math.PI;
    const steps = Math.max(1, Math.ceil(Math.abs(da) / 0.2));
    const pts: [number, number][] = [];
    for (let k = 1; k < steps; k++) {
      const a = a0 + (da * k) / steps;
      const d = deck.reduce((b, p) => (Math.abs(wrapA(p.a - a)) < Math.abs(wrapA(b.a - a)) ? p : b), deck[0] ?? { a, x: cx + Math.sin(a) * rad(to), z: cz + Math.cos(a) * rad(to) });
      pts.push([d.x, d.z]);
    }
    pts.push([to[0]!, to[2]!]);
    const r = await walkPath(page, pts, { timeout: 60_000 });
    if (!r.reached) console.log("[race] walk stopped short", JSON.stringify({ r, at: await myPos(page), to }));
  };

  // B runs the wrong way from the start line (skipping gate 1): a calm hint names the right gate.
  const bStart = await myPos(B.page);
  // The hint shows for a few seconds: record every hint B's screen shows while walking.
  await B.page.evaluate(() => {
    const w = window as unknown as { __hints: string[] };
    w.__hints = [];
    new MutationObserver(() => {
      const t = document.querySelector("[data-testid=play-hint]")?.textContent;
      if (t && !w.__hints.includes(t)) w.__hints.push(t);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await along(B.page, bStart, cps[cps.length - 1]!.position, -travel);
  try {
    await expect.poll(() => B.page.evaluate(() => (window as unknown as { __hints: string[] }).__hints.join(" | ")), { timeout: 15_000 }).toMatch(/Wrong gate\. Head for gate 1 first\./);
  } catch (e) {
    const d = await play(B.page);
    console.log("[race diag]", JSON.stringify({ bStart, at: await myPos(B.page), travel, centre: [cx, cz], gates: cps.map((c) => [c.index, c.position]), refusals: d.refusals, hint: d.hint, scores: d.round.scores, next: d.nextGate }));
    throw e;
  }
  // B steps off the track into the infield (parked in a gate, B would block A's run through it).
  await walkTo(B.page, cx, cz, { radius: 3, timeout: 30_000 }).catch(() => undefined);
  await holdInput(B.page, { move: [0, 0] });

  // A runs both laps, gate by gate, following the next-gate marker the client derives.
  let shot = false;
  const raceT0 = Date.now();
  for (let i = 0; i < 12; i++) {
    const d = await play(A.page);
    const me = d.round.scores.find((s) => s.id === aId);
    if (me && me.finishedMs >= 0) break;
    const gate = d.checkpoints.find((c) => c.index === d.nextGate) ?? d.checkpoints[0]!;
    await along(A.page, await myPos(A.page), gate.position, travel);
    try {
      await expect
        .poll(async () => {
          const n = await play(A.page);
          return (n.round.scores.find((s) => s.id === aId)?.finishedMs ?? -1) >= 0 ? -99 : n.nextGate;
        }, { timeout: 8000 })
        .not.toBe(gate.index);
    } catch (e) {
      const n = await play(A.page);
      console.log("[race diag A]", JSON.stringify({ at: await myPos(A.page), gate, deck: deck.length, deckSample: deck.slice(0, 64).map((p) => [Math.round(p.x), Math.round(p.z)]), refusals: n.refusals, stage: n.round.stage, scores: n.round.scores, me: aId }));
      throw e;
    }
    console.log(`[play] race gate ${gate.index} passed at ${Math.round((Date.now() - raceT0) / 100) / 10} s`);
    if (!shot && i === 1) {
      // Shoot from B, parked in the infield: B's camera looks across the infield at A on the loop,
      // so the frame shows the racer, the gates and B's race HUD (A's own follow camera on the
      // banked deck sees mostly deck).
      const bAt = await myPos(B.page);
      const aAt = await myPos(A.page);
      type V = { __bpDebug: { view?: { camera: { zoom(f: number): void; reset(): void }; touch: { look(dx: number, dy: number): void } } } };
      const variant = async (name: string, zoom: number, lookDy: number) => {
        // B turns its back to A with the camera behind B, so the camera looks past B at A.
        await holdInput(B.page, { move: [0, 0], yawDeg: (Math.atan2(aAt[0] - bAt[0], aAt[2] - bAt[2]) * 180) / Math.PI });
        await B.page.waitForTimeout(700);
        await B.page.evaluate(({ zoom, lookDy }) => {
          const v = (window as unknown as V).__bpDebug.view;
          v?.camera.reset();
          v?.camera.zoom(zoom);
          v?.touch.look(0, lookDy);
        }, { zoom, lookDy });
        await B.page.waitForTimeout(1500);
        await B.page.screenshot({ path: path.join("test-results", `race-${name}.png`) });
      };
      await variant("infield-low", 1.4, 20);
      await variant("infield-high", 2.2, 70);
      await B.page.screenshot({ path: path.join(DOCS_SCREENS, "play-race.png") });
      await B.page.evaluate(() => (window as unknown as { __bpDebug: { view?: { camera: { reset(): void } } } }).__bpDebug.view?.camera.reset());
      shot = true;
    }
  }
  await expect.poll(async () => (await play(A.page)).round.scores.find((s) => s.id === aId)?.finishedMs ?? -1, { timeout: 20_000 }).toBeGreaterThan(0);
  await expect.poll(async () => (await play(B.page)).round.scores.find((s) => s.id === aId)?.rank ?? 0).toBe(1);
  if ((await play(A.page)).round.stage === "active") await A.page.evaluate(() => (window as unknown as { __bpDebug: { play: { endRound(): boolean } } }).__bpDebug.play.endRound());
  await expect.poll(async () => (await play(B.page)).round.stage, { timeout: 15_000 }).toBe("results");
  await expect(B.page.getByTestId("results-row").first()).toHaveAttribute("data-user", aId);
  await expect(B.page.getByTestId("results-table")).toContainText(":"); // race time column ("0:41.2")
  await backToLobby();
  void bId;
});

test("smoke: farm, carousel, villager, obstacle course", async ({ browser }) => {
  if (!A) await setup(browser); // when run on its own (-g smoke)
  await holdInput(A.page, null);
  await playMode(A.page); // interactions are Play actions (in Build the prompt is only a hint)
  // Clear the track first so the new things sit on the ground, not on the old deck height.
  if (await A.page.evaluate(() => !!(window as unknown as { __bpDebug: { net: { world: { worldState: { entities: Record<string, unknown> } } } } }).__bpDebug.net.world.worldState.entities["ent_e2e_track"]))
    await propose(A.page, [{ op: "delete", id: "ent_e2e_track", cascade: true }], "Remove the track");
  await A.page.waitForTimeout(1000);
  await propose(
    A.page,
    [
      await prefabNear(A.page, "ent_e2e_farm", "farm", 0, 24),
      await prefabNear(A.page, "ent_e2e_carousel", "carousel", 20, -14),
      await prefabNear(A.page, "ent_e2e_villager", "npc-villager", -8, -12, {}, 0),
      await prefabNear(A.page, "ent_e2e_ocp", "checkpoint-gate", 0, -20, { index: 1 }),
      await prefabNear(A.page, "ent_e2e_ofin", "finish-gate", 0, -32),
    ],
    "Farm, ride, villager and a course",
  );
  // Farm: a crop plot offers "Plant" and the server answers.
  const crops = await withBehaviour(A.page, "crop", "ent_e2e_farm");
  expect(crops.length).toBeGreaterThan(0);
  const cp = await approach(A.page, crops[0]!.id);
  expect(cp.text).toMatch(/^(Plant|Harvest|Check) /);
  await interact(A.page);
  await expect(A.page.getByText(/Planted!|Harvested!|Still growing/)).toBeVisible({ timeout: 10_000 });

  // Villager: talk.
  const vp = await approach(A.page, "ent_e2e_villager");
  expect(vp.text).toMatch(/^Talk to /);
  const sent = (await play(A.page)).stats.interactsSent;
  await interact(A.page);
  await expect.poll(async () => (await play(A.page)).stats.interactsSent).toBe(sent + 1);
  await A.page.waitForTimeout(600);
  expect((await play(A.page)).refusals.filter((r) => r.targetId === "ent_e2e_villager")).toHaveLength(0);

  // Carousel: board a seat, get off again.
  const rides = await withBehaviour(A.page, "ride", "ent_e2e_carousel");
  expect(rides.length).toBeGreaterThan(0);
  const rp = await approach(A.page, rides[0]!.id);
  expect(rp.text).toMatch(/^Board /);
  await interact(A.page);
  await expect.poll(async () => (await play(A.page)).riding?.kind ?? "", { timeout: 10_000 }).toBe("seat");
  await A.page.waitForTimeout(1500);
  await interact(A.page);
  await expect.poll(async () => (await play(A.page)).riding, { timeout: 10_000 }).toBeNull();

  // Obstacle course: checkpoint then finish (round, firstToFinish). Run after the race, this also
  // checks that the deleted track's gates no longer count (the server must forget their checkpoint
  // registrations when the track goes; a stale finish line makes this finish "wrongOrder").
  await propose(
    A.page,
    [
      { op: "rules.set", field: "mode", value: "obstacleCourse" },
      { op: "rules.set", field: "laps", value: 1 },
    ],
    "Obstacle course rules",
  );
  await A.page.evaluate(() => (window as unknown as { __bpDebug: { play: { startRound(o: unknown): boolean } } }).__bpDebug.play.startRound({ countdownSec: 1 }));
  await expect.poll(async () => (await play(A.page)).round.stage, { timeout: 15_000 }).toBe("active");
  await expect(A.page.getByTestId("objective-rule")).toContainText("Reach the finish");
  const gates = (await play(A.page)).checkpoints.sort((a, b) => a.index - b.index);
  expect(gates.length).toBeGreaterThanOrEqual(1);
  for (const g of [...gates.filter((x) => !x.finish), ...gates.filter((x) => x.finish)]) {
    const r = await walkPath(A.page, [[g.position[0], g.position[2]]], { radius: 0.7, timeout: 60_000 });
    if (!r.reached) console.log("[smoke] walk stopped short", JSON.stringify({ g, at: await myPos(A.page) }));
  }
  try {
    await expect.poll(async () => (await play(A.page)).round.scores.find((s) => s.id === aId)?.finishedMs ?? -1, { timeout: 20_000 }).toBeGreaterThan(0);
  } catch (e) {
    const d = await play(A.page);
    console.log("[smoke diag]", JSON.stringify({ at: await myPos(A.page), gates, refusals: d.refusals, round: { stage: d.round.stage, mode: d.round.mode, scores: d.round.scores }, next: d.nextGate }));
    throw e;
  }
});

test("phone: touch controls, objective and prompt fit a 390 px screen", async ({ browser }) => {
  if (!A) await setup(browser);
  const link = await createInvite(A.page, "Play");
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => localStorage.setItem("bp.settings.v1", JSON.stringify({ controlsSeen: true })));
  const page = await ctx.newPage();
  phone = { page, close: () => ctx.close() };
  const u = new URL(link);
  await page.goto(`${u.pathname}${u.hash}`);
  await expect(page.getByTestId("join-card")).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("join-name").fill("Phoebe");
  await page.locator(".colour-grid [role=radio]").nth(2).click();
  await page.getByTestId("join-submit").click();
  await page.waitForURL(/\/w\/[^/?#]+/, { timeout: 60_000 });
  await waitLive(page);
  // A fresh obstacle round: the phone sees the objective and the touch controls.
  await backToLobby();
  await A.page.evaluate(() => (window as unknown as { __bpDebug: { play: { startRound(o: unknown): boolean } } }).__bpDebug.play.startRound({ countdownSec: 1 }));
  await expect.poll(async () => (await play(page)).round.stage, { timeout: 20_000 }).toBe("active");
  await expect(page.getByTestId("objective")).toBeVisible();
  await expect(page.locator(".touch__btn").first()).toBeVisible();
  // Nothing in the play HUD overflows the screen.
  const overflow = await page.evaluate(() => [...document.querySelectorAll(".play-layer *")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1);
  }).length);
  expect(overflow).toBe(0);
  // Step off the shared spawn point so name tags do not stack in the shot.
  await holdInput(page, { move: [0.6, 1] });
  await page.waitForTimeout(1500);
  await holdInput(page, { move: [0, 0] });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(DOCS_SCREENS, "phone-play.png") });
  await backToLobby();
});

test("frozen lake: snow freezes it, ice slides further than grass, thaw restores water", async ({ browser }) => {
  if (!A) await setup(browser);
  // Lakes live on the generated island: A starts a fresh island world for this one (the others leave).
  await phone?.close();
  phone = null;
  await B.page.goto("/");
  await createWorld(A, 1);
  // Find water near the island centre from the client physics (the same terrain the server runs).
  const lake = await A.page.evaluate(() => {
    const n = (window as unknown as { __bpDebug: { net: { players: { physics: { liquidLevelAt(x: number, z: number): number | null } | null; debugState(): { position: number[] } } } } }).__bpDebug.net;
    const ph = n.players.physics!;
    const p = n.players.debugState().position;
    let best: [number, number] | null = null;
    let bd = Infinity;
    for (let r = 4; r <= 160; r += 4)
      for (let a = 0; a < 360; a += 10) {
        const x = p[0]! + Math.sin((a * Math.PI) / 180) * r;
        const z = p[2]! + Math.cos((a * Math.PI) / 180) * r;
        const l = ph.liquidLevelAt(x, z);
        // Inland water only (a lake surrounded by land on the far side).
        if (l !== null && ph.liquidLevelAt(x + Math.sin((a * Math.PI) / 180) * 30, z + Math.cos((a * Math.PI) / 180) * 30) === null && r < bd) {
          bd = r;
          best = [x + Math.sin((a * Math.PI) / 180) * 6, z + Math.cos((a * Math.PI) / 180) * 6];
        }
      }
    return best;
  });
  test.skip(!lake, "this island has no lake near the spawn");
  // Coasting distance after letting go, on grass first.
  const coast = async () => {
    const p0 = await myPos(A.page);
    await holdInput(A.page, { move: [0, 0] });
    await A.page.waitForTimeout(1200);
    const p1 = await myPos(A.page);
    return Math.hypot(p1[0] - p0[0], p1[2] - p0[2]);
  };
  const here = await myPos(A.page);
  await walkTo(A.page, here[0] + 6, here[2], { radius: 0.5 });
  await holdInput(A.page, { move: [0, 1], sprint: true, yawDeg: -90 });
  await A.page.waitForTimeout(1200);
  const grass = await coast();

  await A.page.evaluate(() => (window as unknown as { __bpDebug: { net: { setWeather(k: string, i: number): Promise<unknown> } } }).__bpDebug.net.setWeather("snow", 0.8));
  await expect.poll(async () => (await play(A.page)).env?.lakeFrozen ?? false, { timeout: 20_000 }).toBe(true);
  // Run onto the ice and let go.
  await A.page.evaluate((l) => {
    const ap = (window as unknown as { __bpDebug: { play: { autopilot: { goal: [number, number] | null; hold: unknown; radius: number; sprint: boolean } } } }).__bpDebug.play.autopilot;
    ap.hold = null;
    ap.sprint = true;
    ap.radius = 0.5;
    ap.goal = l;
  }, lake!);
  await expect
    .poll(() => A.page.evaluate(() => (window as unknown as { __bpDebug: { net: { players: { predictedState: { surface: string } | null } } } }).__bpDebug.net.players.predictedState?.surface ?? ""), { timeout: 60_000 })
    .toBe("ice");
  await A.page.waitForTimeout(700);
  const ice = await coast();
  console.log(`[play] coast after release: grass ${grass.toFixed(2)} m, ice ${ice.toFixed(2)} m`);
  expect(ice).toBeGreaterThan(grass * 1.5);
  await A.page.getByTestId("mode-switch").getByText("Play", { exact: true }).click();
  await A.page.waitForTimeout(600);
  await A.page.screenshot({ path: path.join(DOCS_SCREENS, "frozen-lake.png") });

  await A.page.evaluate(() => (window as unknown as { __bpDebug: { net: { setWeather(k: string, i: number): Promise<unknown> } } }).__bpDebug.net.setWeather("clear", 0));
  await expect.poll(async () => (await play(A.page)).env?.lakeFrozen ?? true, { timeout: 20_000 }).toBe(false);
  await expect
    .poll(() => A.page.evaluate(() => (window as unknown as { __bpDebug: { net: { players: { predictedState: { surface: string } | null } } } }).__bpDebug.net.players.predictedState?.surface ?? ""), { timeout: 20_000 })
    .not.toBe("ice");
  // Walk back to dry land.
  await walkTo(A.page, here[0], here[2], { radius: 1.5, timeout: 90_000 }).catch(() => undefined);
});

