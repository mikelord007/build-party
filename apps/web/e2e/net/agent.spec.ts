/**
 * Agent co-creation against the real server (fixture planner: deterministic rules, labelled FIXTURE).
 * Real browsers, real jobs API, real room messages. Runs serially: each step builds on the last.
 */
import path from "node:path";
import { type Browser, type Page, expect, test } from "@playwright/test";
import { type Vec3, debug, focusCanvas, hold } from "../helpers";
import { DOCS_SCREENS, type Friend, clickEntity, closeAll, composite2x2, createEmptyWorld, createInvite, dbHead, entity, joinViaInvite, myUserId, newFriend, seedTowers, waitLive } from "./net-helpers";

test.describe.configure({ mode: "serial" });

let A: Friend;
let B: Friend;
let worldId = "";
let aId = "";
let bId = "";
let failedDragon = "";
let castleJob = "";
const prompts = new Map<string, string[]>(); // userId -> prompts typed
const T_GOLD = "ent_e2e_agent_gold";
const T_TEAL = "ent_e2e_agent_teal";

async function myJobIds(page: Page): Promise<string[]> {
  return page.evaluate(() => ((window as any).__bpDebug.agent?.myJobs() ?? []).map((j: { jobId: string }) => j.jobId));
}

async function shownLabels(page: Page, jobId: string): Promise<string[]> {
  return page.evaluate((j) => (window as any).__bpDebug.agent.debugJob(j)?.shown ?? [], jobId);
}

async function openAgentTab(page: Page): Promise<void> {
  const tab = page.getByTestId("tab-agent");
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
  if (!(await page.getByTestId("transcript").isVisible())) await tab.click();
  await expect(page.getByTestId("transcript")).toBeVisible();
}

/** Type a prompt in the real prompt bar, press Enter, return the new job id. */
async function prompt(page: Page, userId: string, text: string, opts: { expectJob?: boolean } = {}): Promise<string> {
  const before = new Set(await myJobIds(page));
  await openAgentTab(page);
  await page.getByTestId("prompt-field").fill(text);
  await page.getByTestId("prompt-field").press("Enter");
  prompts.set(userId, [...(prompts.get(userId) ?? []), text]);
  if (opts.expectJob === false) return "";
  let id = "";
  await expect
    .poll(async () => {
      id = (await myJobIds(page)).find((j) => !before.has(j)) ?? "";
      return id;
    }, { timeout: 20_000 })
    .not.toBe("");
  return id;
}

async function jobApi(page: Page, jobId: string): Promise<Record<string, any>> {
  // {} until the server knows the job (the UI shows it optimistically before the POST returns).
  return ((await (await page.request.get(`/api/worlds/${worldId}/jobs/${jobId}`)).json()).job ?? {}) as Record<string, any>;
}

async function waitStatus(page: Page, jobId: string, status: string | RegExp, timeout = 120_000): Promise<void> {
  // Stop early on an unexpected terminal status (with its reason) instead of waiting it out.
  const want = typeof status === "string" ? new RegExp(`^${status}$`) : status;
  let last: { status?: string; error?: unknown } = {};
  await expect
    .poll(
      async () => {
        last = await jobApi(page, jobId);
        if (last.status && want.test(last.status)) return "ok";
        if (last.status && /^(applied|failed|cancelled)$/.test(last.status)) return `ended ${last.status}: ${JSON.stringify(last.error ?? null)}`;
        return "waiting";
      },
      { timeout },
    )
    .not.toBe("waiting");
  expect(want.test(last.status ?? ""), `job ${jobId} ended ${last.status}: ${JSON.stringify(last.error ?? null)}`).toBe(true);
}

function card(page: Page, jobId: string) {
  return page.locator(`[data-testid=agent-job-card][data-job-id="${jobId}"]`).first();
}

