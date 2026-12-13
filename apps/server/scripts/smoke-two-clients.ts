/**
 * Two-client smoke test against a RUNNING dev server (`pnpm --filter @buildparty/server run dev`).
 *
 *   npx pnpm@10.34.10 --filter @buildparty/server run smoke            # http://127.0.0.1:2567
 *   SMOKE_URL=http://127.0.0.1:3000 npx pnpm@10.34.10 --filter @buildparty/server run smoke
 *
 * Creates two guests, a world (starter island = revision 1), shares it through one invite, joins
 * both with the real Colyseus SDK via REST room tickets, walks A around and edits the world, then
 * prints timings: world creation, join, movement replication, edit replication (A send -> B
 * `edit.committed`), commit latency breakdown and room tick stats (from "Behind the world").
 */
import { Client, type Room } from "@colyseus/sdk";

const BASE = (process.env.SMOKE_URL ?? "http://127.0.0.1:2567").replace(/\/$/, "");
const WS = BASE.replace(/^http/, "ws");

async function api(method: string, path: string, token: string | null, body?: unknown): Promise<any> {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return json;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const pick = (q: number) => s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? NaN;
  return { n: s.length, mean: +(s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)).toFixed(2), p50: +pick(0.5).toFixed(2), p95: +pick(0.95).toFixed(2), max: +(s[s.length - 1] ?? NaN).toFixed(2) };
};

function collect(room: Room<any, any>) {
  const msgs: { type: string; payload: any; at: number }[] = [];
  room.onMessage("*", (type: string | number, payload: any) => msgs.push({ type: String(type), payload, at: now() }));
  return msgs;
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error("timeout");
    await sleep(2);
  }
}

