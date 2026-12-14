/**
 * Build / Play in real browsers against the real server: worlds are built with real proposals
 * (procgen prefabs carrying built-in behaviours, `rules.set`), players move with real input frames
 * (the gameplay client's autopilot drives the same path the keyboard does) and act with
 * `player.interact`. Every wait is on replicated server state, never on wall-clock guesses.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { type Browser, type BrowserContext, expect, test } from "@playwright/test";
import { DOCS_SCREENS, type Friend, closeAll, createInvite, joinViaInvite, myUserId, newFriend, waitLive } from "./net-helpers";
import { approach, createWorld, audio, centreOf, dynRow, holdInput, interact, myPos, play, playMode, prefabNear, propose, sound, walkTo, withBehaviour } from "./play-helpers";

test.describe.configure({ mode: "serial" });

let A: Friend;
let B: Friend;
let C: Friend | null = null;
let worldUrl = "";
let aId = "";
let bId = "";
const CHESTS = ["ent_e2e_chest_0", "ent_e2e_chest_1", "ent_e2e_chest_2", "ent_e2e_chest_3", "ent_e2e_chest_4"];
const DRAGON = "ent_e2e_dragon";

async function setup(browser: Browser): Promise<void> {
  A = await newFriend(browser, "Asha");
  B = await newFriend(browser, "Bo");
  for (const f of [A, B]) {
    f.page.on("framenavigated", (fr) => fr === f.page.mainFrame() && console.log(`[${f.name}] navigated ${fr.url()}`));
    f.page.on("console", (m) => m.type() === "error" && console.log(`[${f.name} console] ${m.text().slice(0, 300)}`));
  }
}

test.afterAll(async () => {
  await closeAll([A, B, C]);
});

/** Screenshots side by side (rider | observer) on a blank page (the app's CSP refuses data: fetches). */
async function compositeRow(ctx: BrowserContext, pngs: Buffer[], out: string): Promise<void> {
  const page = await ctx.newPage();
  const b64 = await page.evaluate(async (imgs) => {
    const bmps = await Promise.all(imgs.map(async (s) => createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob())));
    const w = bmps[0]!.width;
    const h = bmps[0]!.height;
    const gap = 6;
    const c = new OffscreenCanvas(w * bmps.length + gap * (bmps.length - 1), h);
    const g = c.getContext("2d")!;
    g.fillStyle = "#16110d";
    g.fillRect(0, 0, c.width, c.height);
    bmps.forEach((b, i) => g.drawImage(b, i * (w + gap), 0, w, h));
    const buf = new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  }, pngs.map((p) => p.toString("base64")));
  await page.close();
  writeFileSync(out, Buffer.from(b64, "base64"));
}

async function score(f: Friend, userId: string): Promise<number> {
  return (await play(f.page)).round.scores.find((s) => s.id === userId)?.score ?? 0;
}

test("setup: owner builds a treasure hunt and a dragon; a builder joins", async ({ browser }) => {
  await setup(browser);
  await createWorld(A, 0);
  worldUrl = A.page.url();
  aId = await myUserId(A.page);
  const link = await createInvite(A.page, "Build");
  await joinViaInvite(B, link, 3);
  bId = await myUserId(B.page);
  await expect.poll(() => A.page.evaluate(() => !!(window as unknown as { __bpDebug: { play?: unknown } }).__bpDebug.play)).toBe(true);

  const adds = [];
  for (let i = 0; i < CHESTS.length; i++) adds.push(await prefabNear(A.page, CHESTS[i]!, "treasure-chest", i * 3.5 - 7, 9, {}, 180));
  adds.push(await prefabNear(A.page, DRAGON, "dragon", 14, -2, {}, -90));
  await propose(A.page, adds, "Add chests and a dragon");
  await propose(
    A.page,
    [
      { op: "rules.set", field: "mode", value: "treasureHunt" },
      { op: "rules.set", field: "winCondition", value: { kind: "firstToScore", score: 500 } },
      { op: "rules.set", field: "collectibles", value: "personal" },
    ],
    "Treasure hunt rules",
  );
  // Both clients mirror the built-in behaviours as interactables.
  for (const f of [A, B]) await expect.poll(async () => (await withBehaviour(f.page, "chest")).length).toBeGreaterThanOrEqual(5);
  await expect(A.page.getByTestId("round-panel")).toContainText("Open 5 chests. First to 5 wins. Everyone has their own");
  await expect(B.page.getByTestId("round-start")).toBeVisible();
});

