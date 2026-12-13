// Probe B driver: Colyseus 0.18 server (+Express on same port) and @colyseus/sdk clients in Node,
// then the same SDK in a Vite-bundled page in headless Chromium. Run: npm run probe:colyseus
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { matchMaker } from '@colyseus/core';
import { Client, Callbacks, type Room } from '@colyseus/sdk';
import { startServer, mintTicket } from '../server/server';
import { roomEvents } from '../server/world-room';
import { WorldState } from '../shared/state';
import { OUT, runBrowser, startVite, summarize } from './lib';

const PORT = Number(process.env.COLYSEUS_PORT ?? 2567);
const VITE_PORT = Number(process.env.NET_VITE_PORT ?? 5182);
const PATCH_MS = 50;
const GRACE_S = 4;
const ENDPOINT = `http://127.0.0.1:${PORT}`;

type Check = { name: string; pass: boolean; detail?: unknown };
const checks: Check[] = [];
const check = (name: string, pass: boolean, detail?: unknown) => { checks.push({ name, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 4000, step = 20): Promise<boolean> {
  const t = Date.now();
  while (Date.now() - t < ms) { if (fn()) return true; await sleep(step); }
  return fn();
}
const errInfo = (e: any) => ({ code: e?.code, message: String(e?.message ?? e).slice(0, 160) });
const terminateServerSide = (roomId: string, sessionId: string) => {
  const room = matchMaker.getLocalRoomById(roomId);
  (room.clients.get(sessionId)!.ref as any).terminate(); // simulates a network drop (client sees 1006)
};

/** Registers state callbacks ONCE per Room object and counts every invocation. */
function track(room: Room<any, WorldState>, label: string) {
  const counts = { addByKey: {} as Record<string, number>, removeByKey: {} as Record<string, number>, revision: [] as number[], xChanges: 0, connectedFlips: [] as string[], chat: [] as unknown[], stateChanges: [] as number[] };
  const cb = Callbacks.get(room);
  cb.onAdd('players', (player, key) => {
    counts.addByKey[key] = (counts.addByKey[key] ?? 0) + 1;
    cb.listen(player, 'x', () => { counts.xChanges++; });
    cb.listen(player, 'connected', (v, prev) => { if (prev !== undefined) counts.connectedFlips.push(`${key}:${prev}->${v}`); });
  });
  cb.onRemove('players', (_p, key) => { counts.removeByKey[key] = (counts.removeByKey[key] ?? 0) + 1; });
  cb.listen('revision', (v) => { counts.revision.push(v); });
  room.onMessage('chat', (m) => counts.chat.push(m));
  room.onMessage('server-shutdown', () => {});
  room.onMessage('error', () => {});
  room.onStateChange(() => counts.stateChanges.push(performance.now()));
  return { label, counts };
}

async function getTicket(user: string, worldId: string, branch: string) {
  const r = await fetch(`${ENDPOINT}/api/ticket?worldId=${worldId}&branch=${branch}`, { headers: { 'x-dev-user': user } });
  return (await r.json()).ticket as string;
}

const srv = await startServer({ port: PORT, patchRateMs: PATCH_MS, tickHz: 30, reconnectGraceSeconds: GRACE_S, maxPayloadBytes: 16 * 1024 });
const results: Record<string, unknown> = {};
try {
  // ---------------------------------------------------------------- B5 same port
  const health = await fetch(`${ENDPOINT}/api/health`).then((r) => r.json());
  check('B5 Express API and Colyseus share one http server/port', health.ok === true, { port: PORT });

  const client = new Client(ENDPOINT);

  // ---------------------------------------------------------------- B1/B2 ticketed joinOrCreate + filterBy
  const alice = await client.joinOrCreate('world', { worldId: 'worldA', branch: 'main', ticket: await getTicket('alice', 'worldA', 'main'), name: 'alice' }, WorldState);
  const tA = track(alice, 'alice');
  const bob = await client.joinOrCreate<WorldState>('world', { worldId: 'worldA', branch: 'main', ticket: await getTicket('bob', 'worldA', 'main'), name: 'bob' }); // no rootSchema => reflection
  let tB = track(bob, 'bob');
  const carol = await client.joinOrCreate('world', { worldId: 'worldB', branch: 'main', ticket: await getTicket('carol', 'worldB', 'main'), name: 'carol' }, WorldState);
  const dave = await client.joinOrCreate('world', { worldId: 'worldA', branch: 'experiment', ticket: await getTicket('dave', 'worldA', 'experiment'), name: 'dave' }, WorldState);
  check('B2 two clients for same world+branch share one room (filterBy worldId,branch)', alice.roomId === bob.roomId, { alice: alice.roomId, bob: bob.roomId });
  check('B2 different world => different room', carol.roomId !== alice.roomId, { carol: carol.roomId });
  check('B2 same world, different branch => different room', dave.roomId !== alice.roomId && dave.roomId !== carol.roomId, { dave: dave.roomId });

  await waitFor(() => Object.keys(tA.counts.addByKey).length === 2 && Object.keys(tB.counts.addByKey).length === 2);
  check('B3 each client sees the other in state (MapSchema players)', !!alice.state.players.get(bob.sessionId) && !!bob.state.players.get(alice.sessionId), {
    alicePlayers: [...alice.state.players.keys()], bobPlayers: [...bob.state.players.keys()],
    bobStateIsSharedClass: bob.state instanceof WorldState, aliceStateIsSharedClass: alice.state instanceof WorldState,
  });
  const authJoin = roomEvents.find((e) => e.type === 'join' && e.sessionId === alice.sessionId);
  check('B1 static onAuth result is client.auth in onJoin', (authJoin?.detail as any)?.auth === 'alice', authJoin);

  // ---------------------------------------------------------------- B1 auth negatives
  const neg: Record<string, unknown> = {};
  const tryJoin = async (label: string, opts: any) => { try { const r = await client.joinOrCreate('world', opts); await r.leave(); neg[label] = 'JOINED'; } catch (e) { neg[label] = errInfo(e); } };
  await tryJoin('noTicket', { worldId: 'worldA', branch: 'main' });
  const good = await getTicket('eve', 'worldA', 'main');
  await tryJoin('tampered', { worldId: 'worldA', branch: 'main', ticket: good.slice(0, -3) + (good.endsWith('AAA') ? 'BBB' : 'AAA') });
  await tryJoin('wrongWorld', { worldId: 'worldA', branch: 'main', ticket: await getTicket('eve', 'worldB', 'main') });
  await tryJoin('expired', { worldId: 'worldA', branch: 'main', ticket: mintTicket('eve', 'worldA', 'main', 'editor', -10) });
  check('B1 bad/tampered/expired/cross-world tickets rejected with custom codes', Object.values(neg).every((v: any) => v !== 'JOINED' && (v.code === 4401 || v.code === 4403)), neg);

  // instance onAuth variant (runs at WS connect, receives client + context)
  const inst = await client.joinOrCreate('world_instance_auth', { worldId: 'worldA', branch: 'main', ticket: await getTicket('ivy', 'worldA', 'main') });
  await sleep(50);
  const instEv = roomEvents.filter((e) => e.sessionId === inst.sessionId).map((e) => e.type);
  check('B1 instance onAuth(client, options, context) also works; client.auth set before onJoin', instEv.join(',') === 'instance-onAuth,join-instance-auth', { events: instEv, ctx: roomEvents.find((e) => e.type === 'instance-onAuth')?.detail });
  await inst.leave();

  // ---------------------------------------------------------------- B2 server-issued seat reservations
  const seat = async (user: string, worldId: string, branch: string) => {
    const r = await fetch(`${ENDPOINT}/api/world-seat`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dev-user': user }, body: JSON.stringify({ worldId, branch }) });
    return r.json();
  };
  const erinRes = await seat('erin', 'worldA', 'main');
  const erin = await client.consumeSeatReservation(erinRes, WorldState);
  check('B2 API-issued reservation (matchMaker.joinOrCreate server-side) + client.consumeSeatReservation lands in same room', erin.roomId === alice.roomId, { reservationKeys: Object.keys(erinRes), roomId: erin.roomId });
  const [r1, r2, r3] = await Promise.all([seat('u1', 'worldC', 'main'), seat('u2', 'worldC', 'main'), seat('u3', 'worldC', 'main')]);
  const c1 = await client.consumeSeatReservation(r1), c2 = await client.consumeSeatReservation(r2), c3 = await client.consumeSeatReservation(r3);
  check('B2 3 concurrent API reservations for a NEW world converge on one room (creation lock)', c1.roomId === c2.roomId && c2.roomId === c3.roomId, { rooms: [c1.roomId, c2.roomId, c3.roomId] });
  // low-level: reserveSeatFor with explicit authData (no onAuth call at all)
  const listing = await matchMaker.findOneRoomAvailable('world', { worldId: 'worldA', branch: 'main' });
  const frankRes = await matchMaker.reserveSeatFor(listing, { worldId: 'worldA', branch: 'main', name: 'frank' }, { sub: 'frank', worldId: 'worldA', branch: 'main', role: 'player', exp: 0 });
  const frank = await client.consumeSeatReservation(frankRes);
  await sleep(50);
  check('B2 matchMaker.findOneRoomAvailable + reserveSeatFor(room, options, authData) => client.auth = authData', frank.roomId === alice.roomId && (roomEvents.find((e) => e.type === 'join' && e.sessionId === frank.sessionId)?.detail as any)?.auth === 'frank');
  // unconsumed reservations expire (seatReservationTimeout, default 15 s) - noted, not waited for
  for (const r of [c1, c2, c3, frank, erin, dave, carol]) await r.leave();

  // ---------------------------------------------------------------- B3 messages
  alice.send('chat', { text: 'hi bob' });
  const pong = await alice.request('ping', { n: 7 });
  await waitFor(() => tB.counts.chat.length >= 1);
  check('B3 chat broadcast round-trips (except sender) exactly once', tB.counts.chat.length === 1 && tA.counts.chat.length === 0, { bobGot: tB.counts.chat });
  check('B3 room.request()/handler return value round-trip', (pong as any)?.pong?.n === 7, pong);

  const revBefore = [...tB.counts.revision];
  alice.send('edit', { op: 'bump-revision', by: 1 });
  alice.send('edit', { op: 'bump-revision', by: 2 });
  await waitFor(() => bob.state.revision === 4);
  await sleep(150);
  const revAfter = tB.counts.revision.slice(revBefore.length);
  check('B3 listen("revision"): one immediate call on register, then one per patch that changed it', revBefore.length === 1 && JSON.stringify(revAfter) === '[4]', { initial: revBefore, afterTwoEdits: revAfter, note: 'two edits inside one patch window coalesce into one change (1 -> 4)' });

  // movement + patch rate
  alice.send('move', { ix: 1, iz: 0, yaw: 0.5 });
  const t0 = performance.now(); const sc0 = tB.counts.stateChanges.length;
  await sleep(1000);
  alice.send('move', { ix: 0, iz: 0, yaw: 0.5 });
  const scTimes = tB.counts.stateChanges.slice(sc0);
  const intervals = scTimes.slice(1).map((t, i) => t - scTimes[i]!);
  const ax = bob.state.players.get(alice.sessionId)?.x ?? 0;
  check('B1 fixed 30 Hz step integrates validated input; patches arrive at ~patchRate', ax > 3 && ax < 5 && intervals.length >= 15, {
    aliceXSeenByBob: +ax.toFixed(3), expected: '≈4 m after 1 s at 4 m/s', patchesIn1s: scTimes.length, medianPatchIntervalMs: +(intervals.sort((a, b) => a - b)[Math.floor(intervals.length / 2)] ?? 0).toFixed(1), configuredPatchRateMs: PATCH_MS, serverTick: bob.state.tick, elapsedMs: Math.round(performance.now() - t0),
  });

  // ---------------------------------------------------------------- B3 exactly-once + double registration pitfall
  check('B3 onAdd fired exactly once per player per client', Object.values(tA.counts.addByKey).every((n) => n === 1) && Object.values(tB.counts.addByKey).every((n) => n === 1), { alice: tA.counts.addByKey, bob: tB.counts.addByKey });
  {
    // anti-pattern: registering inside onStateChange re-registers on every patch
    let bad = 0; let registered = 0;
    const handler = () => { registered++; Callbacks.get(alice).listen('revision', () => { bad++; }); };
    alice.onStateChange(handler);
    await sleep(300);
    alice.onStateChange.remove(handler);
    const badBefore = bad;
    alice.send('edit', { op: 'bump-revision', by: 1 });
    await sleep(300);
    check('B3 PITFALL reproduced: registering callbacks inside onStateChange multiplies them', (bad - badBefore) > 1, { registrations: registered, callbacksForOneChange: bad - badBefore });
  }

  // ---------------------------------------------------------------- B1 validation / rate limit / payload
  const bad = await client.joinOrCreate('world', { worldId: 'worldA', branch: 'main', ticket: await getTicket('mallory', 'worldA', 'main') });
  let badCode = -1; bad.onLeave((c) => { badCode = c; });
  bad.reconnection.enabled = false;
  bad.send('move', { ix: 50, iz: 0, yaw: 0 });
  await waitFor(() => badCode !== -1, 2000);
  await sleep(100);
  const malloryEv = roomEvents.filter((e) => e.sessionId === bad.sessionId).map((e) => `${e.type}:${(e.detail as any)?.code ?? ''}`);
  check('B1 zod validate() rejects bad payload => client disconnected (4002), no reconnection window', badCode === 4002 && malloryEv.includes('leave:4002'), { closeCode: badCode, serverEvents: malloryEv });

  const flood = await client.joinOrCreate('world', { worldId: 'worldA', branch: 'main', ticket: await getTicket('flood', 'worldA', 'main') });
  let floodCode = -1; flood.onLeave((c) => { floodCode = c; }); flood.reconnection.enabled = false;
  for (let i = 0; i < 120; i++) flood.send('move', { ix: 0, iz: 0, yaw: 0 });
  await waitFor(() => floodCode !== -1, 2000);
  check('B5 maxMessagesPerSecond=40 disconnects a flooding client', floodCode !== -1, { closeCode: floodCode });

  const big = await client.joinOrCreate('world', { worldId: 'worldA', branch: 'main', ticket: await getTicket('big', 'worldA', 'main') });
  let bigCode = -1; big.onLeave((c) => { bigCode = c; }); big.reconnection.enabled = false;
  const okResp = await big.request('blob', { s: 'x'.repeat(8 * 1024) });
  big.send('blob', { s: 'x'.repeat(40 * 1024) });
  await waitFor(() => bigCode !== -1, 2000);
  check('B5 ws maxPayload=16KiB: 8 KiB message accepted, 40 KiB frame closes socket (1009)', (okResp as any).bytes > 8000 && bigCode === 1009, { smallReply: okResp, bigCloseCode: bigCode });

  // ---------------------------------------------------------------- B3 reconnection
  // (a) manual: disable auto-reconnect, drop socket, client.reconnect(token) inside grace
  bob.reconnection.enabled = false;
  const bobSession = bob.sessionId, bobToken = bob.reconnectionToken;
  let bobLeaveCode = -1; bob.onLeave((c) => { bobLeaveCode = c; });
  terminateServerSide(bob.roomId, bob.sessionId);
  await waitFor(() => bobLeaveCode !== -1, 3000);
  await waitFor(() => alice.state.players.get(bobSession)?.connected === false, 2000);
  const bob2 = await client.reconnect<WorldState>(bobToken);
  tB = track(bob2, 'bob2'); // new Room object => register callbacks again (old ones die with it)
  await waitFor(() => alice.state.players.get(bobSession)?.connected === true, 2000);
  const bobEv = roomEvents.filter((e) => e.sessionId === bobSession).map((e) => e.type);
  check('B3 manual reconnect: client.reconnect(reconnectionToken) within grace keeps sessionId + seat', bob2.sessionId === bobSession && !bobEv.includes('leave') && (tA.counts.removeByKey[bobSession] ?? 0) === 0, {
    clientCloseCodeSeen: bobLeaveCode, serverEvents: bobEv, aliceConnectedFlips: tA.counts.connectedFlips, bob2AddCounts: tB.counts.addByKey,
  });

  // (b) automatic: SDK auto-reconnect (needs uptime >= reconnection.minUptime, default 5000 ms)
  alice.reconnection.minUptime = 0;
  let dropped = 0, reconnected = 0;
  alice.onDrop(() => { dropped++; });
  alice.onReconnect(() => { reconnected++; });
  terminateServerSide(alice.roomId, alice.sessionId);
  await waitFor(() => reconnected === 1, 6000);
  alice.send('chat', { text: 'back' });
  await waitFor(() => tB.counts.chat.length >= 1, 2000);
  check('B3 automatic reconnect: onDrop -> onReconnect on SAME Room object, callbacks keep working', dropped === 1 && reconnected === 1 && tB.counts.chat.length === 1 && Object.values(tA.counts.addByKey).every((n) => n === 1), { dropped, reconnected, aliceAddCounts: tA.counts.addByKey, bob2Chat: tB.counts.chat });

  // (c) grace expiry => onLeave, others see onRemove once
  const gina = await client.joinOrCreate('world', { worldId: 'worldA', branch: 'main', ticket: await getTicket('gina', 'worldA', 'main') });
  gina.reconnection.enabled = false;
  await waitFor(() => !!alice.state.players.get(gina.sessionId));
  const ginaToken = gina.reconnectionToken, ginaSid = gina.sessionId;
  const tDrop = Date.now();
  terminateServerSide(gina.roomId, gina.sessionId);
  await waitFor(() => (tA.counts.removeByKey[ginaSid] ?? 0) > 0, (GRACE_S + 3) * 1000);
  const removedAfter = Date.now() - tDrop;
  let lateErr: unknown = null;
  try { await client.reconnect(ginaToken); } catch (e) { lateErr = errInfo(e); }
  check(`B3 grace (${GRACE_S}s) expiry => server onLeave, onRemove once, late reconnect rejected`, tA.counts.removeByKey[ginaSid] === 1 && removedAfter >= GRACE_S * 1000 && lateErr !== null, { removedAfterMs: removedAfter, lateReconnect: lateErr });

  // ---------------------------------------------------------------- B4 browser bundle
  const vite = await startVite(VITE_PORT);
  try {
    const ticket = mintTicket('browser', 'worldA', 'main');
    const resv = await seat('browser-seat', 'worldA', 'main');
    const url = `http://127.0.0.1:${VITE_PORT}/net.html?endpoint=${encodeURIComponent(ENDPOINT)}&ticket=${encodeURIComponent(ticket)}&seat=${encodeURIComponent(JSON.stringify(resv))}&expect=${alice.sessionId}`;
    // alice answers browser chat so we prove browser<->node round trip
    alice.onMessage('chat', (m: any) => { if (m.text === 'hello from browser') alice.send('chat', { text: 'hello browser' }); });
    const br = await runBrowser(url, 'net', { timeout: 60 });
    results.browser = br;
    for (const c of br.result?.checks ?? []) checks.push(c);
    if (br.result?.error) check('B4 browser page error', false, br.result.error);
  } finally {
    await vite.close();
  }

  // ---------------------------------------------------------------- graceful shutdown
  let aliceShutdownCode = -1; alice.onLeave((c) => { aliceShutdownCode = c; });
  let shutdownMsg = false; alice.onMessage('server-shutdown', () => { shutdownMsg = true; });
  alice.reconnection.enabled = false; bob2.reconnection.enabled = false;
  const before = roomEvents.length;
  await srv.gameServer.gracefullyShutdown(false);
  await waitFor(() => aliceShutdownCode !== -1, 3000);
  const shutdownEvents = roomEvents.slice(before).map((e) => `${e.type}:${e.roomId}`);
  check('B1 gracefullyShutdown(false): onBeforeShutdown -> disconnect(4001) -> onDispose for every room', aliceShutdownCode === 4001 && shutdownEvents.some((e) => e.startsWith('before-shutdown')) && shutdownEvents.some((e) => e.startsWith('dispose')), { aliceCloseCode: aliceShutdownCode, sawBroadcastBeforeClose: shutdownMsg, events: shutdownEvents });
} catch (e) {
  check('probe crashed', false, String((e as Error)?.stack ?? e));
  try { await srv.gameServer.gracefullyShutdown(false); } catch { /* ignore */ }
}

const s = summarize(checks);
writeFileSync(resolve(OUT, 'colyseus.results.json'), JSON.stringify({ checks, roomEvents, ...s }, null, 2));
process.exit(s.failed ? 1 : 0);