async function entitiesOfJob(page: Page, jobId: string): Promise<{ id: string; position: Vec3; pending: boolean; colour: string }[]> {
  return page.evaluate((j) => {
    const ents = (window as any).__bpDebug.net.world.worldState.entities as Record<string, any>;
    return Object.values(ents)
      .filter((e) => e.author?.jobId === j)
      .map((e) => ({ id: e.id, position: e.transform.position, pending: !!e.pending, colour: e.material?.baseColour ?? "" }));
  }, jobId);
}

/** Every label this client showed for a job came from the server's events (or the fixed status words). */
async function expectRealLabels(page: Page, jobId: string): Promise<void> {
  const shown = await shownLabels(page, jobId);
  const ev = (await (await page.request.get(`/api/worlds/${worldId}/jobs/${jobId}/events?after=0`)).json()).events as { kind: string; payload: Record<string, any> }[];
  const allowed = new Set<string>();
  for (const e of ev) {
    for (const s of (e.payload["steps"] as { label: string }[] | undefined) ?? []) allowed.add(s.label);
    if (typeof e.payload["label"] === "string") allowed.add(e.payload["label"]);
  }
  for (const s of (await jobApi(page, jobId)).steps ?? []) allowed.add(s.label);
  // Live `work` labels are transient on the server (negative ids, streamed over SSE, not kept in the
  // events API): accept those only if this client actually received them as such an event.
  const live = (await page.evaluate((j) => (window as any).__bpDebug.agent.debugJob(j)?.events ?? [], jobId)) as { id: number; kind: string; payload: Record<string, any> }[];
  for (const e of live) if (e.id <= 0 && e.kind === "work" && typeof e.payload["label"] === "string") allowed.add(e.payload["label"]);
  const vocabulary = /^(Stopping…|Waiting for your answer|Waiting to start|Thinking|Your agent is thinking…|Building|Checking it fits|Ready to review|Adding to the world|Added.*|Didn't finish|Cancelled|Someone changed that place first|\d+ of \d+ steps done)$/;
  expect(shown.length, "the card showed at least one label").toBeGreaterThan(0);
  for (const l of shown) expect(allowed.has(l) || vocabulary.test(l), `label "${l}" came from a real event`).toBe(true);
}

async function setup(browser: Browser): Promise<void> {
  A = await newFriend(browser, "Asha", { viewport: { width: 1280, height: 800 } });
  B = await newFriend(browser, "Bo");
  worldId = await createEmptyWorld(A, 0);
  aId = await myUserId(A.page);
  // Two towers well behind the avatar, clear of where the castle will go (in front, on screen).
  const yaw = (((await debug(A.page)).pose?.yawDeg ?? 0) * Math.PI) / 180;
  const bx = -Math.sin(yaw), bz = -Math.cos(yaw);
  const r1 = (n: number) => Math.round(n * 10) / 10;
  // The edit ack can time out on a busy machine: retry, unless the towers did land after all.
  for (let attempt = 0; ; attempt++) {
    if ((await entity(A.page, T_GOLD)) && (await entity(A.page, T_TEAL))) break;
    try {
      await seedTowers(A.page, [
        { id: T_GOLD, name: "Gold tower", offset: [r1(bx * 30 - bz * 6), r1(bz * 30 + bx * 6)], colour: "#B5452F" },
        { id: T_TEAL, name: "Blue tower", offset: [r1(bx * 30 + bz * 6), r1(bz * 30 - bx * 6)], colour: "#3E6EA8" },
      ]);
      break;
    } catch (err) {
      if (attempt >= 2) throw err;
      await A.page.waitForTimeout(3000);
    }
  }
  const link = await createInvite(A.page, "Build");
  await joinViaInvite(B, link, 2);
  bId = await myUserId(B.page);
}

test.afterAll(async () => {
  await closeAll([A, B]);
});

test("fixture label, a waiting job survives a refresh and fails honestly", async ({ browser }) => {
  test.setTimeout(300_000);
  await setup(browser);
  failedDragon = await prompt(A.page, aId, "Build a dragon next to the castle");
  const c = card(A.page, failedDragon);
  await expect(c).toBeVisible();
  await expect(c.getByTestId("agent-provider")).toHaveAttribute("data-kind", "fixture", { timeout: 90_000 });
  await expect(c.getByTestId("agent-provider")).toContainText(/fixture/i);
  await expect(c.getByTestId("agent-job-label")).toContainText(/Waiting for the castle/i, { timeout: 30_000 });
  // B sees A's work in Progress (shared summary only) while it runs.
  await B.page.getByTestId("tab-progress").click();
  await expect(B.page.locator(`[data-testid=progress-row][data-creator="${aId}"]`).first()).toBeVisible({ timeout: 20_000 });
  await A.page.screenshot({ path: path.join(DOCS_SCREENS, "agent-progress.png") });
  await expectRealLabels(A.page, failedDragon);

  // Refresh mid-job: the card comes back from the server and keeps following the job.
  await A.page.reload();
  await waitLive(A.page);
  await openAgentTab(A.page);
  await expect(card(A.page, failedDragon)).toBeVisible({ timeout: 30_000 });
  await waitStatus(A.page, failedDragon, "failed", 60_000);
  await expect(card(A.page, failedDragon)).toHaveAttribute("data-status", "failed", { timeout: 30_000 });
  await expect(card(A.page, failedDragon).getByTestId("agent-job-error")).toContainText(/no castle here yet/i);
  await expect(card(A.page, failedDragon).getByTestId("job-retry")).toBeVisible();
  expect(await entitiesOfJob(A.page, failedDragon)).toHaveLength(0);
});

test("rate limit is explained, and cancelling mid-job applies nothing", async () => {
  test.setTimeout(240_000);
  const d1 = await prompt(A.page, aId, "Build a dragon next to the castle please");
  await expect(card(A.page, d1).getByTestId("agent-job-label")).toContainText(/Waiting/i, { timeout: 30_000 });
  const d2 = await prompt(A.page, aId, "Put a dragon next to the castle");
  await expect(card(A.page, d2)).toBeVisible();
  await prompt(A.page, aId, "Build one more dragon next to the castle", { expectJob: false });
  await expect(A.page.getByTestId("agent-refusal")).toBeVisible({ timeout: 20_000 });
  await expect(A.page.getByTestId("agent-refusal")).toContainText(/busy|running|at once|at a time|limit/i);
  // Cancel d1 while it waits: it stops and nothing is added.
  await card(A.page, d1).getByTestId("job-cancel").click();
  await waitStatus(A.page, d1, "cancelled", 30_000);
  await expect(card(A.page, d1)).toHaveAttribute("data-status", "cancelled", { timeout: 20_000 });
  // d2 may already have given up waiting (5 s); cancel it only if it is still running.
  await card(A.page, d2).getByTestId("job-cancel").click({ timeout: 3000 }).catch(() => undefined);
  if ((await jobApi(A.page, d2)).status) await waitStatus(A.page, d2, /cancelled|failed/, 30_000);
  expect(await entitiesOfJob(A.page, d1)).toHaveLength(0);
  expect(await entitiesOfJob(B.page, d1)).toHaveLength(0);
});

test("Paint this one gold changes only the selected tower, in both browsers", async () => {
  test.setTimeout(240_000);
  const tealBefore = (await entity(A.page, T_TEAL))!.colour;
  const goldBefore = (await entity(A.page, T_GOLD))!.colour;
  await clickEntity(A.page, T_GOLD);
  const j = await prompt(A.page, aId, "Paint this one gold");
  await waitStatus(A.page, j, "applied", 90_000);
  for (const p of [A.page, B.page]) {
    await expect.poll(async () => (await entity(p, T_GOLD))!.colour, { timeout: 20_000 }).not.toBe(goldBefore);
    expect((await entity(p, T_TEAL))!.colour).toBe(tealBefore);
  }
});

test("clarification answered by clicking a candidate", async () => {
  test.setTimeout(240_000);
  await clickEntity(A.page, T_TEAL);
  const j = await prompt(A.page, aId, "Paint this one");
  await expect(A.page.getByTestId("clarify-card")).toBeVisible({ timeout: 30_000 });
  await expect(A.page.getByTestId("candidate-tag").first()).toBeVisible();
  // Screenshot: the question and the numbered tower it asks about, conversation folded away.
  await A.page.evaluate((id) => {
    const d = (window as any).__bpDebug;
    d.view?.camera?.frame?.(d.net.world.worldState.entities[id].transform.position);
    d.view?.camera?.zoom?.(1.3);
  }, T_TEAL);
  await A.page.keyboard.press("Control+Period");
  await A.page.waitForTimeout(1200);
  await A.page.screenshot({ path: path.join(DOCS_SCREENS, "clarification.png") });
  if (await A.page.getByTestId("prompt-pill").isVisible().catch(() => false)) await A.page.getByTestId("prompt-pill").click();
  await A.page.getByTestId("candidate-tag").first().click();
  await waitStatus(A.page, j, "applied", 90_000);
  const own = await jobApi(A.page, j);
  expect(own.clarification.answer).toMatch(/^The /);
  await expect(A.page.getByTestId("clarify-card")).toHaveCount(0);
});

test("castle at the marked point even after walking away; retry the failed dragon", async () => {
  test.setTimeout(720_000);
  const page = A.page;
  // Nothing selected, camera turned away from the two towers (earlier tests looked at them).
  const towersXZ = await page.evaluate(
    (ids) => ids.map((id) => (window as any).__bpDebug.net.world.worldState.entities[id].transform.position as Vec3).map((p) => [p[0], p[2]] as [number, number]),
    [T_GOLD, T_TEAL],
  );
  await page.evaluate((towers) => {
    const d = (window as any).__bpDebug;
    d.view.select([]);
    d.view.clearTargets();
    d.view.camera.reset();
    const me = d.net.players.debugState().position as Vec3;
    const tx = (towers[0]![0] + towers[1]![0]) / 2, tz = (towers[0]![1] + towers[1]![1]) / 2;
    const dx = me[0] - tx, dz = me[2] - tz, l = Math.hypot(dx, dz) || 1;
    d.view.camera.frame([me[0] + (dx / l) * 40, me[1], me[2] + (dz / l) * 40]);
  }, towersXZ);
  await page.waitForTimeout(1500);
  await focusCanvas(page);
  await page.keyboard.press("Digit2");
  await expect.poll(async () => (await debug(page)).tool).toBe("mark");
  const box = (await page.getByTestId("world-canvas").boundingBox())!;
  // Open ground left of the conversation panel (the transcript covers the lower middle), at
  // least 45 m from both towers so the castle footprint cannot overlap them.
  let marked: Vec3 | undefined;
  // Higher on screen is further from the camera (and so from the towers behind it): try those next.
  const tried: { at: [number, number]; found: Vec3 | null }[] = [];
  for (const [fx, fy] of [[0.13, 0.62], [0.13, 0.5], [0.87, 0.55], [0.13, 0.45], [0.87, 0.45], [0.13, 0.4], [0.87, 0.4], [0.3, 0.38], [0.7, 0.38]] as const) {
    await page.evaluate(() => (window as any).__bpDebug.view.clearTargets());
    await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
    let found: Vec3 | undefined;
    for (let i = 0; i < 20 && !found; i++) {
      await page.waitForTimeout(250);
      found = (await page.evaluate(() => (window as any).__bpDebug.view.targets().filter((t: any) => t.kind === "spot").pop()?.point)) as Vec3 | undefined;
    }
    tried.push({ at: [fx, fy], found: found ?? null });
    if (found && towersXZ.every(([x, z]) => Math.hypot(found![0] - x, found![2] - z) > 45)) {
      marked = found;
      break;
    }
  }
  if (!marked) console.log("[castle diag] no clear spot", JSON.stringify({ towersXZ, tried }));
  expect(marked, "a marked spot clear of the towers").toBeTruthy();
  const spot = marked!;
  await page.keyboard.press("Digit1");
  castleJob = await prompt(page, aId, "Build a castle here");
  // Walk away straight after pressing Enter.
  await focusCanvas(page);
  await hold(page, "KeyS", 1500);
  // Levelling the ground for the castle reshapes terrain, so the server asks for a preview first.
  // (Software GL + the entrance simulation can take minutes on a loaded machine.)
  await waitStatus(page, castleJob, /preview|applied/, 420_000);
  if ((await jobApi(page, castleJob)).status === "preview") {
    await expect(page.getByTestId("ghost-card")).toContainText(/reshapes/);
    await page.getByTestId("preview-apply").click();
  }
  await waitStatus(page, castleJob, "applied", 120_000);
  const job = await jobApi(page, castleJob);
  // The frozen selection the job kept is exactly the one captured at submission.
  expect(job.selection.hit.point).toEqual(spot);
  const captured = (await page.evaluate((j) => (window as any).__bpDebug.agent.debugJob(j).selection, castleJob)) as { hit: { point: Vec3 } };
  expect(captured.hit.point).toEqual(spot);
  const root = job.result.roots[0] as string;
  for (const p of [A.page, B.page]) {
    await expect.poll(async () => (await entity(p, root)) !== null, { timeout: 30_000 }).toBe(true);
    // The castle's footprint covers the marked point (its root origin is not its centre).
    const b = (await p.evaluate((id) => (window as any).__bpDebug.agent.entityBox(id), root)) as { min: Vec3; max: Vec3 };
    const centre = [(b.min[0] + b.max[0]) / 2, (b.min[2] + b.max[2]) / 2];
    const half = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]) / 2;
    // If the server had to nudge it to clear ground it says so (a repair event); allow that nudge.
    const nudged = (await (await page.request.get(`/api/worlds/${worldId}/jobs/${castleJob}/events?after=0`)).json()).events.some((e: any) => e.kind === "repair" && /moved/i.test(String(e.payload?.reason ?? "")));
    expect(Math.hypot(centre[0]! - spot[0], centre[1]! - spot[2]), `castle ${JSON.stringify(b)} vs marked spot ${JSON.stringify(spot)} (nudged: ${nudged})`).toBeLessThan(half + (nudged ? 30 : 2));
  }
  await expect(card(page, castleJob)).toHaveAttribute("data-status", "applied", { timeout: 30_000 });
  await expectRealLabels(page, castleJob);

  // Retry the dragon that failed before there was a castle: now it builds.
  await openAgentTab(page);
  const before = new Set(await myJobIds(page));
  await card(page, failedDragon).getByTestId("job-retry").click();
  let retried = "";
  await expect.poll(async () => (retried = (await myJobIds(page)).find((j) => !before.has(j)) ?? failedDragon), { timeout: 20_000 }).toBeTruthy();
  await waitStatus(page, retried, "applied", 120_000);
  expect((await entitiesOfJob(B.page, retried)).length).toBeGreaterThan(0);
});