test("host lock: a non-host cannot start a locked round", async () => {
  await A.page.getByTestId("host-lock").click();
  await expect.poll(async () => (await play(B.page)).round.hostLocked, { timeout: 20_000 }).toBe(true);
  await expect(B.page.getByTestId("round-start")).toHaveCount(0);
  await expect(B.page.getByTestId("round-panel")).toContainText("locked the round");
  // Even a forged request is refused by the server: the round stays in the lobby.
  await B.page.evaluate(() => (window as unknown as { __bpDebug: { net: { conn: { send(t: string, p: unknown): boolean } } } }).__bpDebug.net.conn.send("round.start", { countdownSec: 3 }));
  await B.page.waitForTimeout(1500);
  expect((await play(A.page)).round.stage).toBe("lobby");
  await A.page.getByTestId("host-lock").click();
  await expect.poll(async () => (await play(B.page)).round.hostLocked, { timeout: 20_000 }).toBe(false);
});

test("treasure hunt: countdown, personal chests once each, late joiner, queued rule change, first to five, results", async ({ browser }) => {
  const t0 = Date.now();
  await A.page.getByTestId("round-start").click();
  // Countdown overlay on both screens with the explicit rule; then active.
  await expect(B.page.getByTestId("countdown")).toBeVisible({ timeout: 10_000 });
  await expect(B.page.getByTestId("countdown")).toContainText("Open 5 chests");
  await expect.poll(async () => (await play(A.page)).round.stage, { timeout: 15_000 }).toBe("active");
  console.log(`[play] start click -> active ${Date.now() - t0} ms`);
  await expect(A.page.getByTestId("objective-rule")).toContainText("Open 5 chests");
  await expect(A.page.getByTestId("objective-progress")).toHaveText("0 / 5");

  // A opens the first chest: score, progress, chest gone for A only.
  const p0 = await approach(A.page, CHESTS[0]!);
  expect(p0.text).toBe("Open the chest");
  const ti = Date.now();
  await interact(A.page);
  await expect.poll(() => score(A, aId), { timeout: 10_000 }).toBe(100);
  console.log(`[play] chest interact -> score ${Date.now() - ti} ms`);
  await expect(A.page.getByTestId("objective-progress")).toHaveText("1 / 5");
  await expect.poll(async () => (await play(A.page)).dynamics["hidden"] ?? null, { timeout: 5000 }).not.toBeNull();
  // Opening the same chest again does nothing (forged request: no score).
  await A.page.evaluate((id) => (window as unknown as { __bpDebug: { play: { sendInteract(i: string, a: string): boolean } } }).__bpDebug.play.sendInteract(id, "open"), CHESTS[0]!);
  await A.page.waitForTimeout(800);
  expect(await score(A, aId)).toBe(100);

  // B opens the same chest (personal: everyone has their own).
  await approach(B.page, CHESTS[0]!);
  await interact(B.page);
  await expect.poll(() => score(B, bId), { timeout: 10_000 }).toBe(100);
  await expect(A.page.getByTestId("mini-scoreboard")).toBeVisible();

  // Late joiner (player invite) sees the stage and the scores.
  C = await newFriend(browser, "Cy");
  const link = await createInvite(A.page, "Play");
  await joinViaInvite(C, link, 5);
  await expect.poll(async () => (await play(C!.page)).round.stage, { timeout: 20_000 }).toBe("active");
  await expect.poll(async () => (await play(C!.page)).round.scores.find((s) => s.id === aId)?.score ?? 0).toBe(100);
  await expect(C.page.getByTestId("mini-scoreboard")).toBeVisible();

  // A builder changes a rule mid-round: queued, not applied ("applies next round").
  await propose(B.page, [{ op: "rules.set", field: "winCondition", value: { kind: "firstToScore", score: 300 } }], "Win at 3");
  await expect(A.page.getByTestId("queued-notice")).toContainText("next round", { timeout: 20_000 });
  await expect(A.page.getByTestId("round-restart")).toBeVisible();

  // A opens chests 1..3 (screenshot mid-hunt), still needs five (the queued rule is not live).
  for (const id of CHESTS.slice(1, 4)) {
    const before = await score(A, aId);
    for (let attempt = 0; ; attempt++) {
      await approach(A.page, id);
      await interact(A.page);
      try {
        await expect.poll(() => score(A, aId), { timeout: attempt ? 10_000 : 5000 }).toBe(before + 100);
        break;
      } catch (e) {
        // One retry, like a player pressing E again; log why the first press did not count.
        const d = await play(A.page);
        console.log("[play diag] chest press not counted", JSON.stringify({ id, pos: await myPos(A.page), prompt: d.prompt, refusals: d.refusals.slice(-3), stats: d.stats }));
        if (attempt) throw e;
      }
    }
    if (id === CHESTS[2]) await A.page.screenshot({ path: path.join(DOCS_SCREENS, "play-treasure-hunt.png") });
  }
  expect((await play(A.page)).round.stage).toBe("active");
  await expect(A.page.getByTestId("objective-progress")).toHaveText("4 / 5");
  await approach(A.page, CHESTS[4]!);
  await interact(A.page);
  for (const f of [A, B, C]) await expect.poll(async () => (await play(f!.page)).round.stage, { timeout: 15_000 }).toBe("results");
  await expect(A.page.getByTestId("results-headline")).toHaveText("You win");
  await expect(B.page.getByTestId("results-headline")).toHaveText("So close. Asha got there first.");
  const rows = B.page.getByTestId("results-row");
  await expect(rows.first()).toHaveAttribute("data-user", aId);
  await expect(rows.first()).toHaveAttribute("data-rank", "1");
  await expect(rows.nth(1)).toHaveAttribute("data-user", bId);
  await B.page.waitForTimeout(400);
  await B.page.screenshot({ path: path.join(DOCS_SCREENS, "play-results.png") });
  // Results are readable as text (not colour only).
  await expect(rows.first()).toHaveAttribute("aria-label", /1st, Asha, 500 points/);
});

