# Running Build Party

All commands run from the repo root. pnpm is not on PATH here: use `npx pnpm@10.34.10 …` (scripts
then run on the pinned Node 22.24).

| What | Command |
| --- | --- |
| First time: install, build, migrate, seed an example world | `npx pnpm@10.34.10 run setup` (`pnpm setup` is a pnpm builtin, so `run` is needed) |
| Develop (server :2567 + Vite :5173, one command) | `npx pnpm@10.34.10 dev` |
| Production-style, one process, one port | `npx pnpm@10.34.10 --filter @buildparty/web run build` then `npx pnpm@10.34.10 start` |
| Multi-browser e2e (real server, temp data dir, fixture agent) | `npx pnpm@10.34.10 --filter @buildparty/web run build` then `npx pnpm@10.34.10 e2e` |

`setup` prints a one-time owner recovery link for the seeded "Example Island" world; it is
idempotent (a marker in the data dir stops it seeding twice).

## Development: `pnpm dev`

`scripts/dev.ts` starts the API server (`tsx watch`, port `PORT`, default 2567) and Vite (port
`BP_WEB_PORT`, default 5173), prefixes their logs, waits for both and prints a table with the
real state from `/api/config/public`: URL to open, storage (local disk or Archil), agent (a real
model or the scripted fixture agent, labelled as such), assets and the local `/sandbox`.
Ctrl+C stops both.

Vite proxies `/api` and the room WebSocket path `/rooms` to the server (`BP_SERVER`, default
`http://127.0.0.1:2567`), so the browser only ever talks to one origin. The proxy keeps the
browser's `Origin` header (`changeOrigin: false`), so the server's origin checks still apply.

## Bind address (`HOST`)

The server listens on `127.0.0.1` (this machine only) unless told otherwise, in development and
in `NODE_ENV=production`. It binds wider only when you ask for it:

- `HOST=0.0.0.0` (or a specific interface address) explicitly, e.g. to try the game from a phone
  on your LAN (also add that origin to `ALLOWED_ORIGINS`);
- hosted mode (`HOSTED=true`) with `HOST` unset defaults to `0.0.0.0`, for containers and
  platforms that route traffic in. Set `HOST=127.0.0.1` there when a proxy on the same machine is
  the only entry.

## Allowed origins

The server accepts API calls, cookies and room WebSockets only from allowed origins:

- `APP_ORIGIN` (default `http://localhost:5173`): the public origin of the web app. It is also used
  in invite and recovery links, and decides whether session cookies are `Secure` (https).
- `ALLOWED_ORIGINS`: extra origins, comma separated (e.g. a staging domain).
- In development (not hosted, not `NODE_ENV=production`) and with `ALLOWED_ORIGINS` unset, both
  `http://localhost:5173` and `http://127.0.0.1:5173` are added for Vite.
- The CSP `connect-src` is `'self'` plus the allowed origins (http and ws forms); `script-src` is
  `'self' 'wasm-unsafe-eval'` (Rapier physics is WebAssembly). No `unsafe-inline`, no `data:` fetches.

## Production: one process behind an HTTPS proxy

`npx pnpm@10.34.10 start` runs `scripts/serve.ts`: the API, the Colyseus rooms (WebSocket upgrade
on `/rooms/...`), the asset gateway and the built web app (`apps/web/dist`) on one port.

- Static files: `/assets/*` (content-hashed by Vite) are `Cache-Control: public, max-age=31536000,
  immutable`; `index.html` is `no-cache`; other files 1 hour. A missing file with an extension is a
  404; any other GET that isn't `/api` or `/rooms` gets `index.html` (SPA routes like `/w/:id`,
  `/join`, `/recover`).
- Shutdown: SIGINT/SIGTERM (or, with `BP_STOP_ON_STDIN_END=1`, closing stdin) stops rooms
  gracefully (clients get a "server is restarting" close and rejoin) and the embedded PostgreSQL.

Behind a reverse proxy that terminates TLS (Caddy, nginx, a load balancer):

```
APP_ORIGIN=https://play.example.com   # what people type; invite links use it; cookies become Secure
TRUST_PROXY=1                         # number of proxy hops in front (for client IPs / rate limits)
PORT=2567  HOST=127.0.0.1             # listen privately; the proxy is the only public entry
DATABASE_URL=postgres://…             # hosted mode never uses the embedded database
```

The proxy must forward WebSocket upgrades for `/rooms/` (nginx: `proxy_http_version 1.1;
proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";` and a read timeout
above the 5 s ping interval), and pass `Host`, `Origin` and `X-Forwarded-For` through unchanged.
Caddy does all of this with `reverse_proxy 127.0.0.1:2567`.

One process per world shard: a world's live room and its commit lease live in one server process.
Run more processes only with a shared `DATABASE_URL` and storage; the lease moves a world between
them (clients see "This world moved to another server. Rejoining…").