test("preview: ghosts you can walk through, then Apply; another preview, then Cancel", async () => {
  test.setTimeout(300_000);
  const page = A.page;
  await openAgentTab(page);
  await page.getByTestId("preview-first").check();
  const j = await prompt(page, aId, "Add 2 treasure chests");
  await waitStatus(page, j, "preview", 90_000);
  await expect(page.getByTestId("ghost-card")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("affected-list")).toBeVisible();
  // Ghosts are in both worlds, flagged pending (rendered as ghosts, no collision).
  for (const p of [A.page, B.page]) await expect.poll(async () => (await entitiesOfJob(p, j)).filter((e) => e.pending).length, { timeout: 30_000 }).toBeGreaterThan(0);
  const ghost = (await entitiesOfJob(page, j))[0]!;
  const rayY = async () =>
    page.evaluate((g) => {
      const n = (window as any).__bpDebug.net;
      const from: [number, number, number] = [g.position[0], g.position[1] + 20, g.position[2]];
      const hit = n.players.raycast(from, [0, -1, 0], 60);
      return hit ? from[1] - hit.distance : null;
    }, ghost);
  const ghostTop = await rayY();
  expect(ghostTop, "the ray passes through the ghost to the ground").not.toBeNull();
  expect(ghostTop!).toBeLessThan(ghost.position[1] + 0.4);
  // Screenshot: fold the conversation away and turn the camera to the ghosts.
  await page.keyboard.press("Control+Period");
  await expect(page.getByTestId("prompt-pill")).toBeVisible();
  // From higher up and further back, so Asha's own avatar does not stand in front of the ghosts.
  await page.evaluate((g) => {
    const v = (window as any).__bpDebug.view;
    v?.camera?.frame?.(g.position);
    v?.camera?.zoom?.(1.6);
    v?.touch?.look?.(0, 110);
  }, ghost);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(DOCS_SCREENS, "ghost-preview.png") });
  await page.getByTestId("prompt-pill").click();
  await page.getByTestId("preview-apply").click();
  await waitStatus(page, j, "applied", 60_000);
  for (const p of [A.page, B.page]) await expect.poll(async () => (await entitiesOfJob(p, j)).every((e) => !e.pending) && (await entitiesOfJob(p, j)).length > 0, { timeout: 30_000 }).toBe(true);

  const k = await prompt(page, aId, "Add 1 treasure chest");
  await waitStatus(page, k, "preview", 90_000);
  await expect(page.getByTestId("ghost-card")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("preview-cancel").click();
  await waitStatus(page, k, "cancelled", 60_000);
  for (const p of [A.page, B.page]) await expect.poll(async () => (await entitiesOfJob(p, k)).length, { timeout: 30_000 }).toBe(0);
  await page.getByTestId("preview-first").uncheck();
});