test("rematch, end round, return to build", async () => {
  await A.page.getByTestId("rematch").click();
  await expect.poll(async () => (await play(B.page)).round.stage, { timeout: 15_000 }).toMatch(/countdown|active/);
  await expect.poll(async () => (await play(B.page)).round.stage, { timeout: 15_000 }).toBe("active");
  // The queued rule now applies: first to three.
  await expect(A.page.getByTestId("objective-rule")).toContainText("Open 3 chests");
  // Chests are back for everyone in the new round.
  await expect.poll(async () => (await play(A.page)).round.scores.find((s) => s.id === aId)?.score ?? 0).toBe(0);
  await A.page.getByTestId("round-end").click();
  await expect.poll(async () => (await play(B.page)).round.stage, { timeout: 15_000 }).toBe("results");
  await A.page.getByTestId("return-to-build").click();
  await expect.poll(async () => (await play(B.page)).round.stage, { timeout: 15_000 }).toBe("lobby");
  await expect(A.page.getByText("Round over. The world is back as you built it.")).toBeVisible();
  await expect(A.page.getByTestId("results")).toHaveCount(0);
});

test("dragon: A rides and flies, B sees it, B is refused, A dismounts; a rider's exit releases it", async () => {
  // The late joiner is done: fewer software-GL pages sharing the CPU.
  await C?.ctx.close();
  C = null;
  // Back in Build after the round: riding is a Play action (in Build the prompt is only a hint).
  for (const f of [A, B]) await playMode(f.page);
  await approach(A.page, DRAGON);
  await expect(A.page.getByTestId("interact-text")).toHaveText("Ride the dragon");
  await interact(A.page);
  await expect.poll(async () => (await dynRow(B.page, DRAGON))?.riderUserId ?? "", { timeout: 10_000 }).toBe(aId);
  await expect.poll(async () => (await play(A.page)).riding?.kind ?? "", { timeout: 10_000 }).toBe("flyer");
  await expect(A.page.getByTestId("mount-bar")).toBeVisible();

  // B walks up: the prompt says who is riding; asking anyway is a gentle refusal.
  const pb = await approach(B.page, DRAGON);
  expect(pb.disabled).toBe(true);
  expect(pb.text).toBe("Asha is riding");
  await B.page.evaluate((id) => (window as unknown as { __bpDebug: { play: { sendInteract(i: string, a: string): boolean } } }).__bpDebug.play.sendInteract(id, "mount"), DRAGON);
  await expect(B.page.getByText("Asha is riding. Wait for a turn.")).toBeVisible({ timeout: 10_000 });
  await holdInput(B.page, { move: [0, 0] });

  // A takes off and climbs (real inputs: Space + forward).
  const takeoff = (await dynRow(B.page, DRAGON))!;
  const y0 = takeoff.y;
  // Circle while climbing so the flight stays over the island (full steer, Space held).
  await holdInput(A.page, { jump: true, move: [1, 0] });
  await expect.poll(async () => (await dynRow(B.page, DRAGON))!.y - y0, { timeout: 20_000 }).toBeGreaterThan(4);
  await holdInput(A.page, { move: [1, 0] });
  // B renders A on the dragon (A's remote avatar near the replicated dragon).
  const remoteA = await B.page.evaluate((uid) => (window as unknown as { __bpDebug: { net: { players: { remotes(t: number): { userId?: string; id: string; position: number[] }[] } } } }).__bpDebug.net.players.remotes(performance.now()).find((r) => r.id === uid || r.userId === uid)?.position ?? null, aId);
  const d = (await dynRow(B.page, DRAGON))!;
  if (remoteA) expect(Math.hypot(remoteA[0]! - d.x, remoteA[2]! - d.z)).toBeLessThan(4);
  // Screenshot: the rider's view (A, Play mode, camera pulled back) beside an observer's (B, camera
  // turned towards the dragon and tilted up to it).
  // Close enough that the dragon fills the middle of the rider's frame (the flyer camera sits far back).
  await A.page.evaluate(() => (window as unknown as { __bpDebug: { view?: { camera: { zoom(f: number): void } } } }).__bpDebug.view?.camera.zoom(0.75));
  // Hover (H held: brake and hold position) so the dragon stays where B's camera is aimed.
  await holdInput(A.page, { move: [0, 0] });
  await A.page.keyboard.down("h");
  await A.page.waitForTimeout(1500);
  const aim = (await dynRow(B.page, DRAGON))!;
  const bAt = await myPos(B.page);
  const up = (Math.atan2(aim.y - (bAt[1] + 1.5), Math.hypot(aim.x - bAt[0], aim.z - bAt[2])) * 180) / Math.PI;
  await B.page.evaluate(
    ({ p, up }) => {
      const v = (window as unknown as { __bpDebug: { view?: { camera: { frame(p: number[]): void; zoom(f: number): void }; touch: { look(dx: number, dy: number): void } } } }).__bpDebug.view;
      v?.camera.frame(p);
      // Camera right behind B's head (minimum arm), so B's own body does not hide the dragon...
      v?.camera.zoom(0.2);
      // ...looking up at it: default pitch is 16 degrees down, the camera can look up to 25 degrees.
      v?.touch.look(0, -(16 + Math.min(25, Math.max(5, up))) / 0.22);
    },
    { p: [aim.x, aim.y, aim.z], up },
  );
  await A.page.waitForTimeout(1200);
  const shots = [await A.page.screenshot(), await B.page.screenshot()];
  await A.page.keyboard.up("h");
  // B steps out to the home page while A lands (frees the shared software-GL CPU so A's input
  // stream stays continuous: see the report on idle input fill). Route exit closes B's audio.
  await B.page.getByTestId("world-canvas").click({ position: { x: 30, y: 200 } });
  await expect.poll(async () => (await audio(B.page)).contexts ?? 0).toBe(1);
  // (A full page load drops everything; the in-app route-exit audio teardown is checked in durability.spec.)
  await B.page.goto("/");
  // Land back where it took off (dry ground): steer home with the throttle back and the dive key held.
  const landed = await A.page.evaluate(
    ({ home, id }) =>
      new Promise<boolean>((resolve) => {
        const d = (window as unknown as { __bpDebug: { play: { autopilot: { goal: unknown; hold: unknown }; debug(): { mount: { grounded: boolean; position: number[] } | null } }; net: { conn: { room: { state: { dynamic: { get(k: string): { qy: number; qw: number } | undefined } } } | null } } } }).__bpDebug;
        const t0 = performance.now();
        const t = setInterval(() => {
          const m = d.play.debug().mount;
          const row = d.net.conn.room?.state.dynamic.get(id);
          if (!m || !row || m.grounded || performance.now() - t0 > 60_000) {
            clearInterval(t);
            resolve(!!m?.grounded);
            return;
          }
          const yaw = (2 * Math.atan2(row.qy, row.qw) * 180) / Math.PI;
          const [hx, hz] = home as [number, number];
          const want = (Math.atan2(hx - m.position[0]!, hz - m.position[2]!) * 180) / Math.PI;
          const diff = ((((want - yaw) % 360) + 540) % 360) - 180;
          const far = Math.hypot(hx - m.position[0]!, hz - m.position[2]!) > 6;
          d.play.autopilot.goal = null;
          d.play.autopilot.hold = { flyDown: true, move: [far ? Math.max(-1, Math.min(1, -diff / 30)) : 1, -1] };
        }, 50);
      }),
    { home: [takeoff.x, takeoff.z], id: DRAGON },
  );
  expect(landed, "the dragon landed").toBe(true);
  await holdInput(A.page, { move: [0, 0] });
  await interact(A.page);
  await expect.poll(async () => (await dynRow(A.page, DRAGON))?.riderUserId ?? "x", { timeout: 10_000 }).toBe("");
  await expect.poll(async () => (await play(A.page)).riding, { timeout: 10_000 }).toBeNull();
  await compositeRow(A.ctx, [shots[0]!, shots[1]!], path.join(DOCS_SCREENS, "dragon-ride-two-browsers.png"));

  // B comes back, mounts, then leaves the world (route exit): the dragon is released for everyone.
  await B.page.goto(new URL(worldUrl).pathname);
  await waitLive(B.page);
  // An idle, riderless mount may have no dynamic row at all: no row means nobody is riding it.
  await expect.poll(async () => (await dynRow(B.page, DRAGON))?.riderUserId ?? "", { timeout: 20_000 }).toBe("");
  await playMode(B.page);
  // Walk to where the dragon is now (A landed it near, not on, its authored spot).
  const parked = await dynRow(B.page, DRAGON);
  await approach(B.page, DRAGON, parked ? { centre: [parked.x, parked.y, parked.z] } : {});
  const bSent = await interact(B.page);
  try {
    await expect.poll(async () => (await dynRow(A.page, DRAGON))?.riderUserId ?? "", { timeout: 10_000 }).toBe(bId);
  } catch (e) {
    const d = await play(B.page);
    console.log("[dragon diag]", JSON.stringify({ bSent, parked, prompt: d.prompt, refusals: d.refusals.slice(-4), stats: d.stats, rowB: await dynRow(B.page, DRAGON), rowA: await dynRow(A.page, DRAGON), at: await myPos(B.page) }));
    throw e;
  }
  await B.page.goto("/");
  await expect.poll(async () => (await dynRow(A.page, DRAGON))?.riderUserId ?? "x", { timeout: 30_000 }).toBe("");
  await B.page.goto(new URL(worldUrl).pathname);
  await waitLive(B.page);
});

