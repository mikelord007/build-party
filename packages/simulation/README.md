# @buildparty/simulation

Deterministic shared simulation core used by the client, the room server and agent workers:
seeded RNG and noise, the island heightfield (generation, sampling, raycasts, region edits, binary
encoding, surface types), geometry helpers and placement reasoning for agent tools. Pure isomorphic
TypeScript; depends only on `@buildparty/protocol`. Conventions (metres, Y-up, right-handed, +Z front,
`[x, y, z]`, ground points `[x, z]`) are the protocol's.

## Determinism

Generation and edits are bit-for-bit reproducible across browsers, Node and workers: integer hashing via
`Math.imul`, xoshiro128** seeded through splitmix32, and only IEEE-exact float operations
(`+ - * /`, `sqrt`, `floor`, `min/max/abs`) in generation paths — never `Math.sin/cos/exp/pow`.
Tests pin golden RNG outputs and the SHA-256 of generated grids; changing generator output requires
bumping `generator.version` in the protocol's `TerrainDescriptor`.

## Modules

- `rng` – `createRng(seed)` (`nextU32`, `float`, `int`, `range`, `bool`, `pick`, `shuffle`, `fork`, `getState`),
  `derive(seed, label)`, `hashString`, `mix32`, `valueNoise2`, `gradientNoise2`, `fbm2`.
- `math` – re-exports the protocol's vec/quat/TRS helpers, plus AABB/OBB utilities, `rayAABB`, `rayOBB`,
  `pointInPolygon`, `distanceToSegmentSq`, `segmentsIntersect`, circle tests, `smoothstep`.
- `terrain` –
  - `generateTerrain(descriptor)` → `{ heightfield, features, landmarks }` for `island | flat | floatingIsland`;
    `buildTerrain(descriptor, editRecords)` replays the world's edit list.
  - Landmarks measured from the heights: `hilltop`, `lakeCentre`, `lakeSurface`, `villageSite`, `forestSites[]`,
    `beach[]`, `spawn`.
  - `heightAt` (bilinear), `normalAt`, `slopeAt` / `slopeTanAt`, `raycastTerrain(origin, dir, maxDist)`.
  - `applyTerrainEdit` / `applyTerrainEdits` (raise / lower / flatten / smooth / paint, circle or polygon, falloff).
  - `encodeHeightfield` / `decodeHeightfield`: little-endian, 32-byte header (`BPHF`, version, flags,
    resolution, size, sea level), f32 heights, optional u8 paint layer — hash the bytes for content addressing.
  - `surfaceAt(hf, x, z, env)` → `grass | sand | rock | snow | water | ice | dirt`.
- `placement` – `findClearArea`, `scatterPoints` (seeded Poisson disc in a circle / ring / polygon / rect with
  keep-outs, corridors, obstacles and ground rules), `approachCorridor` (keep an entrance approach clear),
  `obstaclesFromWorld`, `relativePosition` (behind / in front of / left of / right of, viewer or object frame),
  `snapToGround`, `footprintHeightRange`, `isWalkable`, `isUnderwater`, `findSafeSpawn`.

- `physics` – Rapier 0.21 (WASM, `initPhysics()` once) fixed-step world shared by client prediction and the
  room server:
  - `PhysicsWorld`: heightfield + entity colliders (`syncFromWorldState` honours `pending` entities, which
    never collide, `collision.kinematic`, and `environment.lakeFrozen` true / false / `"auto"`), lake / sea ice
    (a flat polygon slab, snag-free), queries (`raycast`, `overlapShape`, `isCapsuleFree`, `canReach`,
    `closestWalkablePoint`, `liquidLevelAt`, `safeSpawn`, kill plane).
  - Character controller `stepCharacter` (walk / sprint / jump / fly / swim / wade, slopes, steps, ice traction,
    moving-platform carry, depenetration), mounts / vehicles (`stepMount`, `DRAGON_DEF`, `HORSE_DEF`, `KART_DEF`,
    safe `dismount`), NPC steering (`seek`, `followPath`, `orbit`, `followEntity`, `stepNpc`), `TriggerTracker`.
  - Kinematic movers: `setKinematicTarget` / `releaseKinematic` / `isDriven` / `getAuthoredPose` — driven
    colliders keep their gameplay pose across authored syncs and carry or push characters; tween helpers in
    `movers` (`hingePose`, `periodicPose`, `poseAt`, `tweenDone`).
  - Gameplay overlay hooks: `setEnvironmentOverlay` (transient weather / lake ice layered over the authored
    environment; thawing relocates registered characters to safe ground), `setSuppressed(id)` (collected /
    removed-for-the-round entities stop colliding, never deleted), `upsertEntity(..., { runtime: true })`
    (gameplay-spawned colliders that authored syncs keep).
  - `dynamic`: `DynamicRegistry` of gameplay objects (NPCs, mounts, vehicles, spawned pickups) with compact
    packed state (`packDynamic` / `unpackDynamic`, `hashDynamic`) and `DynamicInterpolator` for clients.

Gameplay rules (behaviours, rounds) live in `@buildparty/game-sdk`, which drives these hooks.

## Scripts

`build` (tsc → `dist/`), `typecheck`, `test` (vitest). Tests resolve `@buildparty/protocol` to its sources,
so they do not depend on build order; `build` needs the protocol built first (`pnpm -r build` is topological).