/** The world is on screen and the room is live (generous deadline: world load is not what is under test). */
async function waitWorldReady(page: Page, timeout: number): Promise<void> {
  await expect(page.getByTestId("hud")).toBeVisible({ timeout });
  await page.waitForFunction(() => !!(window as any).__bpDebug?.view?.debugState().ready, undefined, { timeout });
  await expect(page.getByTestId("loading-screen")).toHaveCount(0, { timeout });
  await page.waitForFunction(() => (window as any).__bpDebug?.net?.debug().status.status === "live", undefined, { timeout });
}

/** joinViaInvite with a patient world load (the invite / redeem steps keep their normal limits). */
async function patientJoin(f: Friend, link: string, slot: number): Promise<void> {
  const u = new URL(link);
  const t0 = Date.now();
  await f.page.goto(`${u.pathname}${u.hash}`);
  await expect(f.page.getByTestId("join-card")).toBeVisible({ timeout: 60_000 });
  await f.page.getByTestId("join-name").fill(f.name);
  await f.page.locator(".colour-grid [role=radio]").nth(slot).click();
  await f.page.getByTestId("join-submit").click();
  await f.page.waitForURL(/\/w\/[^/?#]+/, { timeout: 60_000 });
  await waitWorldReady(f.page, 240_000);
  console.log(`[join] ${f.name}: live after ${Date.now() - t0} ms`);
}

test("four builders at once: private threads never leak, Progress shows who is doing what", async ({ browser }) => {
  test.setTimeout(900_000);
  const C = await newFriend(browser, "Caro");
  const D = await newFriend(browser, "Dev");
  const E = await newFriend(browser, "Eli");
  const friends = [A, B, C, D];
  const seen = new Map<Page, string[]>();
  try {
    // Capture every API JSON body and room frame each page receives from now on (C and D from
    // before they join, so their whole room stream is covered).
    for (const f of friends) {
      const buf: string[] = [];
      seen.set(f.page, buf);
      f.page.on("response", async (r) => {
        if (!r.url().includes("/api/") || !(r.headers()["content-type"] ?? "").includes("json")) return;
        buf.push(await r.text().catch(() => ""));
      });
      f.page.on("websocket", (ws) => ws.on("framereceived", (fr) => buf.push(typeof fr.payload === "string" ? fr.payload : Buffer.from(fr.payload).toString("utf8"))));
    }
    const link = await createInvite(A.page, "Build");
    // Under software GL a third and fourth browser can take minutes to unpack the island while the
    // others render: join patiently, then make sure all four worlds are ready before anything timed.
    await patientJoin(C, link, 4);
    await patientJoin(D, link, 6);
    for (const f of friends) await waitWorldReady(f.page, 240_000);
    const ids = [aId, bId, await myUserId(C.page), await myUserId(D.page)];
    const texts = ["Build a house here for the four of us", "Plant a forest around the castle please", "Caro would love a dragon beside the castle", "Add 3 treasure chests near Dev"];
    const jobs = await Promise.all(friends.map((f, i) => prompt(f.page, ids[i]!, texts[i]!)));
    await A.page.getByTestId("tab-progress").click();
    await expect.poll(async () => new Set(await A.page.locator("[data-testid=progress-row]").evaluateAll((els) => els.map((e) => e.getAttribute("data-creator")))).size, { timeout: 30_000 }).toBeGreaterThanOrEqual(4);
    const shots = await Promise.all(friends.map((f) => f.page.screenshot()));
    await composite2x2(A.ctx, shots, path.join(DOCS_SCREENS, "four-builders.png"));
    for (const [i, j] of jobs.entries()) await waitStatus(friends[i]!.page, j, /applied|failed/, 180_000);
    // The forest kept the castle entrance clear (its own check step passed).
    const forest = await jobApi(B.page, jobs[1]!);
    expect(forest.status).toBe("applied");
    const entranceStep = forest.steps.find((s: any) => /entrance/i.test(s.label));
    expect(entranceStep?.status).toBe("done");
    // If someone else's build (a house, chests, a dragon) blocks the castle approach, the check passes
    // for the forest's own trees only, says so, and the card shows that note as world information.
    const forestEvents = (await (await B.page.request.get(`/api/worlds/${worldId}/jobs/${jobs[1]}/events?after=0`)).json()).events as { kind: string; payload: Record<string, any> }[];
    const check = forestEvents.find((e) => e.kind === "step" && e.payload["stepId"] === entranceStep.key && e.payload["status"] === "done")?.payload["check"];
    await openAgentTab(B.page);
    const notes = card(B.page, jobs[1]!).locator("[data-testid=agent-job-note][data-kind=notThisJob]");
    if (check?.metrics?.unchangedByThisJob) {
      expect(check.metrics).toMatchObject({ scope: "thisJob", unchangedByThisJob: true, worldPass: false });
      expect(forest.result.notes.join(" ")).toMatch(/The castle entrance is blocked by .+, but not by what I just added\./);
      await expect(notes).toHaveCount(1, { timeout: 20_000 });
      await expect(notes).toContainText(/but not by what I just added/);
      expect(await notes.innerText()).not.toMatch(/\b[a-z]+_[0-9a-z]{8,}\b|\(-?\d/);
      await expect(card(B.page, jobs[1]!).getByTestId("agent-step-scoped")).toBeVisible();
      console.log(`[four] forest entrance check passed for this job only: ${await notes.innerText()}`);
    } else {
      await expect(notes).toHaveCount(0);
      console.log("[four] forest entrance check passed for the whole world");
    }

    // Privacy: nobody's prompt text reaches anyone else's page or network.
    // (A prompt that contains another person's earlier prompt would make this check meaningless.)
    for (const [i, u] of ids.entries())
      for (const [k, v] of ids.entries())
        if (i !== k) for (const mine of prompts.get(u) ?? []) for (const theirs of prompts.get(v) ?? []) expect(mine.includes(theirs), `"${mine}" contains "${theirs}"`).toBe(false);
    for (const [i, f] of friends.entries()) {
      const html = await f.page.content();
      const net = seen.get(f.page)!.join("\n");
      for (const [k, uid] of ids.entries()) {
        if (k === i) continue;
        for (const t of prompts.get(uid) ?? []) {
          expect(html.includes(t), `${f.name}'s page shows ${uid}'s prompt`).toBe(false);
          expect(net.includes(t), `${f.name}'s network carried ${uid}'s prompt`).toBe(false);
        }
      }
    }

    // A spectator can't prompt: no agent tab, and the API refuses.
    const watch = await createInvite(A.page, "Watch");
    await patientJoin(E, watch, 7);
    await expect(E.page.getByTestId("tab-agent")).toHaveCount(0);
    const r = await E.page.request.post(`/api/worlds/${worldId}/jobs`, { data: { jobId: "job_e2especnope0000000000", prompt: "Build a castle", selection: null } });
    expect(r.status()).toBe(403);
  } finally {
    await closeAll([C, D, E]);
  }
});

test("Behind the world matches the database head and lists the castle's artifacts", async () => {
  test.setTimeout(180_000);
  const page = A.page;
  await page.getByTestId("tab-progress").click();
  await page.getByRole("button", { name: /Behind the world/ }).click();
  await expect(page.getByTestId("behind-the-world")).toBeVisible();
  await expect.poll(async () => Number(await page.getByTestId("behind-revision").getAttribute("data-revision")), { timeout: 20_000 }).toBe((await dbHead(page)).revision);
  await expect(page.locator(`[data-testid=behind-artifact][data-job-id="${castleJob}"]`).first()).toBeVisible();
  await expect(page.locator(`[data-testid=behind-job][data-job-id="${castleJob}"]`)).toBeVisible();
  await page.locator(`[data-testid=behind-artifact][data-job-id="${castleJob}"]`).first().getByTestId("behind-inspect").click();
  await expect(page.getByTestId("behind-artifact-detail")).toContainText("Asha");
  // Screenshot: the panel on its own (conversation folded away), the inspected castle in view.
  if (!(await page.getByTestId("prompt-pill").isVisible().catch(() => false))) await page.keyboard.press("Control+Period");
  await page.getByTestId("prompt-pill").waitFor({ timeout: 5000 }).catch(() => console.log("[behind] conversation did not fold for the shot"));
  await expect(page.getByTestId("behind-the-world")).toBeVisible();
  await page.getByTestId("behind-artifact-detail").scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(DOCS_SCREENS, "behind-the-world.png") });
});

test("terrain brush raises the ground for everyone, with a region reservation", async () => {
  test.setTimeout(120_000);
  const page = A.page;
  await page.getByRole("button", { name: "Close" }).first().click().catch(() => undefined);
  const edits = (p: Page) => p.evaluate(() => (window as any).__bpDebug.net.world.worldState.terrain.edits.length as number);
  const before = await edits(page);
  const granted = (await page.evaluate(() => (window as any).__bpDebug.net.world.reservations.granted)) as number;
  await page.getByTestId("terrain-brush").click();
  await expect(page.getByTestId("terrain-pop")).toBeVisible();
  await page.getByTestId("terrain-apply").click();
  for (const p of [A.page, B.page]) await expect.poll(() => edits(p), { timeout: 30_000 }).toBe(before + 1);
  await expect.poll(async () => (await page.evaluate(() => (window as any).__bpDebug.net.world.reservations.granted)) as number).toBeGreaterThan(granted);
});
