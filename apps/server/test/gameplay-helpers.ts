/**
 * Scenario helpers for gameplay tests: real worlds over REST, real SDK clients in a real room,
 * content built from procgen prefabs through real proposals, behaviours attached by content hash
 * (documents stored as `behaviour` blobs on the world disk, exactly like the orchestrator's
 * `attachBehaviour` tool does). Server-side seams are used only to place characters (teleport) and
 * to read state for assertions.
 */
import { expandTemplate, expansionAssets, expansionChanges, type TemplateId } from "@buildparty/game-sdk";
import { type Change, getEntity, transformPoint, type WorldState, worldTransform } from "@buildparty/protocol";
import { matchMaker } from "@colyseus/core";
import { expect } from "vitest";
import type { Guest } from "./helpers.js";
import { as, joinWorld, type Joined, newGuest, opId, waitFor, type WorldTestServer } from "./world-helpers.js";

export type V3 = [number, number, number];

export interface GameClient extends Joined {
  guest: Guest;
  userId: string;
  sessionId: string;
  /** Next input sequence number. */
  seq: number;
}

export interface GameWorld {
  worldId: string;
  owner: GameClient;
  /** Builders (invited with the builder role). */
  builders: GameClient[];
  /** Guests with the player role. */
  players: GameClient[];
  spawn: V3;
}

/** The live WorldRoom behind a client (test seams: placeCharacter, characterOf, gameplayHost, physicsWorld, settle, tickStats). */
export function roomOf(j: Joined): any {
  return matchMaker.getLocalRoomById(j.room.roomId) as any;
}

export function head(s: WorldTestServer, worldId: string): any {
  return s.world.services.registry.get(worldId, "main")!.service;
}

async function joinAs(s: WorldTestServer, g: Guest, worldId: string): Promise<GameClient> {
  const j = await joinWorld(s, g, worldId);
  await j.next("world.snapshot", undefined, 10_000);
  return Object.assign(j, { guest: g, userId: g.userId, sessionId: j.room.sessionId, seq: 1 });
}