test("drawbridge: A raises it, B sees it swing up, A lowers it again", async () => {
  // A castle (its gate has the built-in drawbridge behaviour), gate facing A, on level ground: where
  // A stands now depends on where the dragon landed, so pick the flattest nearby spot (footprint and
  // the walk up to the gate) instead of a fixed offset that can land on a hillside.
  const spot = await A.page.evaluate(() => {
    const n = (window as unknown as { __bpDebug: { net: { players: { raycast(o: number[], d: number[], m: number): { distance: number } | null; debugState(): { position: number[] } } } } }).__bpDebug.net.players;
    const me = n.debugState().position;
    const h = (x: number, z: number) => {
      const hit = n.raycast([x, me[1]! + 100, z], [0, -1, 0], 300);
      return hit ? me[1]! + 100 - hit.distance : -999;
    };
    let best = { dx: 0, dz: 42, score: Infinity };
    for (const r of [34, 42, 50])
      for (let a = 0; a < 360; a += 20) {
        const s = Math.sin((a * Math.PI) / 180), c = Math.cos((a * Math.PI) / 180);
        const cx = me[0]! + s * r, cz = me[2]! + c * r;
        const h0 = h(cx, cz);
        if (h0 < -100) continue;
        let worst = Math.abs(h0 - me[1]!) * 0.5;
        for (let gx = -16; gx <= 16; gx += 4) for (let gz = -16; gz <= 16; gz += 4) worst = Math.max(worst, Math.abs(h(cx + gx, cz + gz) - h0));
        // The walk from A to the gate side.
        for (let t = 0.1; t < 0.7; t += 0.1) worst = Math.max(worst, Math.abs(h(me[0]! + s * r * t, me[2]! + c * r * t) - h0) * 0.7);
        if (worst < best.score) best = { dx: s * r, dz: c * r, score: worst };
      }
    return best;
  });
  console.log(`[play] drawbridge castle spot ${JSON.stringify(spot)}`);
  const yaw = (Math.atan2(spot.dx, spot.dz) * 180) / Math.PI + 180;
  await propose(A.page, [await prefabNear(A.page, "ent_e2e_castle", "castle", Math.round(spot.dx * 10) / 10, Math.round(spot.dz * 10) / 10, {}, yaw)], "Add a castle");
  const bridges = await withBehaviour(A.page, "drawbridge", "ent_e2e_castle");
  await playMode(A.page);
  expect(bridges.length).toBeGreaterThan(0);
  const id = bridges[0]!.id;
  const p = await approach(A.page, id, { timeout: 90_000 });
  expect(p.text).toBe("Raise the drawbridge");
  const t0 = Date.now();
  await interact(A.page);
  // The server drives it (rotateTo over 2.5 s): B gets the replicated pose.
  await expect.poll(async () => (await dynRow(B.page, id)) !== null, { timeout: 10_000 }).toBe(true);
  console.log(`[play] drawbridge: interact -> B sees it moving ${Date.now() - t0} ms`);
  // (A's prompt flips to "Lower the drawbridge", or goes away once the deck swings out of reach.)
  await expect.poll(async () => { const pr = (await play(A.page)).prompt; return pr?.id === id ? pr.text : "gone"; }, { timeout: 10_000 }).toMatch(/^(Lower the drawbridge|gone)$/);
  await A.page.waitForTimeout(3000);
  const up = (await dynRow(B.page, id))!;
  const angle = (a: { qx: number; qy: number; qz: number; qw: number }, b: { qx: number; qy: number; qz: number; qw: number }) =>
    (2 * Math.acos(Math.min(1, Math.abs(a.qx * b.qx + a.qy * b.qy + a.qz * b.qz + a.qw * b.qw))) * 180) / Math.PI;
  // The raised deck stands up at its hinge, out of reach of where A pulled it from: the prompt
  // follows the live (swung) bounds like the server's reach check, so A walks up to it again.
  // Walk at the centre of the swung box (the authored centre is now empty air over the moat).
  const raisedCentre = await A.page.evaluate((id) => {
    const pl = (window as unknown as { __bpDebug: { play: { world(): unknown; interactablesFor(s: unknown): { id: string; bounds: unknown }[]; dynamics: { liveBounds(s: unknown, id: string, b: unknown): { min: number[]; max: number[] } } } } }).__bpDebug.play;
    const s = pl.world();
    const it = pl.interactablesFor(s).find((x) => x.id === id);
    if (!it?.bounds) return null;
    const b = pl.dynamics.liveBounds(s, id, it.bounds);
    return [0, 1, 2].map((k) => (b.min[k]! + b.max[k]!) / 2) as [number, number, number];
  }, id);
  const p2 = await approach(A.page, id, { timeout: 60_000, ...(raisedCentre ? { centre: raisedCentre } : {}) });
  expect(p2.text).toBe("Lower the drawbridge");
  const pre = await play(A.page);
  const sent = await interact(A.page);
  // Lowered again: about 80 degrees away from the raised pose (or released back to the authored pose).
  try {
    await expect
      .poll(async () => {
        const r = await dynRow(B.page, id);
        return r ? angle(r, up) : 90;
      }, { timeout: 10_000 })
      .toBeGreaterThan(60);
  } catch (e) {
    const d = await play(A.page);
    console.log("[drawbridge diag]", JSON.stringify({ id, sent, prePrompt: pre.prompt, prompt: d.prompt, refusals: d.refusals.slice(-4), stats: d.stats, rowA: await dynRow(A.page, id), rowB: await dynRow(B.page, id), up, at: await myPos(A.page) }));
    throw e;
  }
  await expect.poll(async () => (await play(A.page)).prompt?.text ?? "", { timeout: 10_000 }).toBe("Raise the drawbridge");
  await holdInput(A.page, null);
});

