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
  - `applyTerrainEdit` / `applyTerrainEdits` (raise / lower / flatten / smooth / paint / ramp, circle or polygon, falloff).
    `ramp` is an inclined flatten: inside `region` each sample blends (by `strength` x region weight) towards
    `rampHeightAt(from, to, x, z)` — the height of the straight grade line `from` -> `to` (`[x, y, z]` each) at
    the sample's projection onto it, clamped to the ends — so the running grade is
    `|to.y - from.y| / horizontal length`. Only `+ - * / min max` (deterministic; golden-tested). Build the
    usual rectangle with the protocol's `rampRegion(from, to, width, falloff, extendStart)` (full-weight core
    exactly `width` wide over from..to).
  - `encodeHeightfield` / `decodeHeightfield`: little-endian, 32-byte header (`BPHF`, version, flags,
    resolution, size, sea level), f32 heights, optional u8 paint layer — hash the bytes for content addressing.
  - `surfaceAt(hf, x, z, env)` → `grass | sand | rock | snow | water | ice | dirt`.
- `placement` – `findClearArea`, `scatterPoints` (seeded Poisson disc in a circle / ring / polygon / rect with
  keep-outs, corridors, obstacles and ground rules), `approachCorridor` (keep an entrance approach clear),
  `obstaclesFromWorld`, `relativePosition` (behind / in front of / left of / right of, viewer or object frame),
  `snapToGround`, `footprintHeightRange`, `isWalkable`, `isUnderwater`, `findSafeSpawn`,
  `planApproachRamp(hf, start, dir, opts)` (march a grade line of `maxGradeDeg`, default 16, from an entrance
  until it meets ground that stays walkable for `runout` m; returns the `ramp` edit, or null when already flush).

- `physics` – Rapier 0.21 (WASM, `initPhysics()` once) fixed-step world shared by client prediction and the
  room server:
  - `PhysicsWorld`: heightfield + entity colliders (`syncFromWorldState` honours `pending` entities, which
    never collide, `collision.kinematic`, and `environment.lakeFrozen` true / false / `"auto"`), queries
    (`raycast`, `overlapShape`, `isCapsuleFree`, `canReach`, `closestWalkablePoint`, `liquidLevelAt`,
    `safeSpawn`, kill plane).
  - Ice: when frozen, the lake is **one axis-aligned cuboid** (`LAKE_ICE_ID`) whose single flat top face is the
    lake surface (`landmarks.lakeSurface`), centred on `landmarks.lakeCentre`, half-extent `1.05 × lakeRadius`
    (its corners sit inside the raised bank on generated islands); the sea freezes as one big cuboid
    (`SEA_ICE_ID`) at sea level. Ice friction 0.05 → traction ≈ 0.08. (The old 48-gon convex-hull slab caused
    dead stops and 25 cm dips mid-lake.)
  - Rapier KCC workarounds in `moveCapsule` / `probeGround` / `stepCharacter`: a grounded move whose downward
    component gets rejected with no wall contact is retried flat (snap keeps the feet down); a ground probe
    that misses a flat face is retried 1 cm higher; feet that sank a few cm into walkable ground are lifted
    back to the skin offset (`GroundProbe.signedDistance`). Residual KCC skin jitter on flat ground is a few
    cm (rarely a single-tick ~5 cm autostep hop).
  - Character controller `stepCharacter` (walk / sprint / jump / fly / swim / wade, slopes, steps, ice traction,
    moving-platform carry, depenetration), mounts / vehicles (`stepMount`, `DRAGON_DEF`, `HORSE_DEF`, `KART_DEF`,
    safe `dismount`), NPC steering (`seek`, `followPath`, `orbit`, `followEntity`, `stepNpc`), `TriggerTracker`.
  - Flight input (`MoveInput` = the movement part of protocol `PlayerInput`): `flyUp` (or `flyVertical > 0.5`)
    takes off when `canFly`; vertical control is `flyVerticalAxis(input)` = optional analog `flyVertical`
    ∈ [-1, 1] when sent, else legacy `(flyUp || jump) − flyDown`; with no move and a 0 axis velocity damps to
    zero at `flyAccel` (25 m/s²) and the flyer holds its altitude exactly. `flyHover: true` brakes all velocity at
    `flyHoverBrake` (60 m/s², ignoring move / climb input) and holds position; it never starts flight. Descend
    (`flyVertical < -0.5`, or `flyDown` without `flyVertical`) onto the ground to land. Flying mounts
    (`DRAGON_DEF`, `stepMount`) use the same inputs: the axis is the pitch command (0 auto-levels, so level
    flight holds altitude; > 0.5 takes off; < -0.5 near the ground lands) and `flyHover` brakes the dragon to
    a standstill (`FlyerDef.hoverBrake`, default 3 × thrust) and holds its position.
  - `InputValidator` (server): increasing `seq`, `dt` in [0.25, 2] × tick, time budget (anti speed-hack),
    finite axes, and rejects `flyVertical` that is not a finite number in [-1, 1] or `flyHover` that is not a
    boolean (`fly-input-invalid`).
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

Tests assert on simulated ticks and state only, never on wall-clock time, so they hold under CPU
contention (e.g. alongside the server suite). `vitest.config.ts` sets a 120 s per-test timeout as a pure hang
guard (the 5 s default timed out the determinism / bench / island scenarios on a busy machine). The
micro-benchmark (`physics-determinism-bench.test.ts`) prints its timings; it enforces the tick budget only with
`BP_BENCH_STRICT=1`. The root `test` / `typecheck` scripts run packages one at a time
(`--workspace-concurrency=1`). `physics-ice-flight.test.ts` covers the whole-lake ice crossing (4 island
seeds × 8 headings) and hover / analog flight / validator rules.
