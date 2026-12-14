# Running Build Party

All commands run from the repo root. pnpm is not on PATH here: use `npx pnpm@10.34.10 …` (scripts
then run on the pinned Node 22.24).

| What | Command |
| --- | --- |
| First time: install, build, migrate, seed an example world | `npx pnpm@10.34.10 run setup` (`pnpm setup` is a pnpm builtin, so `run` is needed) |
| Develop (server :2567 + Vite :5173, one command) | `npx pnpm@10.34.10 dev` |
| Production-style, one process, one port | `npx pnpm@10.34.10 --filter @buildparty/web run build` then `npx pnpm@10.34.10 start` |
| Share from this PC through a tunnel (see below) | `npx pnpm@10.34.10 share` |
| Container (see below) | `docker build -t buildparty .` |
| Multi-browser e2e (real server, temp data dir, fixture agent) | `npx pnpm@10.34.10 --filter @buildparty/web run build` then `npx pnpm@10.34.10 e2e` |

### The seeded example world: "Dragon Keep"

`setup` ends by seeding one playable example world, so Home and the public gallery are not empty
on first run, and prints a one-time owner recovery link to claim it in your browser.

**What is seeded.** An island (terrain seed 7) with: a castle on the hilltop facing the village,
with a graded approach ramp and a working drawbridge (interact to raise / lower it); a dragon
circling the castle that you can ride (walk up / interact to mount, interact again to dismount);
a treasure-hunt round (5 chests around the island, 100 coins each, first to 3 chests wins, 5 min
rounds; the owner or a builder starts the round); a pine forest around the castle; and the
island's natural lake. Plus a named save "Dragon Keep (seeded example)" and a **public** release
"Dragon Keep" (remix allowed) that appears in the Home gallery.

**How it is built.** `apps/server/src/world/seed-example.ts` (`seedExampleWorld`) drives a running
server over its normal HTTP API, like a player would: a guest owner creates the world, then submits
five agent jobs (`build a castle on that hill`, `hide five chests around the island…`, `have a
dragon circle the castle`, `make the dragon friendly so I can ride it`, `plant a pine forest around
the castle`). The **fixture planner** (deterministic rules, not a model) plans them; the real worker
tools, curated procgen prefabs, checks (castle `entranceUsable` twice, chest `reachability`) and the
commit service do the rest. Then it creates the named save and publishes the release through the
save / release routes. Nothing is written to world tables directly. `setup` always runs the seeding
server with `AI_PROVIDER=fixture` and `ASSET_PROVIDER=procedural` (no model or Meshy calls, no
spend), whatever `.env` says; `STORAGE_PROVIDER` follows your configuration.

**Provenance.** The world description starts with "Seeded example world" and says it was built in
local mode with the fixture planner, not an AI model; the release description and the save label say
the same. Every job is recorded with `provider: fixture`, and an `example.seeded` audit entry
records the seed id, version, planner, save and release ids.

**Idempotency.** The database is authoritative: a live world with an `example.seeded` audit entry
(or, if the audit trail was pruned, a live "Dragon Keep" world whose description carries the seed
label and that has a release) means "already seeded", and nothing is created. So re-running `setup`,
or losing `<DATA_DIR>/example-world.json` (a marker with the world / save / release ids, still
written for convenience), never duplicates the world, save or release. A seed interrupted before
publishing is left untouched (its owner never got a link) and a fresh one is built.

**Re-seeding.** Delete the world in the app (soft delete) and run `setup` again, or start from a
fresh database by removing the data dir (`.data/` by default, or your `DATA_DIR`; this deletes all
local worlds). An earlier "Example Island" marker from older versions is ignored; the example is
seeded once into such a data dir.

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

- Link previews: `index.html` is served with absolute Open Graph / Twitter tags built from
  `APP_ORIGIN` (chat apps ignore relative `og:image` URLs). `/play/:releaseId` of a live **public**
  or **link** release carries the release title, description and cover (`/api/releases/:id/thumbnail`,
  which signed-out crawlers may fetch for public and link releases); invite links (`/join`,
  `/join/:code`) get a generic "Join me in Build Party" card that never names the world; private,
  unpublished and unknown releases get the generic card. One indexed DB lookup with a 1.5 s
  timeout; the page never depends on cookies, so it stays `no-cache` and cache-safe
  (`scripts/link-preview.ts`).

## Share from your PC

`npx pnpm@10.34.10 share` runs the game on this PC and shares it through a tunnel
(`scripts/share.ts`, pure rules in `scripts/share-lib.ts`). It:

1. builds `apps/web/dist` when it is missing or older than any file in `apps/web/{src,public}`,
   `apps/web/index.html`, `vite.config.ts`, `package.json` or `packages/*/src` (`--no-build` skips this);
2. runs the one-process server (`scripts/serve.ts`, same launcher as `pnpm start`) with
   `NODE_ENV=production`, `HOST=127.0.0.1`, `TRUST_PROXY=1`, `APP_ORIGIN=<the public https URL>`,
   `ALLOWED_ORIGINS` empty, and **non-hosted** mode with the **embedded PostgreSQL in `.data`**
   (`HOSTED` and `DATABASE_URL` are blanked for the server even if `.env` sets them);