test("audio: graph only after a gesture, cues reach it, mute silences it", async () => {
  // Before any gesture on this page load there is no AudioContext (autoplay policy).
  await A.page.reload();
  await waitLive(A.page);
  expect((await sound(A.page)).ready).toBe(false);
  await A.page.getByTestId("world-canvas").click({ position: { x: 30, y: 200 } });
  await expect.poll(async () => (await sound(A.page)).ready).toBe(true);
  expect((await audio(A.page)).contexts).toBe(1);
  // Footsteps fire while walking (surface-dependent recipe), positional cues from the room too.
  const steps0 = (await sound(A.page)).played["step"] ?? 0;
  const p = await myPos(A.page);
  // A few metres towards the island's middle (open ground; the spawn can be near the shore).
  const l = Math.hypot(p[0], p[2]) || 1;
  await walkTo(A.page, p[0] - (p[0] / l) * 7, p[2] - (p[2] / l) * 7, { radius: 1 });
  await expect.poll(async () => (await sound(A.page)).played["step"] ?? 0, { timeout: 15_000 }).toBeGreaterThan(steps0);
  // Something audible reached the master bus.
  await A.page.evaluate(() => (window as unknown as { __bpDebug: { sound: { engine: { play(n: string): boolean } } } }).__bpDebug.sound.engine.play("fanfare"));
  await expect.poll(async () => (await sound(A.page)).level, { timeout: 5000 }).toBeGreaterThan(0.001);
  // Mute: master gain to zero.
  // The top bar has the sound button in Build; in Play it is in the Build Party menu.
  const toggleSound = async (name: string) => {
    const btn = A.page.getByRole("button", { name, exact: true });
    if (await btn.isVisible()) return btn.click();
    await A.page.getByRole("button", { name: "Build Party menu" }).click();
    await A.page.getByTestId("menu").getByRole("menuitem", { name, exact: true }).click();
  };
  await toggleSound("Mute sound");
  await expect.poll(async () => (await sound(A.page)).masterGain ?? 1, { timeout: 5000 }).toBeLessThan(0.01);
  await toggleSound("Unmute sound");
  await expect.poll(async () => (await sound(A.page)).masterGain ?? 0, { timeout: 5000 }).toBeGreaterThan(0.1);
});

void centreOf;
void approach;
