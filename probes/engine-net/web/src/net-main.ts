// Probe B4: @colyseus/sdk 0.18 bundled by Vite, running in Chromium. Joins the room the Node
// clients are in (ticket flow AND server-issued seat reservation), checks state + messages.
import { Client, Callbacks } from '@colyseus/sdk';
import { WorldState } from '../../shared/state';

const probe = ((window as any).__probe = { done: false, error: null as string | null, checks: [] as { name: string; pass: boolean; detail?: unknown }[] });
const check = (name: string, pass: boolean, detail?: unknown) => { probe.checks.push({ name, pass, detail }); document.getElementById('log')!.textContent += `${pass ? 'PASS' : 'FAIL'} ${name}\n`; };
const q = new URLSearchParams(location.search);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(25); } return fn(); }

async function main() {
  const client = new Client(q.get('endpoint')!);
  // 1) ticket in join options (cross-origin: Vite page -> Colyseus port; matchmake route must allow CORS)
  const room = await client.joinOrCreate('world', { worldId: 'worldA', branch: 'main', ticket: q.get('ticket'), name: 'browser' }, WorldState);
  const cb = Callbacks.get(room);
  const adds: Record<string, number> = {};
  cb.onAdd('players', (_p, key) => { const k = String(key); adds[k] = (adds[k] ?? 0) + 1; });
  const chats: any[] = [];
  room.onMessage('chat', (m) => chats.push(m));
  const expect = q.get('expect')!;
  await waitFor(() => !!room.state.players.get(expect));
  check('B4 browser joinOrCreate (Vite bundle) sees Node client in state', !!room.state.players.get(expect), { roomId: room.roomId, players: [...room.state.players.keys()].length, isSharedClass: room.state instanceof WorldState });
  room.send('chat', { text: 'hello from browser' });
  await waitFor(() => chats.some((c) => c.text === 'hello browser'));
  check('B4 browser <-> node message round trip', chats.some((c) => c.text === 'hello browser'), chats);
  check('B4 browser onAdd exactly once per player', Object.values(adds).every((n) => n === 1), adds);
  // 2) server-issued seat reservation consumed in the browser
  const seat = JSON.parse(q.get('seat')!);
  const room2 = await client.consumeSeatReservation(seat, WorldState);
  await waitFor(() => room2.state.players.size > 0);
  check('B4 browser consumeSeatReservation(API reservation) joins same room', room2.roomId === room.roomId, { roomId: room2.roomId });
  await room2.leave();
  await room.leave();
  probe.done = true;
}
main().catch((e) => { probe.error = String(e?.stack ?? e); probe.done = true; });