/** New world (`flat` or `island` terrain) with an owner, `builders` builder guests and `players` player guests, all joined. */
export async function gameWorld(s: WorldTestServer, o: { terrain?: "flat" | "island"; builders?: number; players?: number; title?: string } = {}): Promise<GameWorld> {
  const owner = await newGuest(s.baseUrl, "Ana");
  const created = await as(s.baseUrl, owner).post("/api/worlds", { title: o.title ?? "Game World", terrain: { kind: o.terrain ?? "flat", seed: 7 } });
  if (created.status !== 201) throw new Error(`create failed ${created.status} ${JSON.stringify(created.body)}`);
  const worldId: string = created.body.worldId;
  const invite = async (role: "builder" | "player", n: number, base: string) => {
    if (n === 0) return [] as Guest[];
    const inv = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/invites`, { role, expiresInSec: 3600, maxUses: n });
    const out: Guest[] = [];
    for (let i = 0; i < n; i++) {
      const g = await newGuest(s.baseUrl, `${base}${i}`);
      const red = await as(s.baseUrl, g).post("/api/invites/redeem", { token: inv.body.token });
      if (red.status !== 200) throw new Error(`redeem failed ${JSON.stringify(red.body)}`);
      out.push(g);
    }
    return out;
  };
  const bg = await invite("builder", o.builders ?? 1, "Ben");
  const pg = await invite("player", o.players ?? 0, "Pia");
  const ownerClient = await joinAs(s, owner, worldId);
  const builders: GameClient[] = [];
  for (const g of bg) builders.push(await joinAs(s, g, worldId));
  const players: GameClient[] = [];
  for (const g of pg) players.push(await joinAs(s, g, worldId));
  const st: WorldState = head(s, worldId).state;
  const sp = st.rules.spawnPoints[0] ? getEntity(st, st.rules.spawnPoints[0] as string) : null;
  const spawn = (sp ? [...sp.transform.position] : [0, 0, 0]) as V3;
  return { worldId, owner: ownerClient, builders, players, spawn };
}

/** Join an extra (new) guest as a builder of an existing world (late joiner). */
export async function lateJoiner(s: WorldTestServer, w: GameWorld, name = "Late"): Promise<GameClient> {
  const inv = await as(s.baseUrl, w.owner.guest).post(`/api/worlds/${w.worldId}/invites`, { role: "builder", expiresInSec: 3600, maxUses: 1 });
  const g = await newGuest(s.baseUrl, name);
  const red = await as(s.baseUrl, g).post("/api/invites/redeem", { token: inv.body.token });
  if (red.status !== 200) throw new Error(`redeem failed ${JSON.stringify(red.body)}`);
  return joinAs(s, g, w.worldId);
}

/** Propose changes through the room as `j` and wait until committed (asserts success). */
export async function commit(s: WorldTestServer, j: GameClient, worldId: string, changes: unknown[]): Promise<number> {
  const svc = head(s, worldId);
  await svc.drain();
  const operationId = opId("g");
  j.send("edit.propose", { schemaVersion: 1, operationId, worldId, branchId: "main", baseRevision: svc.head.revision, reads: [], changes });
  let hit: { type: string; payload: any } | undefined;
  await waitFor(
    () =>
      (hit = j.msgs.find(
        (m) => (m.type === "edit.committed" && m.payload.operation.operationId === operationId) || ((m.type === "edit.rejected" || m.type === "edit.conflict") && m.payload.operationId === operationId),
      )) !== undefined,
    10_000,
    `commit ${operationId}`,
  );
  if (hit!.type !== "edit.committed") throw new Error(`commit failed: ${JSON.stringify(hit!.payload).slice(0, 2000)}`);
  await roomOf(j).settle();
  return hit!.payload.operation.revision as number;
}

/** Add a procgen prefab (library id or bare recipe kind) at a world position. */
export function addPrefab(id: string, prefab: string, position: readonly number[], params: Record<string, unknown> = {}, yawDeg = 0): unknown {
  const r = (yawDeg * Math.PI) / 360;
  return { op: "add", id, parent: null, prefab, params, offset: { position: [...position], rotation: [0, Math.sin(r), 0, Math.cos(r)], scale: [1, 1, 1] } };
}

/** Store behaviour documents on the world disk (as the orchestrator does) and return their refs. */
export async function storeBehaviours(s: WorldTestServer, worldId: string, assets: { bytes: Uint8Array }[]): Promise<string[]> {
  const disk = head(s, worldId).disk;
  const refs: string[] = [];
  for (const a of assets) refs.push((await disk.putBlob("behaviour", a.bytes, { mime: "application/json" })).hash);
  return refs;
}

/** Expand a game-sdk template against the head state, store its documents, commit its changes. */
export async function applyTemplate(s: WorldTestServer, j: GameClient, worldId: string, id: TemplateId, params: Record<string, unknown>): Promise<Change[]> {
  const st: WorldState = head(s, worldId).state;
  const r = expandTemplate(id, params, st);
  if (!r.ok) throw new Error(`template ${id}: ${JSON.stringify(r.diagnostics)}`);
  const assets = expansionAssets(r.expansion);
  const refs = await storeBehaviours(s, worldId, assets);
  expect(refs).toEqual(assets.map((a) => a.ref));
  const changes = expansionChanges(r.expansion, st);
  await commit(s, j, worldId, changes);
  return changes;
}

export function state(s: WorldTestServer, worldId: string): WorldState {
  return head(s, worldId).state;
}

export function worldPos(s: WorldTestServer, worldId: string, id: string, local: readonly number[] = [0, 0, 0]): V3 {
  return transformPoint(worldTransform(state(s, worldId), id), [local[0]!, local[1]!, local[2]!]) as V3;
}
/** Ids of entities whose tags include `tag` (optionally under a root). */
export function tagged(s: WorldTestServer, worldId: string, tag: string, root?: string): string[] {
  const st = state(s, worldId);
  return Object.values(st.entities)
    .filter((e) => e.tags.includes(tag) && (!root || e.id === root || e.id.startsWith(`${root}-`) || isUnder(st, e.id, root)))
    .map((e) => e.id)
    .sort();
}

function isUnder(st: WorldState, id: string, root: string): boolean {
  let cur = getEntity(st, id);
  for (let i = 0; cur && i < 64; i++) {
    if (cur.parent === root) return true;
    cur = cur.parent ? getEntity(st, cur.parent) : undefined;
  }
  return false;
}

// ------------------------------------------------------------------------------------------- players

export function me(j: GameClient, viewer: Joined = j): any {
  return viewer.room.state.players.get(j.sessionId);
}

export function charOf(j: GameClient): any {
  return roomOf(j).characterOf(j.sessionId);
}

/** Teleport a player's character (server seam; equivalent to a spawn / checkpoint relocation). Default settle > the 0.25 s per-player interact cooldown. */
export async function place(j: GameClient, p: readonly number[], settleMs = 320): Promise<void> {
  expect(roomOf(j).placeCharacter(j.sessionId, p)).toBe(true);
  await sleep(settleMs);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface InputLike {
  move?: [number, number];
  yawDeg?: number;
  jump?: boolean;
  sprint?: boolean;
  flyUp?: boolean;
  flyDown?: boolean;
}

export function sendInput(j: GameClient, i: InputLike = {}): void {
  j.send("player.input", { seq: j.seq++, dt: 1 / 30, move: i.move ?? [0, 0], yawDeg: i.yawDeg ?? 0, jump: i.jump ?? false, sprint: i.sprint ?? false, flyUp: i.flyUp ?? false, flyDown: i.flyDown ?? false, interact: false });
}

/** Highest input seq the server has processed (validated + simulated) for this client's seat. */
export function ackedSeq(j: GameClient): number {
  return Number(roomOf(j).state.players.get(j.sessionId)?.lastSeq ?? -1);
}

/**
 * Load-insensitive input driving, measured in SERVER TICKS: sends `ticks` inputs over the wire (one
 * input = one simulated tick of dt 1/30) in small batches and waits until the server has simulated
 * each batch before sending the next, so the budget is "inputs the server simulated", never
 * wall-clock time. A slow machine only makes it take longer. `until()` is checked between batches.
 * (When the client stalls > 150 ms the room adds idle neutral steps on its own; those are not
 * counted.) `stallMs` is a hang guard per batch only.
 */
export async function holdTicks(j: GameClient, input: InputLike | (() => InputLike), ticks: number, until?: () => boolean, o: { batch?: number; stallMs?: number } = {}): Promise<{ done: boolean; ticks: number }> {
  const batch = Math.max(1, o.batch ?? 2);
  const seat = () => roomOf(j).seats?.get(j.sessionId) as { rejectedInputs: number; queue: unknown[] } | undefined;
  let simulated = 0;
  // Never run ahead of real time (the room's input validator allows only 0.25 s of lead); falling
  // behind under load is fine: the count, not the clock, is the budget.
  let next = Date.now();
  while (simulated < ticks) {
    if (until?.()) return { done: true, ticks: simulated };
    const n = Math.min(batch, ticks - simulated);
    const rejected0 = seat()?.rejectedInputs ?? 0;
    let last = -1;
    for (let k = 0; k < n; k++) {
      last = j.seq;
      sendInput(j, typeof input === "function" ? input() : input);
    }
    await waitFor(() => ackedSeq(j) >= last || ((seat()?.rejectedInputs ?? 0) > rejected0 && (seat()?.queue.length ?? 0) === 0), o.stallMs ?? 15_000, `server to simulate input ${last}`).catch((err: Error) => {
      throw new Error(`${err.message} (acked ${ackedSeq(j)}, queued ${seat()?.queue.length}, rejected ${seat()?.rejectedInputs})`);
    });
    // Only inputs the server accepted and simulated count.
    simulated += n - Math.min(n, (seat()?.rejectedInputs ?? 0) - rejected0);
    next = Math.max(next + (n * 1000) / 30, Date.now() - 1000 / 30);
    const wait = next - Date.now();
    if (wait > 0) await sleep(wait);
  }
  return { done: until ? until() : true, ticks: simulated };
}

/** Walk toward `target` (steering each input) for at most `maxTicks` server ticks; true when within `r` metres (xz). */
export async function walkToTicks(j: GameClient, target: readonly number[], maxTicks: number, r = 1.2, sprint = true): Promise<{ done: boolean; ticks: number }> {
  const near = () => {
    const c = charOf(j).position;
    return Math.hypot(c[0] - target[0]!, c[2] - target[2]!) < r;
  };
  return holdTicks(
    j,
    () => {
      const c = charOf(j).position;
      return { move: [0, 1], yawDeg: (Math.atan2(target[0]! - c[0], target[2]! - c[2]) * 180) / Math.PI, sprint };
    },
    maxTicks,
    near,
  );
}

/** Send inputs at 30 Hz for `ms` (input may be a function evaluated each frame); stops early when `until()` is true. */
export async function hold(j: GameClient, input: InputLike | (() => InputLike), ms: number, until?: () => boolean): Promise<boolean> {
  const t0 = Date.now();
  let next = t0;
  while (Date.now() - t0 < ms) {
    if (until?.()) return true;
    sendInput(j, typeof input === "function" ? input() : input);
    next += 1000 / 30;
    await sleep(Math.max(1, next - Date.now()));
  }
  return until ? until() : true;
}

/** Walk towards a point (server-authoritative position) until within `r` metres. */
export async function walkTo(j: GameClient, target: readonly number[], ms = 8_000, r = 1.2, sprint = true): Promise<boolean> {
  const near = () => {
    const c = charOf(j).position;
    return Math.hypot(c[0] - target[0]!, c[2] - target[2]!) < r;
  };
  return hold(
    j,
    () => {
      const c = charOf(j).position;
      return { move: [0, 1], yawDeg: (Math.atan2(target[0]! - c[0], target[2]! - c[2]) * 180) / Math.PI, sprint };
    },
    ms,
    near,
  );
}

export function interact(j: GameClient, targetId: string): void {
  j.send("player.interact", { targetId, action: "use", seq: j.seq++ });
}

/** All game events received by a client (flattened). */
export function events(j: Joined): any[] {
  return j.msgs.filter((m) => m.type === "game.event").flatMap((m) => m.payload.events);
}

/** Wait for a `game.event` batch containing an event matching `pred` (dumps recent events on timeout). */
export async function nextEvent(j: Joined, pred: (e: any) => boolean, timeoutMs = 5_000): Promise<any> {
  try {
    const batch = await j.next("game.event", (p) => p.events.some(pred), timeoutMs);
    return batch.events.find(pred);
  } catch (err) {
    process.stdout.write(`\n[events] ${JSON.stringify(events(j).slice(-12))}\n`);
    throw err;
  }
}

export function score(j: Joined, id: string): number {
  return j.room.state.round?.scores?.get(id)?.score ?? 0;
}

export function dist(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

export function dyn(j: Joined, id: string): any {
  return j.room.state.dynamic.get(id);
}

export { waitFor };