3. uses `SESSION_SECRET` from the environment / `.env`, or else the persisted development secret
   `<DATA_DIR>/session-secret` (created if missing), so sessions survive restarts;
4. sets `DAILY_SPEND_CAP_GLOBAL_USD=2` for this command when it is not set anywhere (an explicit
   value wins), then prints the real storage / AI / asset modes and spend caps from the server's
   own config loader (never values of secrets);
5. starts the tunnel, and on Ctrl+C stops the tunnel and the server (clean stop through the
   server's stdin, which also stops the embedded PostgreSQL; `taskkill /T /F` on the process tree
   after 20 s).

| Tunnel | Command | Notes |
| --- | --- | --- |
| ngrok, static domain | `share --url https://<your-name>.ngrok-free.dev` (or `.app`; `--tunnel ngrok` is implied) | Runs `ngrok http --url=<host> 127.0.0.1:<port>`. Install: `winget install ngrok.ngrok` (or `choco install ngrok`, or https://ngrok.com/download), then `ngrok config add-authtoken <token>`. If `ngrok` is not on PATH yet (shell opened before the install), `%LOCALAPPDATA%\Programs\ngrok\ngrok.exe` and the WinGet links folder are tried. |
| Cloudflare quick tunnel | `share --tunnel cloudflare` (default without a URL) | Runs `cloudflared tunnel --url http://127.0.0.1:<port>`, reads the printed `https://*.trycloudflare.com` URL and only then starts the server with it. New URL every run. Install: `winget install Cloudflare.cloudflared` (or `choco install cloudflared`). |
| Your own tunnel / proxy | `share --tunnel none --url https://your.host` | Point it at `http://127.0.0.1:<port>` and forward WebSocket upgrades for `/rooms`. |

Put `SHARE_URL=https://<your-name>.ngrok-free.dev` in `.env` and plain `npx pnpm@10.34.10 share`
uses ngrok with it. Other flags: `--port` (or `PORT`, default 2567), `--front-door <url>` (or
`SHARE_FRONT_DOOR`; only printed), `--no-build`, `--help`. The URL must be an https origin (no path).

**Free ngrok domains**: browsers see a one-time ngrok notice page ("You are about to visit…") before
the game. Visitors click through once; the front door's health check skips it with the
`ngrok-skip-browser-warning` header.

What makes this work through a tunnel (verified in code and tests):

- Cookies: an https `APP_ORIGIN` gives the `__Host-bp_session` cookie with `Secure; HttpOnly;
  SameSite=Lax; Path=/` (config.ts `cookieSecure`), whatever the tunnel speaks to the server locally.
- Origin checks: the tunnel keeps the browser's `Origin` (`https://<tunnel host>`), which equals
  `APP_ORIGIN`, so CORS and the CSRF origin check pass; nothing else is allowed.
- WebSockets: the client connects to `wss://<tunnel host>/rooms/...` (`location.origin`); ngrok and
  cloudflared forward upgrades. Room joins are authorised by short-lived signed tickets from the API.
- Client IPs: `TRUST_PROXY=1` trusts exactly one `X-Forwarded-For` hop (the local tunnel agent),
  so per-IP rate limits see the visitor's address.

### Front door (when the PC is off)

`deploy/front-door/` is a tiny static page (no build step) for Vercel or any static host. It calls
`<game>/api/health/public` (the only wildcard-CORS route: fixed body `{ok:true,name:"Build Party"}`,
`no-store`, rate-limited per IP) with a 6 s timeout. When the game is up it forwards immediately
(`location.replace`), keeping a safe same-game path from `?to=/play/<id>` or the path it was opened
at (`/join#token`, `/play/<id>`); when it is down it shows a "taking a nap" card, re-checks every
15 s and forwards by itself when the game is back. Point it at the game with
`npx pnpm@10.34.10 run front-door:config https://<your-name>.ngrok-free.dev` (writes `config.js`),
then deploy the folder (`vercel deploy --prod` inside it). Designer hooks: `#mascot`, and
`is-checking` / `is-up` / `is-down` on `<body>`. The game's CSP is unaffected (the front door is
its own origin and needs no API access beyond the health route).

## Container

The root `Dockerfile` builds the same one-process server (multi-stage: `node:22.24.0-bookworm-slim`,
pnpm 10.34.10 via corepack, `pnpm install --frozen-lockfile`, web build) and runs
`scripts/serve.ts` exactly like `pnpm start`, as the unprivileged `node` user, with
`NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=2567` and `DATA_DIR=/data` (a volume). No secrets are
baked in: `.dockerignore` excludes `.env`, `.data`, `node_modules` and build output.

```
docker build -t buildparty .
docker run --rm -p 2567:2567 --env-file .env -e APP_ORIGIN=https://your.host -e TRUST_PROXY=1 \
  -v buildparty-data:/data buildparty
```

Without `DATABASE_URL` the embedded PostgreSQL runs inside the container (non-hosted mode); for
`HOSTED=true` pass `DATABASE_URL` and the explicit providers. The image has not been built in CI yet.