async function main(): Promise<void> {
  console.log(`smoke: ${BASE}`);
  const health = await fetch(`${BASE}/api/health`).then((r) => r.status).catch(() => 0);
  if (health === 0) throw new Error(`no server at ${BASE} (start it with: npx pnpm@10.34.10 --filter @buildparty/server run dev)`);

  const a = await api("POST", "/api/session/guest", null, { displayName: "Smoke A" });
  const b = await api("POST", "/api/session/guest", null, { displayName: "Smoke B" });
  let t = now();
  const world = await api("POST", "/api/worlds", a.token, { title: "Smoke test island" });
  const createMs = now() - t;
  console.log(`world ${world.worldId}: revision ${world.revision} in ${createMs.toFixed(0)} ms (disk + starter terrain + commit)`);
  const inv = await api("POST", `/api/worlds/${world.worldId}/invites`, a.token, { role: "builder", expiresInSec: 600, maxUses: 1 });
  await api("POST", "/api/invites/redeem", b.token, { token: inv.token });

  t = now();
  const ta = await api("POST", `/api/worlds/${world.worldId}/room-ticket`, a.token, {});
  const ticketMs = now() - t;
  const tb = await api("POST", `/api/worlds/${world.worldId}/room-ticket`, b.token, {});
  t = now();
  const ra = await new Client(WS).consumeSeatReservation(ta.reservation);
  const ma = collect(ra);
  const rb = await new Client(WS).consumeSeatReservation(tb.reservation);
  const mb = collect(rb);
  const joinMs = now() - t;
  const snap = await waitFor(() => mb.find((m) => m.type === "world.snapshot"));
  console.log(`tickets ${ticketMs.toFixed(0)} ms (first ticket opens the room); both joined ${joinMs.toFixed(0)} ms; same room: ${ra.roomId === rb.roomId}`);
  console.log(`snapshot: revision ${snap.payload.revision}, ${Object.keys(snap.payload.state.entities).length} entities, ${snap.payload.assets.length} assets, terrain heights ${snap.payload.terrainHeights?.slice(0, 19)}...`);

  // Movement: A walks forward for 2 s; B watches A's synced position.
  const aOnB = () => rb.state.players?.get(ra.sessionId);
  await waitFor(() => aOnB());
  const start = { x: aOnB().x, z: aOnB().z };
  const moveSeen: number[] = [];
  let lastX = aOnB().x;
  let lastZ = aOnB().z;
  for (let seq = 1; seq <= 60; seq++) {
    ra.send("player.input", { seq, dt: 1 / 30, move: [0, 1], yawDeg: 0, jump: false, sprint: seq > 30, flyUp: false, flyDown: false, interact: false });
    const sent = now();
    await sleep(33);
    const p = aOnB();
    if (p && (p.x !== lastX || p.z !== lastZ)) {
      moveSeen.push(now() - sent);
      lastX = p.x;
      lastZ = p.z;
    }
  }
  await sleep(300);
  console.log(`movement: A walked ${Math.hypot(aOnB().x - start.x, aOnB().z - start.z).toFixed(2)} m as seen by B (server authoritative, inputs only)`);

  // Edits: A adds a crate, then moves it 20 times; B must receive every edit.committed in order.
  const replication: number[] = [];
  const ack: number[] = [];
  let rev = snap.payload.revision as number;
  const entity = {
    id: "smoke_crate",
    parent: null,
    group: null,
    type: "prop",
    name: "Smoke crate",
    transform: { position: [start.x + 2, 12, start.z + 2], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
    tags: [],
    material: { baseColour: "#C0803F", roughness: 0.8, metalness: 0, opacity: 1 },
    assets: {},
    collision: { shape: { kind: "box" }, mode: "solid", friction: 0.6 },
    behaviours: [],
    anchors: {},
  };
  for (let i = 0; i <= 20; i++) {
    const operationId = `op_smoke${Date.now().toString(36)}${i}`;
    const change =
      i === 0
        ? { op: "add", entity }
        : { op: "move", id: "smoke_crate", transform: { position: [start.x + 2 + i * 0.25, 12, start.z + 2], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } };
    const sent = now();
    ra.send("edit.propose", { schemaVersion: 1, operationId, worldId: world.worldId, branchId: "main", baseRevision: rev, reads: [], changes: [change] });
    const onA = await waitFor(() => ma.find((m) => (m.type === "edit.committed" && m.payload.operation.operationId === operationId) || ((m.type === "edit.rejected" || m.type === "edit.conflict") && m.payload.operationId === operationId)));
    if (onA.type !== "edit.committed") throw new Error(`edit ${i} ${onA.type}: ${JSON.stringify(onA.payload).slice(0, 300)}`);
    const onB = await waitFor(() => mb.find((m) => m.type === "edit.committed" && m.payload.operation.operationId === operationId));
    ack.push(onA.at - sent);
    replication.push(onB.at - sent);
    rev = onA.payload.operation.revision;
  }
  const order = mb.filter((m) => m.type === "edit.committed").map((m) => m.payload.operation.revision);
  const inOrder = order.every((r, i) => i === 0 || r === order[i - 1] + 1);

  const behind = await api("GET", `/api/worlds/${world.worldId}/behind`, a.token);
  console.log("");
  console.log(`edit -> A edit.committed (ms):        ${JSON.stringify(stats(ack))}`);
  console.log(`edit -> B edit.committed (ms):        ${JSON.stringify(stats(replication))}   in order: ${inOrder}`);
  console.log(`movement input -> visible on B (ms):  ${JSON.stringify(stats(moveSeen))}  (sampled at 33 ms, patch rate ${behind.rooms[0]?.tick.patchRateMs} ms)`);
  console.log(`commit breakdown, server mean (ms):   ${JSON.stringify(behind.commitTimings.mean)}`);
  console.log(`room tick (30 Hz) stats (ms):         ${JSON.stringify(behind.rooms[0]?.tick)}`);
  console.log(`storage: ${behind.provenance.label}; head revision ${behind.revision.revision}; lease token ${behind.lease.fencingToken}`);
  const ops = behind.storageOperations as { op: string; ms: number }[];
  const byOp = new Map<string, number[]>();
  for (const o of ops) byOp.set(o.op, [...(byOp.get(o.op) ?? []), o.ms]);
  console.log(`storage ops (last ${ops.length}): ${[...byOp].map(([k, v]) => `${k} x${v.length} ~${(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1)}ms`).join(", ")}`);
  await ra.leave();
  await rb.leave();
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(`smoke failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
