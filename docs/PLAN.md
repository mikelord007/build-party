# Build Party — implementation plan

Source of truth for scope is the product brief. This file is the working build order and the
ownership map used to coordinate parallel work. Update the status column as milestones land.

## Toolchain (verified on the dev machine)

| Tool | Version | Note |
|---|---|---|
| Node.js | 22.14.0 | Archil `disk` SDK wants 22.19+; the SDK is only loaded when `STORAGE_PROVIDER=archil` |
| pnpm | 10.34.10 | via `npx pnpm` / corepack (`packageManager` field) |
| Git | 2.49 | |
| Docker, psql, Blender | not installed | local PostgreSQL comes from the `embedded-postgres` package; Blender lives in the worker image |

## Workspace layout

```
apps/web        React + Vite + standalone PlayCanvas client
apps/server     API, auth, orchestrator, Colyseus rooms, commit service, asset gateway
apps/worker     Tool runner: procedural geometry, GLB export, validation (runs locally or in an Archil sandbox)
packages/protocol    Versioned Zod schemas: entities, proposals, room messages, jobs, manifests
packages/simulation  Deterministic shared sim: terrain, collision, character movement, seeded RNG
packages/game-sdk    Behaviour graph language, compiler, budgeted interpreter, round rules
packages/procgen     Seeded parametric generators + GLB writer + curated prefab library
packages/archil      Storage/sandbox provider interface, Archil adapter, local adapter, contract tests
probes/*             Standalone integration probes (not part of the workspace)
docs/                Plan, probe results, design spec
```

## Ownership rules (from the brief, enforced in code)

- Browser renders; the room decides what happened; the orchestrator plans and runs jobs;
  only the commit service publishes a revision.
- Agents emit typed proposals with explicit reads/writes; the room validates and applies atomically.
- Database head points at an immutable manifest; every file needed to rebuild a revision is on the world disk.

## Milestones

| # | Milestone | Status |
|---|---|---|
| 1 | Probes: PlayCanvas + runtime GLB, Colyseus typed join, model structured output, Archil smoke | in progress |
| 1 | Brand: logo, tokens, experience design spec | in progress |
| 1 | Protocol schemas, simulation core, storage interface | in progress |
| 2 | Shared world: two browsers walk, select, move, reconnect; authoritative collision, persistence, undo | pending |
| 3 | Agent path: prompt → plan → worker geometry job → validated commit → appears in both browsers | pending |
| 4 | Co-creation: four users, independent jobs, conflicts, compound edits, cancel/retry, private memory | pending |
| 5 | Gameplay: SDK, scenario suite, Build/Play, rounds, mounts, audio | pending |
| 6 | Branching and publishing: alternatives, history, checkpoints/branches, imports, gallery, lineage | pending |
| 7 | Polish and verification: reconnects, mobile, a11y, perf, docs, line-by-line audit | pending |

## Credentials needed for live provider runs

| Variable | Unlocks | Where to get it |
|---|---|---|
| `ARCHIL_API_KEY`, `ARCHIL_REGION` | Real managed disks, sandboxes, checkpoints and branches | https://console.archil.com |
| `ANTHROPIC_API_KEY` | Personal agents planning with Claude | https://console.anthropic.com |
| `OPENAI_API_KEY` (optional) | Alternative agent provider | https://platform.openai.com |
| `MESHY_API_KEY` (optional) | Text/image to 3D | https://www.meshy.ai (API settings) |

Without them the app runs in clearly labelled local mode (`STORAGE_PROVIDER=local`,
`AI_PROVIDER=fixture`, `ASSET_PROVIDER=procedural`) and the cloud paths are covered by contract tests only.
