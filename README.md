# Build Party

Four friends open one link, walk around a shared 3D island as avatars, point at things and tell
their own AI agents what to build. Then they press Play, run a round, save it, fork it, publish it
and let other people remix it.

![Four friends in one world](docs/screens/four-friends.png)

Build Party is a pnpm TypeScript workspace: a React + PlayCanvas web client, an authoritative
Colyseus room server with a Node API and agent orchestrator, PostgreSQL, and
[Archil](https://archil.com) disks and sandboxes for world storage, branching and tool execution.

## Quick start

Requires Node 22.14 or newer on PATH (the workspace pins and downloads Node 22.24 for its own
scripts) and nothing else: PostgreSQL is embedded in development.

```
npx pnpm@10.34.10 run setup     # install, build, migrate, seed the "Dragon Keep" example world
npx pnpm@10.34.10 dev           # server on :2567, web on http://localhost:5173
```

With no `.env`, the app runs in a clearly labelled **local dev mode**: worlds on this machine's
disk, a scripted fixture planner instead of a model, and the built-in procedural 3D generator. The
HUD shows `LOCAL` and `FIXTURE AI` badges in that mode; nothing in it is presented as an AI or
Archil result. More run modes (single-process production, reverse proxy, LAN testing) are in
[`docs/running.md`](docs/running.md).

## Provider setup

Copy `.env.example` to `.env` (git-ignored). Every variable is documented there.

| Feature | Variables | Where to get the key |
|---|---|---|
| Archil world disks, sandboxes, checkpoints, branches | `STORAGE_PROVIDER=archil`, `ARCHIL_API_KEY`, `ARCHIL_REGION` (e.g. `aws-us-east-1`) | Archil console → API keys |
| Claude agents | `AI_PROVIDER=anthropic`, `ANTHROPIC_API_KEY`, optional `AI_MODEL` (default `claude-opus-5-5`), `AI_FAST_MODEL`, `AI_EFFORT` | console.anthropic.com → API keys |
| OpenAI agents (optional) | `AI_PROVIDER=openai`, `OPENAI_API_KEY`, `AI_MODEL` | platform.openai.com |
| Meshy text-to-3D (optional) | `ASSET_PROVIDER=meshy`, `MESHY_API_KEY` | meshy.ai → API settings |
| Livepeer Agent detailed 3D models, e.g. Tripo (optional; players opt in under Settings) | `ASSET_PROVIDER=livepeer`, `LIVEPEER_CLIENT_ID` (your hosted client metadata URL), then `pnpm livepeer:login`; caps `LIVEPEER_MAX_USD_PER_BUILD` (0.50), `LIVEPEER_DAILY_CAP_USD` (5) | No key: browser sign-in at agent.livepeer.org (OAuth); see docs/running.md "Detailed 3D models (Livepeer Agent)" |

Keys stay on the server. They are never sent to the browser, to the model, or into sandboxes;
`npx pnpm@10.34.10 run scan:secrets -- --build` checks the built bundle for them.

## Cost controls

- Per-user and per-world daily generation quotas, per-user / per-world / global job concurrency
  limits, and daily spend caps per user and globally (`QUOTA_*`, `JOB_CONCURRENCY_*`,
  `DAILY_SPEND_CAP_*`).
- A request estimated above `HIGH_COST_CONFIRM_USD` or `HIGH_COST_CONFIRM_GENERATIONS`, and every
  "show me alternatives" fan-out, is refused with the estimate until the person confirms it.
- Simple edits ("make only the left one blue") go to the cheaper fast model; the long system
  prompt is cached. In our live run a full five-prompt session cost about $0.21 of Claude usage.
- Seeding and the test suites always use the fixture planner and spend nothing. Live tests are
  opt-in (`FULL_LIVE=1` and friends).

## How a prompt becomes part of the world

```
 Browser (React + PlayCanvas)                 Server (one process per world shard)
 ───────────────────────────                  ─────────────────────────────────────
 "build a castle on that hill"
   + what I'm pointing at, where I stand ──►  POST /api/worlds/:id/jobs
                                               │  quotas, spend caps, high-cost gate
                                               ▼
                                              Orchestrator
                                               │  1. plan      Claude (or fixture planner): strict tool
                                               │               schema, world context passed as data
                                               │  2. resolve   placement clear of avatars, terrain edits
                                               │               (flatten, ramp, path)
                                               │  3. build     worker tools in an Archil sandbox with the
                                               │               world mounted read-only: generateStructure,
                                               │               composePrefab, scatterInstances, validateAsset,
                                               │               renderPreview, simulate (entrance usable?)
                                               │  4. repair    failed checks go back to the model, bounded
                                               ▼
   ghost preview, progress steps      ◄──     job events (SSE)
                                               ▼
                                              Commit service (the only writer)
                                               │  blobs → immutable manifest → advance branch head with a
                                               │  fencing token + outbox, in one transaction
                                               ▼
   everyone's world updates, ordered  ◄──     Colyseus room: edit.committed
   my Undo covers my agent's work             PostgreSQL head is authoritative; files live on the Archil disk
```

Edits by people go through the same commit service. Two edits to the same thing are classified
(clean, rebasable, value conflict, deleted, spatial) and real conflicts get a card for the people
involved. Undo is a compensating change to your own operations and survives a refresh.

## How Archil is used

| Need | Archil feature | Notes |
|---|---|---|
| Durable world files | One disk per world; content-addressed blobs and immutable manifests written through the object API | A write is committed when the call returns; the PostgreSQL head decides which manifest is current |
| Running tools on untrusted input | Sandboxes with the world disk mounted read-only | No control-plane key and no env enter the sandbox; outputs are hash-checked on import |
| Named saves | Checkpoints taken with the `archil` CLI inside a warm sandbox (there is no SDK call for this) | About 1 s when the sandbox is warm |
| Fork World, member remix | `disk.createBranch`, read and written through the branch's own bucket | The parent is verified byte-identical afterwards |
| Alternatives | `sandbox.fork()` per variant | Forks cannot carry mounts, so each fork is fed a pinned snapshot |
| Publish | A scrubbed release copied to its own location; non-member remix copies the release to a new disk | |

Limits we hit and designed around: sandbox mounts cannot select a branch; `conditional` mounts are
last-write-wins rather than single-writer (so a database lease with fencing tokens is the writer
lock); a reused sandbox caches directory listings (we run `archil invalidate-cache` before reading
a new revision); individual branches and checkpoints cannot be deleted or merged. Details and
timings: [`docs/probes/archil.md`](docs/probes/archil.md), [`docs/perf/branching.md`](docs/perf/branching.md),
[`docs/perf/agent-path.md`](docs/perf/agent-path.md).

## What you can build and play

Behaviours are validated data, not code: events, predicates, state and a closed set of actions,
compiled and run by a budgeted deterministic interpreter on the server.

- **Structures and scenery:** 26 procedural recipe kinds and 75 prefabs (castles with usable
  entrances, houses, towers, bridges, forests, tracks, farms, rides), plus anything else assembled from basic shapes (a simple low-poly
  version, built without any 3D service). Detailed models come from Meshy or from Tripo through
  Livepeer when one is configured; generated models are simplified to a game-sized mesh before
  they enter a world.
- **Vehicles:** anything the agent builds that you would ride or drive (car, tractor, boat,
  plane and 12 more kinds) is drivable: walk up, press E, steer with WASD. Each kind has its own
  speed and handling; boats stay on water.
- **Terrain:** raise, lower, flatten, ramp and path edits, by brush or by agent.
- **Game templates:** drawbridge, patrolling creature, friendly mount (horse, boat, dragon with
  flight), treasure hunt, frozen lake, race, obstacle course, farm, amusement ride, NPC quest,
  team capture.
- **Rounds:** lobby → countdown → active → results, server-authoritative scores, rematch and
  return to build.
- **Co-creation:** personal agents per player, spatial context from pointing, clarification
  questions with numbered candidates, conflict cards, per-player undo, "Behind the world" panel
  with the real jobs, sandboxes, artifacts and ancestry.
- **Saving and sharing:** history with named saves, visit / compare / restore (owner), Fork World,
  bring things from one world to another with attribution, alternatives, publish (private, link,
  public), gallery with composed cover shots, play links for strangers, remix and a lineage tree.
- **Look and sound:** restyle a whole world by prompt ("make it sci-fi"), and 20 synthesised
  music tracks plus ambience and effects, all generated in the browser with no audio files.
- **Hosting a demo from your own PC:** `pnpm share` runs the game behind an ngrok address, and
  the static page in `deploy/front-door` forwards visitors to it or shows a "taking a nap" page
  while the PC is off. See `docs/running.md`.

## Repository layout

| Path | What |
|---|---|
| `apps/web` | React + Vite client, PlayCanvas engine layer, HUD, agent UI, play client, audio, e2e specs |
| `apps/server` | API, auth, Colyseus rooms, commit service, orchestrator, AI providers, branching, publish, gateway, migrations |
| `apps/worker` | The fixed tool set that runs in sandboxes |
| `packages/protocol` | Schemas for entities, changes, messages, API, limits; the world engine |
| `packages/simulation` | Deterministic terrain, placement, Rapier physics, character and mount movement |
| `packages/procgen` | Procedural models, GLB writer, preview renderer |
| `packages/game-sdk` | Behaviour compiler, interpreter, round engine, templates |
| `packages/archil` | Storage and sandbox providers (Archil and local) |
| `probes/`, `docs/probes/` | API probes and what they established |
| `scripts/` | `dev`, `setup`, `serve`, `scan-secrets` |

## Verification

```
npx pnpm@10.34.10 run typecheck
npx pnpm@10.34.10 run test                                   # all packages, serial
npx pnpm@10.34.10 --filter @buildparty/web run build
npx pnpm@10.34.10 e2e                                        # multi-browser specs against a real server
npx pnpm@10.34.10 run scan:secrets -- --build                # built bundle contains no secrets
```

Live checks (need keys, spend a little, create and remove tiny `bp-test-` resources):

```
FULL_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/full-live.test.ts
```

Results, evidence and what was not verified are recorded in
[`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md) (the acceptance table, with the mode each row ran in),
[`docs/security/REPORT.md`](docs/security/REPORT.md), [`docs/perf/`](docs/perf) and
[`docs/design/review/REVIEW.md`](docs/design/review/REVIEW.md).

## Demo script (about five minutes)

1. Run `setup` and `dev`, open the printed link, and open "Dragon Keep" from the gallery to show a
   published world a stranger can play.
2. Create a world. Copy the invite link into three more browser windows; walk around together.
3. Point at the hill: "build a castle on that hill". Watch the steps and the ghost preview; walk in
   through the gate.
4. In another window, at the same time: "have a dragon circle the castle", then "make it friendly
   so I can ride it". Ride it.
5. "Add two towers by the gate", then "make only the left one blue".
6. Two people recolour the same tower: resolve the conflict card. Undo your own change.
7. "Hide five chests around the island" and press Play: run a treasure hunt round, see results.
8. Open History: name a save, visit it, Fork World, change something in the fork and show the
   parent is untouched. Bring something back with attribution.
9. Ask for "a house here, show me 3 alternatives", confirm the cost, preview one, choose it.
10. Publish with a link; open the link in a private window; press Remix. Open "Behind the world".

## Feature matrix

| Feature | Local dev mode | Live providers |
|---|---|---|
| Shared world, avatars, invites, presence, reconnect | yes | yes |
| Agent builds | Fixture planner (scripted, labelled) | Claude: verified live. OpenAI: implemented, not run live (no key) |
| 3D models | Procedural generator | Meshy: implemented, not run live (no key). Livepeer Agent: tool shapes from one live run, adapter tested against a fake; sign-in not run end to end |
| World storage | Local disk | Archil: verified live |
| Tool sandbox | Local child process, not an OS boundary | Archil sandbox: verified live |
| Named saves | Local snapshot | Archil checkpoint: verified live |
| Fork, import, publish, remix | Local copies | Archil branches and disks: verified live |
| Alternatives | Local parallel runners | Archil `sandbox.fork()`: verified live |
| Gameplay rounds and templates | yes | yes (same server code) |

## Known limitations

- One server process owns a world's room and commit lease. Rate limits, the room bus and the
  outbox relay are per process; multi-process deployment needs a shared database and storage and
  has not been tested.
- Local dev mode does not isolate tools at the OS level. Use Archil mode for untrusted users.
- OpenAI and Meshy adapters have never run against the real services. The Blender-based
  optimisation path and the worker Dockerfile are unbuilt; the worker runs from its JS bundle.
- Performance was measured with software rendering only (see `docs/perf`); real-GPU numbers are
  not measured.
- Archil cannot delete individual branches or checkpoints, so old ones accumulate on a disk.
- The moat is visual only; boats sail the lake but not the moat.
- Recovery links are shown to the owner to copy; no email provider is wired in.

## Asset licences

- **Fonts:** Fredoka, Figtree and JetBrains Mono, all SIL Open Font License 1.1, self-hosted.
- **Logo and brand marks** (`apps/web/public/brand`): original work made for this project.
- **3D models, textures and terrain:** generated procedurally by `packages/procgen` and
  `packages/simulation`; no third-party model or texture files are shipped.
- **Audio:** synthesized at runtime with the Web Audio API; no sample files are shipped.
- **Libraries:** PlayCanvas (MIT), Colyseus (MIT), Rapier (Apache-2.0), React (MIT) and the other
  dependencies listed in the lockfile under their own licences.
