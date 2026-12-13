// Colyseus + Express on ONE http server / port. Exposes:
//   GET  /api/health
//   POST /api/world-seat   (API-issued seat reservation; body {worldId, branch}, header "x-dev-user")
//   GET  /api/ticket       (dev: mint a ticket for the client-driven joinOrCreate flow)
//   /matchmake/*           (Colyseus HTTP matchmaking) + WebSocket upgrade, same port
import http from 'node:http';
import express from 'express';
import { Server, matchMaker, createAuthContext } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { WorldRoom, WorldRoomInstanceAuth, TICKET_SECRET, type WorldRoomCreateOptions } from './world-room';
import { signTicket, type TicketClaims } from './ticket';

export interface ProbeServerOptions {
  port: number;
  patchRateMs?: number;
  tickHz?: number;
  reconnectGraceSeconds?: number;
  maxPayloadBytes?: number;
}

export function mintTicket(sub: string, worldId: string, branch: string, role: TicketClaims['role'] = 'editor', ttlSeconds = 60): string {
  return signTicket({ sub, worldId, branch, role, exp: Math.floor(Date.now() / 1000) + ttlSeconds }, TICKET_SECRET);
}

export async function startServer(opts: ProbeServerOptions) {
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  app.get('/api/health', (_req, res) => { res.json({ ok: true }); });

  // client-driven flow: API hands out a short-lived ticket; client passes it in join options
  app.get('/api/ticket', (req, res) => {
    const user = String(req.header('x-dev-user') ?? '');
    if (!user) { res.status(401).end(); return; }
    res.json({ ticket: mintTicket(user, String(req.query.worldId), String(req.query.branch)) });
  });

  // server-issued reservation flow: API authenticates the user, picks/creates the room and
  // reserves the seat; the client only calls client.consumeSeatReservation(reservation).
  app.post('/api/world-seat', async (req, res) => {
    const user = String(req.header('x-dev-user') ?? '');
    const { worldId, branch } = req.body ?? {};
    if (!user || typeof worldId !== 'string' || typeof branch !== 'string') { res.status(400).json({ error: 'bad request' }); return; }
    try {
      const ticket = mintTicket(user, worldId, branch, 'editor', 30);
      // joinOrCreate honours filterBy + the per-filter creation lock, and runs static onAuth
      // because we pass an AuthContext (without one, onAuth is skipped and client.auth stays unset)
      const reservation = await matchMaker.joinOrCreate('world', { worldId, branch, ticket, name: user }, createAuthContext({ headers: {} }));
      res.json(reservation);
    } catch (e: any) {
      res.status(403).json({ error: e?.message ?? String(e), code: e?.code });
    }
  });

  const httpServer = http.createServer(app);
  const transport = new WebSocketTransport({
    server: httpServer, // share the API's http server/port
    maxPayload: opts.maxPayloadBytes ?? 64 * 1024, // ws option: frames above this close the socket (1009)
    pingInterval: 3000,
    pingMaxRetries: 2,
  });
  const gameServer = new Server({ transport, greet: false, gracefullyShutdown: false /* probe controls shutdown */ });
  gameServer
    .define('world', WorldRoom, {
      patchRateMs: opts.patchRateMs ?? 50, tickHz: opts.tickHz ?? 30, reconnectGraceSeconds: opts.reconnectGraceSeconds ?? 10,
    } as WorldRoomCreateOptions) // define() types defaults as the FULL onCreate options; these merge over client options
    .filterBy(['worldId', 'branch']); // same world+branch => same room
  gameServer.define('world_instance_auth', WorldRoomInstanceAuth).filterBy(['worldId', 'branch']);
  await gameServer.listen(opts.port);
  return { app, httpServer, gameServer, transport };
}

// standalone: npx tsx server/server.ts
if (process.argv[1]?.replace(/\\/g, '/').endsWith('server/server.ts')) {
  const port = Number(process.env.PORT ?? 2567);
  const s = await startServer({ port });
  console.log(`colyseus+express listening on http://127.0.0.1:${port}`);
  const stop = async () => { await s.gameServer.gracefullyShutdown(false); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
