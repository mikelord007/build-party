# @buildparty/protocol

Versioned runtime schemas (Zod v4), inferred types and the pure world-state engine shared by the web
client, the Colyseus room server, the commit service and agent workers. Isomorphic TypeScript: no
Node-only or DOM-only APIs (hashing uses `globalThis.crypto.subtle`).

```ts
import { Proposal, attribute, applyProposal, detectConflicts } from "@buildparty/protocol";
```

## Conventions

| Topic | Rule |
| --- | --- |
| Units / axes | Metres, **Y-up, right-handed**. |
| Positions | `[x, y, z]` tuples; ground points `[x, z]`. |
| Rotation | Unit quaternion `[x, y, z, w]` (tolerance 1e-3). Author with `quatFromYawDeg` / `quatFromEulerYXZDeg` (degrees, intrinsic YXZ = three.js `'YXZ'`). |
| Facing | Entity front is local **+Z**. Yaw 0 faces +Z, yaw 90 faces +X: `facing = (sin yaw, 0, cos yaw)`. |
| Spaces | `transform` is **local to `parent`** (world space when `parent` is null). `bounds` is a local AABB. Use `worldTransform`, `worldBounds`, `localToWorldPoint`, `resolveAnchor` for world space. Non-uniform scale under rotation is "lossy" in `worldTransform` (like Unity's lossyScale); `worldBounds`/`localToWorldPoint` are exact. |
| Colours | `#RRGGBB` (lowercase input is normalised to uppercase). |
| Ids | Opaque slugs: 1-64 chars of `[A-Za-z0-9_-]`, starting alphanumeric. Our generators (`createId`) emit typed prefixes `ent_ op_ job_ usr_ wld_ rev_ rel_ inv_`, but schemas never require a prefix (`castle_01`, `island`, `main` are valid). |
| Hashes | `sha256:<64 lowercase hex>` over bytes; JSON documents are hashed over `canonicalHashInput(doc)` (canonical JSON, UTF-8). |
| Versioning | `schemaVersion: 1` on every persisted / top-level document. All object schemas are **strict** (unknown keys rejected). |
| Time | Persisted manifests: ISO-8601 strings. Runtime records (jobs, messages): epoch ms. The engine itself is clock-free. |

## Modules and main entry points

- `ids` – `Id` grammar, `createId(kind)`, `ContentHash`, `SCHEMA_VERSION`.
- `primitives` – `Vec3`, `Quat`, `Scale`, `Transform`, `AABB`, `Colour`, `Role`, `Action`, `can(role, action)`.
- `math` – vec3 / quaternion / TRS helpers, yaw & Euler YXZ conversions, AABB helpers.
- `entity` – `Entity` (content + `version`, `fieldVersions`, `lastEdits` per field group), `EntityContent`,
  `Material` (with named colour slots such as `wallColour`), `Assets`, `Collision` shapes, `BehaviourInstance`, `Anchor`.
- `environment` – `Environment`, `GameRules` (+ defaults). `terrain` – `TerrainDescriptor`, `TerrainEdit` (incl. the graded `ramp` kind + `rampRegion` helper), `TerrainEditRecord`.
- `paths` – the **settable path whitelist** (`resolveEntityPath`, `ENVIRONMENT_PATHS`, `RULES_PATHS`) and `fieldGroupOf`.
- `change` – `Proposal`, `ClientProposal` (what clients may send), `AttributedProposal` (server adds `actor`), `Change` ops,
  `Read` (field reads and spatial reads).
- `operation` – `AppliedOperation` / `ChangeRecord` (exact inverse data), `ValidationError`, `ConflictReport`.
- `world` – the engine:
  - `validateProposal(state, proposal, limits?, options?)` → typed errors (missing refs, cycles, extent, budgets, paths, types).
  - `detectConflicts(state, proposal, options?)` → per change / read: `clean | rebasable | conflict:value | conflict:deleted | conflict:spatial`.
  - `applyProposal(state, attributedProposal, options?)` → atomic new state + `AppliedOperation` (refuses on any conflict).
  - `invertOperation(s)` → compensating proposal; `planUndo` / `planRedo` / `recordOperation` per-user stacks.
  - `createOperationLog`, `applyProposalLogged` (idempotent by `operationId`).
  - Queries: `childrenOf`, `descendantsOf`, `worldTransform`, `worldBounds`, `resolveAnchor`, `entitiesWithinRadius`,
    `entitiesInAABB`, `findByName/Tag/Type`.
- `manifests` – `RevisionManifest`, `OperationsFile`, `WorldIndex` (`world.json`), `ReleaseManifest` (scrubbed), `Lineage`, `Checkpoint`.
- `jobs` – `JobRecord`, `JobEvent`, `transition(job, event, now)` reducer with fencing tokens, `SelectionContext` (frozen).
- `messages` – `ClientMessages` / `ServerMessages` maps, `parseClientMessage` (size check + strict parse),
  `CLIENT_MESSAGE_MAX_BYTES`, `SERVER_MESSAGE_MAX_BYTES`, `CLIENT_RATE_LIMITS`.
- `api` – HTTP DTOs (worlds, guests, invites, room ticket claims, jobs, history, saves, forks, publish, gallery, lineage tree, "Behind the world").
- `limits` – `DEFAULT_LIMITS`, `Limits` schema, `resolveLimits`, `limitsFromEnv` (`BUILDPARTY_LIMIT_MAX_ENTITIES_PER_WORLD=...`).
- `canonical` – `canonicalJson`, `canonicalHashInput`, `sha256Hex`, `contentHashOfJson`, `utf8Encode`.
- `json-schema` – `toJsonSchema(schema)` / `protocolJsonSchemas()` via Zod's native `z.toJSONSchema` (for agent tools).

## The change protocol in one paragraph

Every edit — manual drag or agent output — is a `Proposal` of ordered `changes` against a `baseRevision`,
optionally declaring the `reads` it relied on. The room server parses `ClientProposal`, attaches the
verified `actor`, runs `applyProposal` (validate → detect conflicts → apply). Entities are versioned per
**field group** (`transform`, `material`, `geometry`, `collision`, `behaviours`, `anchors`, `meta`): edits
by others to *other* groups since the base are **rebasable** (both survive); the same field changed
(`before` mismatch, or no `before` and the group changed) is **conflict:value** with both values and both
authors; a vanished target is **conflict:deleted** with retarget candidates; a spatial read whose region
gained content or terrain edits is **conflict:spatial**. Edits by the same actor (same user and job) never
count as intervening. Undo builds a compensating proposal from the `AppliedOperation`'s recorded
before/after values, so it reverts only what that operation wrote and surfaces a conflict instead of
clobbering a later edit to the same field. `set` uses `null` to remove optional members.

Prefab adds (`{ op: "add", id, parent, prefab, anchor }`) are expanded by a server-supplied
`PrefabResolver`; the applied record stores the expanded entity so undo/redo never needs the registry.

Terrain edits are kept as an ordered edit list (`state.terrain.edits`) replayed over the generator output
by `@buildparty/simulation`; undo removes an edit from the list (`terrain.revert`) rather than
subtracting heights, so later overlapping edits are preserved.

## Scripts

`build` (tsc → `dist/` with declarations), `typecheck`, `test` (vitest).
