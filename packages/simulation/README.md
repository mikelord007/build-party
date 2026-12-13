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

## Not here yet: character movement / physics

Character movement, collision response and vehicles are intentionally **not** implemented. A separate
probe is choosing between Rapier and a custom solver. Collision-shape *types* live in the protocol
(`Collision`, `CollisionShape`); the solver will consume them and the heightfield from this package.

## Scripts

`build` (tsc → `dist/`), `typecheck`, `test` (vitest). Tests resolve `@buildparty/protocol` to its sources,
so they do not depend on build order; `build` needs the protocol built first (`pnpm -r build` is topological).
