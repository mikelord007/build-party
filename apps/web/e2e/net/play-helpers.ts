/**
 * Gameplay e2e helpers: worlds are built through the real client edit path (prefab `add` changes
 * and `rules.set` proposals: built-in prefab behaviours, no fixtures); players move with real inputs
 * (the gameplay client's autopilot feeds the same input frames the keyboard does) and interact
 * through `player.interact`. Everything time-dependent waits on replicated server state.
 */
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { opId, waitLive } from "./net-helpers";

export type V3 = [number, number, number];

/** Home -> Start Empty -> pick profile -> live, with a patient create (a loaded CI box can take > 60 s for the first world). */
export async function createWorld(f: { name: string; page: Page }, slot: number): Promise<string> {
  await f.page.goto("/");
  await f.page.getByTestId("start-empty").click();
  await f.page.waitForURL(/\/w\/[^/?#]+/, { timeout: 170_000 });
  // The name / look card shows once per browser; a second world goes straight in.
  const card = f.page.getByTestId("join-card");
  const inWorld = f.page.locator("canvas");
  await expect(card.or(inWorld).first()).toBeVisible({ timeout: 60_000 });
  if (await card.isVisible()) {
    await f.page.getByTestId("join-name").fill(f.name);
    await f.page.locator(".colour-grid [role=radio]").nth(slot).click();
    await f.page.getByTestId("join-submit").click();
  }
  await waitLive(f.page);
  return new URL(f.page.url()).pathname.split("/")[2]!;
}

/**
 * A flat-terrain empty world, created through the real HTTP API from the page (guest session ->
 * POST /api/worlds with `terrain.kind: "flat"`), then opened like any world. Courses laid on flat
 * ground behave the same on every run (the island generator's hills can float a track).
 */
export async function createFlatWorld(f: { name: string; page: Page }, slot: number): Promise<string> {
  await f.page.goto("/");
  const worldId = await f.page.evaluate(async (name) => {
    const j = { "Content-Type": "application/json", Accept: "application/json" };
    const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
    const who = async (): Promise<string | null> => {
      const s = await fetch("/api/session", { credentials: "include", headers: { Accept: "application/json" } });
      if (!s.ok) return null;
      const b = (await s.json()) as { identity?: { userId?: string } };
      return b.identity?.userId ?? "?";
    };
    // The home page may start its own guest session as it boots: make sure the world is created by
    // the session the browser ends up with.
    await sleep(1500);
    for (let i = 0; i < 6; i++) {
      let me = await who();
      if (!me) {
        const g = await fetch("/api/session/guest", { method: "POST", credentials: "include", headers: j, body: JSON.stringify({ displayName: name }) });
        if (!g.ok) {
          await sleep(2000);
          continue;
        }
        me = await who();
      }
      const r = await fetch("/api/worlds", { method: "POST", credentials: "include", headers: j, body: JSON.stringify({ title: "Flat course", startEmpty: true, terrain: { kind: "flat", seed: 7 } }) });
      if (!r.ok) {
        await sleep(3000);
        continue;
      }
      const id = ((await r.json()) as { worldId: string }).worldId;
      await sleep(1000);
      if ((await who()) === me) return id;
    }
    throw new Error("world create failed");
  }, f.name);
  await f.page.goto(`/w/${worldId}`);
  await expect(f.page.getByTestId("join-card")).toBeVisible({ timeout: 90_000 });
  await f.page.getByTestId("join-name").fill(f.name);
  await f.page.locator(".colour-grid [role=radio]").nth(slot).click();
  await f.page.getByTestId("join-submit").click();
  await waitLive(f.page);
  return worldId;
}

type W = {
  __bpDebug: {
    net: {
      world: { worldState: { worldId: string; branchId: string; revision: number; entities: Record<string, { behaviours: { key: string; params?: Record<string, unknown> }[]; parent: string | null; name: string }> }; propose(p: unknown): Promise<{ ok: boolean; message?: string }> };
      players: { debugState(): { position: V3 }; raycast(o: number[], d: number[], max: number): { distance: number } | null; physics: { liquidLevelAt(x: number, z: number): number | null } | null; predictedState: { position: V3; flying: boolean } | null; mineRow: { flags: number; surface: string } | null };
      conn: { room: { state: Record<string, unknown> } | null };
    };
    play: {
      autopilot: { goal: [number, number] | null; radius: number; hold: Record<string, unknown> | null; sprint: boolean; jump?: boolean };
      debug(): PlayDebug;
      interact(): string | null;
      sendInteract(id: string, action: string): boolean;
      startRound(o?: { restart?: boolean; countdownSec?: number }): boolean;
      endRound(): boolean;
      returnToBuild(): boolean;
      audio: { engine: unknown } | null;
    };
    audio?: () => Record<string, number>;
  };
};

export interface PlayDebug {
  round: { roundId: string; stage: string; mode: string; startsAt: number; hostLocked: boolean; queuedChanges: number; scores: { id: string; score: number; rank: number; lap: number; checkpoint: number; finishedMs: number }[] };
  env: { lakeFrozen: boolean; weather: string } | null;
  prompt: { id: string; text: string; action: string; disabled: boolean } | null;
  riding: { id: string; kind: string; speed: number; airborne: boolean } | null;
  results: { roundId: string; rows: { id: string; rank: number; score: number }[] } | null;
  hint: string;
  inventory: { item: string; count: number }[];
  dynamics: Record<string, unknown>;
  mount: { id: string; position: V3; speed: number; grounded: boolean } | null;
  stats: { interactsSent: number; refusals: number; events: number; cues: number; rounds: number };
  refusals: { targetId: string; reason: string }[];
  checkpoints: { id: string; index: number; finish: boolean; position: V3 }[];
  nextGate: number | null;
}

export async function play(page: Page): Promise<PlayDebug> {
  return page.evaluate(() => (window as unknown as W).__bpDebug.play.debug()) as Promise<PlayDebug>;
}

export async function myPos(page: Page): Promise<V3> {
  return page.evaluate(() => (window as unknown as W).__bpDebug.net.players.debugState().position);
}

/** Ground height under (x, z) from the client physics (terrain + built things). */
export async function groundAt(page: Page, x: number, z: number): Promise<number> {
  return page.evaluate(
    ({ x, z }) => {
      const n = (window as unknown as W).__bpDebug.net;
      const top = n.players.debugState().position[1] + 80;
      const hit = n.players.raycast([x, top, z], [0, -1, 0], 300);
      return hit ? top - hit.distance : n.players.debugState().position[1];
    },
    { x, z },
  );
}

/** Commit changes through the real client proposal path; asserts success. */
export async function propose(page: Page, changes: unknown[], label: string): Promise<void> {
  const r = await page.evaluate(
    async ({ changes, label, op }) => {
      const n = (window as unknown as W).__bpDebug.net;
      const s = n.world.worldState;
      return n.world.propose({ schemaVersion: 1, operationId: op, worldId: s.worldId, branchId: s.branchId, baseRevision: s.revision, label, reads: [], changes });
    },
    { changes, label, op: opId() },
  );
  expect(r.ok, r.message).toBe(true);
}

export function addPrefab(id: string, prefab: string, position: V3, params: Record<string, unknown> = {}, yawDeg = 0): unknown {
  const r = (yawDeg * Math.PI) / 360;
  return { op: "add", id, parent: null, prefab, params, offset: { position, rotation: [0, Math.sin(r), 0, Math.cos(r)], scale: [1, 1, 1] } };
}

/** A prefab placed on the ground `dx, dz` metres from this player. */
export async function prefabNear(page: Page, id: string, prefab: string, dx: number, dz: number, params: Record<string, unknown> = {}, yawDeg = 0): Promise<unknown> {
  const p = await myPos(page);
  const x = Math.round((p[0] + dx) * 100) / 100;
  const z = Math.round((p[2] + dz) * 100) / 100;
  const y = Math.round((await groundAt(page, x, z)) * 100) / 100;
  return addPrefab(id, prefab, [x, y, z], params, yawDeg);
}

/** Entity ids carrying behaviour `key` (optionally under a root prefab). */
export async function withBehaviour(page: Page, key: string, root?: string): Promise<{ id: string; params: Record<string, unknown> }[]> {
  return page.evaluate(
    ({ key, root }) => {
      const ents = (window as unknown as W).__bpDebug.net.world.worldState.entities;
      const under = (id: string): boolean => {
        if (!root) return true;
        let cur: string | null = id;
        for (let i = 0; cur && i < 64; i++) {
          if (cur === root) return true;
          cur = ents[cur]?.parent ?? null;
        }
        return false;
      };
      return Object.entries(ents)
        .filter(([id, e]) => under(id) && e.behaviours.some((b) => b.key === key))
        .map(([id, e]) => ({ id, params: (e.behaviours.find((b) => b.key === key)?.params ?? {}) as Record<string, unknown> }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    },
    { key, root },
  );
}

/** World-space bounds centre of an entity (document pose). */
export async function centreOf(page: Page, id: string): Promise<V3> {
  return page.evaluate((i) => (window as unknown as { __bpDebug: { entityWorld(id: string): V3 } }).__bpDebug.entityWorld(i), id);
}

/** Walk (real inputs, autopilot) to within `radius` of (x, z). */
export async function walkTo(page: Page, x: number, z: number, o: { radius?: number; timeout?: number; sprint?: boolean } = {}): Promise<void> {
  await page.evaluate(
    ({ x, z, r, s }) => {
      const ap = (window as unknown as W).__bpDebug.play.autopilot;
      ap.hold = null;
      ap.radius = r;
      ap.sprint = s;
      ap.goal = [x, z];
    },
    { x, z, r: o.radius ?? 1, s: o.sprint ?? true },
  );
  await expect
    .poll(() => page.evaluate(() => (window as unknown as W).__bpDebug.play.autopilot.goal === null), { timeout: o.timeout ?? 45_000, message: `walk to ${x.toFixed(1)}, ${z.toFixed(1)}` })
    .toBe(true);
}

/**
 * Follow waypoints in the page (the autopilot's goal moves on as each one comes within `pass` m),
 * so a long route costs one round trip instead of a poll per point. Returns how far it got.
 */
export async function walkPath(page: Page, points: [number, number][], o: { pass?: number; radius?: number; timeout?: number } = {}): Promise<{ reached: boolean; index: number }> {
  return page.evaluate(
    async ({ points, pass, radius, timeout }) => {
      const w = (window as unknown as W).__bpDebug;
      const ap = w.play.autopilot;
      ap.hold = null;
      ap.sprint = true;
      const t0 = performance.now();
      for (let i = 0; i < points.length; i++) {
        const last = i === points.length - 1;
        const [x, z] = points[i]!;
        ap.radius = last ? radius : pass;
        ap.goal = [x, z];
        let mark = w.net.players.debugState().position;
        let markT = performance.now();
        for (;;) {
          await new Promise((r) => setTimeout(r, 50));
          if (performance.now() - t0 > timeout) {
            ap.jump = false;
            return { reached: false, index: i };
          }
          const p = w.net.players.debugState().position;
          if (ap.goal === null || Math.hypot(p[0] - x, p[2] - z) < (last ? radius : pass)) break;
          // Stuck on a ledge (a banked track edge, a step): hop, like a player would.
          const now = performance.now();
          if (ap.jump && now - markT > 250) ap.jump = false;
          if (now - markT > 800) {
            ap.jump = Math.hypot(p[0] - mark[0], p[2] - mark[2]) < 0.6;
            mark = p;
            markT = now;
          }
        }
      }
      ap.jump = false;
      ap.goal = null;
      return { reached: true, index: points.length };
    },
    { points, pass: o.pass ?? 2.5, radius: o.radius ?? 0.8, timeout: o.timeout ?? 60_000 },
  );
}

/** Hold a fixed input (e.g. `{ jump: true, move: [0, 1] }`) until `release()`. */
export async function holdInput(page: Page, input: Record<string, unknown> | null): Promise<void> {
  await page.evaluate((i) => {
    const ap = (window as unknown as W).__bpDebug.play.autopilot;
    ap.goal = null;
    ap.hold = i;
  }, input);
}

/** Walk next to an entity until the interaction prompt offers it. */
export async function approach(page: Page, id: string, o: { timeout?: number; centre?: V3 } = {}): Promise<NonNullable<PlayDebug["prompt"]>> {
  const c = o.centre ?? (await centreOf(page, id));
  // Walk straight at it (real inputs) and stop as soon as the prompt offers it.
  const got = await page.evaluate(
    ({ id, c, timeout }) =>
      new Promise<boolean>((resolve) => {
        const d = (window as unknown as W).__bpDebug;
        const ap = d.play.autopilot;
        ap.hold = null;
        ap.radius = 0.4;
        ap.sprint = false;
        ap.goal = [c[0], c[2]];
        const t0 = performance.now();
        let mark = d.net.players.debugState().position;
        let markT = t0;
        const t = setInterval(() => {
          const pr = d.play.debug().prompt;
          const p = d.net.players.debugState().position;
          // Hop over a low fence / ledge when stuck.
          const now = performance.now();
          if (ap.jump && now - markT > 250) ap.jump = false;
          if (now - markT > 900) {
            ap.jump = Math.hypot(p[0] - mark[0], p[2] - mark[2]) < 0.4;
            mark = p;
            markT = now;
          }
          const yawDeg = (Math.atan2(c[0] - p[0], c[2] - p[2]) * 180) / Math.PI;
          if (pr?.id === id || ap.goal === null || performance.now() - t0 > timeout) {
            clearInterval(t);
            ap.goal = null;
            ap.jump = false;
            ap.hold = { move: [0, 0], yawDeg };
            resolve(pr?.id === id);
          }
        }, 50);
      }),
    { id, c, timeout: o.timeout ?? 45_000 },
  );
  if (!got && (await play(page)).prompt?.id !== id) {
    const why = await page.evaluate((id) => {
      try {
        const d = (window as unknown as { __bpDebug: { play: any; net: any } }).__bpDebug; // eslint-disable-line @typescript-eslint/no-explicit-any
        const s = d.play.world();
        const list = s ? d.play.interactablesFor(s) : [];
        const it = list.find((x: { id: string }) => x.id === id);
        const p = d.net.players.debugState().position;
        const probe = [p[0], p[1] + 0.9, p[2]];
        const e = s?.entities[id];
        return {
          listed: !!it,
          kind: it?.kind,
          itBounds: it?.bounds ?? null,
          live: it?.bounds ? d.play.dynamics.liveBounds(s, id, it.bounds) : null,
          reach: s ? d.play.dynamics.reachDistance(s, id, probe) : null,
          own: e?.bounds ?? null,
          tracked: d.play.dynamics.row(id) ?? null,
          hidden: d.play.dynamics.isHidden(id, performance.now() / 1000),
        };
      } catch (err) {
        return { err: String(err) };
      }
    }, id);
    console.log("[approach diag]", JSON.stringify({ id, centre: c, at: await myPos(page), prompt: (await play(page)).prompt, why }));
  }
  if (!got) await expect.poll(async () => (await play(page)).prompt?.id ?? "", { timeout: 10_000, message: `prompt for ${id}` }).toBe(id);
  return (await play(page)).prompt!;
}

/** Switch this page to Play (in Build, interaction prompts are hints and E does nothing). */
export async function playMode(page: Page): Promise<void> {
  const radio = page.getByTestId("mode-switch").getByRole("radio", { name: "Play", exact: true });
  if ((await radio.getAttribute("aria-checked")) !== "true") await radio.click();
  await expect(radio).toHaveAttribute("aria-checked", "true");
}

export async function interact(page: Page): Promise<string | null> {
  return page.evaluate(() => (window as unknown as W).__bpDebug.play.interact());
}

export async function roomState<T>(page: Page, fn: string): Promise<T> {
  return page.evaluate((src) => {
    const st = (window as unknown as W).__bpDebug.net.conn.room?.state;
    return new Function("st", `return (${src})(st)`)(st) as unknown;
  }, fn) as Promise<T>;
}

/** Replicated dynamic object row (position, rider, flags). */
export async function dynRow(page: Page, id: string): Promise<{ y: number; x: number; z: number; riderUserId: string; flags: number; qx: number; qy: number; qz: number; qw: number } | null> {
  return page.evaluate((i) => {
    const st = (window as unknown as W).__bpDebug.net.conn.room?.state as { dynamic?: { get(k: string): Record<string, unknown> | undefined } } | undefined;
    const r = st?.dynamic?.get(i);
    return r ? { x: r["x"] as number, y: r["y"] as number, z: r["z"] as number, riderUserId: r["riderUserId"] as string, flags: r["flags"] as number, qx: r["qx"] as number, qy: r["qy"] as number, qz: r["qz"] as number, qw: r["qw"] as number } : null;
  }, id);
}

export async function stage(page: Page): Promise<string> {
  return (await play(page)).round.stage;
}

export async function audio(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => (window as unknown as Partial<W>).__bpDebug?.audio?.() ?? {});
}

/** The session's audio debug: ready, ctx state, master gain, per-name play counts, RMS level. */
export async function sound(page: Page): Promise<{ ready: boolean; state: string; muted: boolean; masterGain: number | null; nodes: number; played: Record<string, number>; level: number }> {
  return page.evaluate(() => {
    const s = (window as unknown as { __bpDebug: { sound?: { debug(): unknown } } }).__bpDebug.sound;
    return (s ? s.debug() : { ready: false, state: "none", muted: false, masterGain: null, nodes: 0, played: {}, level: 0 }) as never;
  });
}
