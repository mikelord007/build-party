# Security and limits verification report

Acceptance row **security/limits**. Every check runs against a real server instance in local mode (embedded PostgreSQL, local disk storage, fixture planner or a fake Messages API, real Colyseus rooms through the real SDK) unless stated otherwise. Each refusal test also asserts state is unchanged (scores, inventory, round state, head revision in memory and DB, manifest hash, entity set, membership, job rows, files on the world disk — as relevant).

Legend: **pass** = already correct, test added; **fixed** = hole found, fixed, test added; **fail** = open; **n/a** = does not apply.

Evidence abbreviations (in `apps/server/test/` unless a path is given): G = `security-gameplay.test.ts`, A = `security-authz.test.ts`, P = `security-patches.test.ts`, I = `security-imports.test.ts`, J = `security-jobs.test.ts`, W = `security-web.test.ts`, S = `security-secrets.test.ts`, X = `security-sandbox.test.ts`, SEC = `security.test.ts`, Q = `quotas.test.ts`. Test names quoted by prefix.

## Summary

| Area | Checks | pass | fixed | fail | n/a |
|---|---|---|---|---|---|
| 1. Forged gameplay results | 5 | 4 | 1 | 0 | 0 |
| 2. Unauthorised edits / access | 9 | 8 | 1 | 0 | 0 |
| 3. Malformed patches | 11 | 5 | 6 | 0 | 0 |
| 4. Invalid imports / uploads | 8 | 4 | 4 | 0 | 0 (4.g partly) |
| 5. Over-budget jobs / injection | 12 | 7 | 5 | 0 | 0 |
| 6. Web hygiene | 15 | 14 | 1 (hardening) | 0 | 0 |
| 7. Secrets | 9 | 7 | 2 | 0 | 0 |
| 8. Sandbox boundary | 9 | 8 | 1 | 0 | 0 |
| **Total** | **78** | **57** | **21** | **0** | **0** |

Full server suite at the end of this work: 48 files / 319 tests passed, 5 files / 11 tests skipped, typecheck clean.

## 1. Forged gameplay results (server-authoritative)

| id | check | result | evidence |
|---|---|---|---|
| 1.a | Made-up client types (`score.set`, `round.finish`, `pickup`, `inventory.add`, …) and server→client types sent by a client (`game.event`, `game.inventory`, `round.state`, `role.update`) are struck; scores, inventory, round, head, roles unchanged; nothing relayed | pass | G › "1.a made-up and server->client message types …" |
| 1.b | `round.start/end/return`/restart from player or spectator refused | pass | G › "1.b real round types from roles that may not control rounds …" |
| 1.c | Real types with forged fields (score, userId, winner, position, `dt`, chat `from`, presence `userId`) fail strict parsing | pass | G › "1.c real types with forged payloads …" |
| 1.d | Pickups out of reach → `outOfReach`; unknown target no-op; a chest scores once | pass | G › "1.d pickup claims: …" |
| 1.e | Spectator cannot score via interact/pickups/triggers/checkpoints | **fixed** | G › "1.e a spectator (observe-only role) cannot claim pickups / score …" |

## 2. Unauthorised edits and access

| id | check | result | evidence |
|---|---|---|---|
| 2.a | Player, spectator, link-visibility non-member: propose/undo/redo/resolve/reserve refused; stranger on private world 404 | pass | A › "2.a player / spectator / non-member …" |
| 2.b | Undo only reverts the sender's own operations; smuggled `actor` rejected | pass | A › "2.b undo only ever reverts the sender's own operations …" |
| 2.c | `role.update` room message ignored; REST role change/owner removal/transfer/invites/visibility by non-owners 403 | pass | A › "2.c role escalation: …" |
| 2.d | Proposal naming another world/branch → `invalid`/`wrongWorld`; neither head moves | pass | A › "2.d a proposal for another world or branch …" |
| 2.e | Removed while connected: kicked 4403, next edit not committed, new ticket 404, reconnect refused | pass | A › "2.e removed while connected: …" |
| 2.f | Ticket/seat reservation minted before removal or demotion re-checked at the actual join | **fixed** | A › "2.f a ticket / seat reservation minted BEFORE removal or demotion …" |
| 2.g | Forged-key, tampered, expired, not-yet-valid, replayed tickets rejected 4401 at the real join; `/matchmake` 404 | pass | A › "2.g forged / tampered / expired / replayed tickets …" |
| 2.h | Another user's/world's job: read, list, events JSON, events SSE, cancel, answer, retry, decision → 404; nothing changes | pass | A › "2.h/2.i jobs (read, list, events JSON + SSE, …) …" |
| 2.i | Agent thread and usage always the caller's own (`?ownerId`/`?userId` ignored) | pass | same test as 2.h |

## 3. Malformed patches

| id | check | result | evidence |
|---|---|---|---|
| 3.a | 15 schema-invalid proposal variants + engine-invalid (wrong world, future base) | pass | P › "3.a schema-invalid proposals are rejected …" |
| 3.b | >256 KiB refused, >512 KiB closes only that socket, change-count budgets | pass | P › "3.b oversized payloads …" |
| 3.c | NaN/±Infinity/1e308/-1e309 over msgpack; out-of-world coords → `outOfBounds` | pass | P › "3.c NaN / ±Infinity / 1e308 / -1e309 / out-of-world coordinates …" |
| 3.c′ | Trusted commit seam (agents/imports) refuses non-finite numbers without throwing | **fixed** | P › "3.c the trusted commit seam (agents / imports) refuses non-finite numbers …" |
| 3.d | Entity cap 5000: the 5001st refused (`budgetExceeded`) | pass | P › "3.d entity count: the world cap (5000) holds …" |
| 3.e | Deep nesting (40–5000 levels) refused; room keeps working | **fixed** | P › "3.e deep nesting …" |
| 3.f | `__proto__`/`constructor`/`prototype` in entities, params, anchors, set paths, reads, message types; `Object.prototype` not polluted | **fixed** | P › "3.f prototype-pollution keys …" |
| 3.g | Raw/undecodable frames and binary payloads: sender dropped/refused, others unaffected | pass | P › "3.g raw / undecodable frames …" |
| 3.h | Behaviour docs: unknown actions, over-budget/unbounded loops, deep nesting, missing references never run | **fixed** | P › "3.h invalid behaviour documents …" |
| 3.i | Duplicate `operationId` with different payload returns the original result, applies nothing | pass | P › "3.i duplicate operationId replay …" |
| 3.j | Inherited-member set paths → `pathNotSettable`, never a thrown commit | **fixed** | P › "3.j commit seam: inherited-member paths …" |

## 4. Invalid imports and uploads

| id | check | result | evidence |
|---|---|---|---|
| 4.a | Import from an unreadable world → 404 (no existence leak) | pass | I › "4.a import from a world the caller cannot read …" |
| 4.b | Remix off → 403; private/unpublished release → 404; apply re-checks access | pass | I › "4.b releases: remix off -> 403 …" |
| 4.c | Hashes/objects/versions outside the source manifest → 404 (import and gateway) | pass | I › "4.c hashes / objects / versions outside the source manifest …" |
| 4.d | Tampered blob on disk: gateway refuses, import → `integrityError`, nothing copied | **fixed** | I › "4.d tampered blob on disk …" |
| 4.e | Path traversal (`../`, `%2e%2e`, `%5C`, absolute, NUL) on gateway, import, upload routes | pass | I › "4.e path traversal …" |
| 4.f | Wrong content types: non-JSON 415; mime/bytes mismatch, SVG, HTML, GIF, GLB-as-image 400 | pass | I › "4.f wrong content types …" |
| 4.g | Bad GLB rejected by validator and storage magic check, nothing written. No user GLB upload route exists; models arrive only via provider ingest (`meshy.test.ts`) | **fixed** (partly n/a) | I › "4.g a GLB that fails validation is rejected …" |
| 4.h | Oversized thumbnails/bodies 413/400; bad cover refs refused before anything is written | **fixed** | I › "4.h oversized uploads …" |

## 5. Over-budget jobs and prompt injection

| id | check | result | evidence |
|---|---|---|---|
| 5.a1 | Per-user concurrency → 429 `concurrencyUser` | pass | J › "per-user concurrency: a second active job is refused …" |
| 5.a2 | Retrying a failed job re-checks concurrency | **fixed** | J › "retrying a failed job re-checks concurrency …" |
| 5.a3 | Per-user daily generations → 429 `dailyGenerationsUser` | pass | J › "per-user daily generations …" |
| 5.a4 | Per-user daily spend cap on submits and retries | **fixed** | J › "per-user daily spend cap: new submits AND retries …" |
| 5.a5 | Per-world/global concurrency, per-world daily, global spend | pass | Q › "per-world and global concurrency hold under concurrent submits …" |
| 5.b1 | `confirmHighCost` on another user's/world's job (retry/answer/decision/cancel) → 404/409 | pass | J › "retry/answer/decision/cancel with confirmHighCost on another user's job …" |
| 5.b2 | "Adjust" follow-up does not inherit the high-cost confirmation | **fixed** | J › "an 'adjust' follow-up does not inherit …" |
| 5.b3 | Unconfirmed high-cost submit 402; post-plan cost gate | pass | Q › "a high-cost submit needs confirmHighCost …", "a plan with more generations …" |
| 5.c1 | Alternatives fan-out above cap / unconfirmed / by a player refused | pass | J › "count above maxFanout / schema max …" |
| 5.c2 | Alternatives daily cap holds under concurrent requests | **fixed** | J › "the per-user daily cap holds under concurrent requests …" |
| 5.d | Oversized prompt/answer/adjust (>2000) and chat (>280) refused or dropped | pass | J › "an oversized prompt, clarification answer or adjust prompt …", "an oversized team chat message is dropped …" |
| 5.e | Injection text in entity names stays quoted data inside the delimited world-context block; exactly the validated tool set offered; unknown tool/bad args → `unknownTool`/`invalidInput`; no commit | **fixed** | J › "world content is delimited data …" |

## 6. Web hygiene

| id | check | result | evidence |
|---|---|---|---|
| 6.a | CSRF: every registered POST/PATCH/PUT/DELETE route (enumerated programmatically) refuses cookie auth with no/bad/`null` Origin or bad Referer; tables unchanged | pass | W › "enumerates the registered routes and probes each unsafe one three ways"; SEC › "CSRF: cookie-authenticated mutations need an allowed Origin" |
| 6.b1 | https origin: `__Host-` cookie, Secure, HttpOnly, SameSite=Lax, Path=/, no Domain; logout clears with same flags | pass | W › "https APP_ORIGIN: __Host- cookie …" |
| 6.b2 | `HOSTED=true` → Secure `__Host-` cookie; http origin refused at startup | pass | W › "HOSTED=true: Secure + __Host- cookie …" |
| 6.c1 | Served pages (`scripts/serve.ts`): CSP without unsafe-inline/eval, nosniff, HSTS, frame-ancestors none | pass | W › "index, SPA routes and hashed assets carry CSP …" |
| 6.c2 | Static serving: traversal, missing files, POST | pass | W › "path traversal, missing files and non-GET methods …" |
| 6.c3 | Asset gateway: nosniff + `default-src 'none'; sandbox` CSP; active types served as octet-stream; strangers/bad hashes 404 | pass + **hardened** | W › "HTML disguised as a model is refused at storage …" |
| 6.c4 | API responses: nosniff, CSP, no `x-powered-by`, no-store | pass | SEC › "uniform errors, request ids, no-store and security headers" |
| 6.c5 | CORS allow-list | pass | SEC › "CORS: allow-listed origins …" |
| 6.d1 | Rate limits on recovery/invite redemption and anonymous gallery reads | pass | W › "recovery redemption, invite inspection/redemption and anonymous gallery reads …" |
| 6.d2 | Room tickets limited per user (429 + Retry-After, nothing issued) | pass | W › "room tickets are limited per user …" |
| 6.d3 | Per-IP, per-user, guest-creation limits | pass | SEC › "rate limits" (3 tests) |
| 6.e1 | Thrown errors (sync/async, paths/SQL/ECONNREFUSED) → generic 500, details only in logs | pass | W › "a throwing route (sync and async) …" |
| 6.e2 | DB failure mid-request → generic 500; health 503 without leak | pass | W › "a database failure mid-request …" |
| 6.e3 | Malformed inputs leak no internals; JSON-only bodies, 32 KB limit | pass | W › "malformed inputs …"; SEC › "bodies must be JSON and small" |
| 6.f | SSE: job stream 401 signed out (incl. token in query), 404 strangers/non-creators, 401 after rotation; world-creation stream 401 | pass | W › "job progress stream …", "world-creation stream …" |

## 7. Secrets

| id | check | result | evidence |
|---|---|---|---|
| 7.a1 | `scripts/scan-secrets.ts` (`npx pnpm@10.34.10 run scan:secrets [--build]`) scans `apps/web/dist/**` for every `.env` secret value (raw, JSON-escaped, URL-encoded, base64/base64url at all alignments, URL passwords), tell-tale names and key patterns; prints names only; exit 1 on hit, 2 if dist missing | pass (0 hits, 64 files) | `scan:secrets --build` |
| 7.a2 | Scanner detects planted fake values (negative control) | pass | `scan:secrets --no-web --env <fake.env> <dir>` → 3 hits, exit 1 |
| 7.a3 | Worker bundle uploaded into sandboxes is clean | pass (0 hits, 126 files) | `scan:secrets -- --no-web apps/worker/dist` |
| 7.b1 | Fake secrets are live in config (test is meaningful); detector finds encoded forms | pass | S › "the fake secrets are live in the server config …" |
| 7.b2 | Logs + stdout/stderr, job payloads (REST + SSE), `/behind`, `/api/config/public`, error bodies, startup feature table: no secret values (fake and real `.env` values compared in-process) | pass | S › "a full run leaks nothing: logs, jobs (REST + SSE), behind, public config, errors, AI requests, sandbox env" |
| 7.b3 | Everything sent to the AI provider (system prompt, tools, messages) captured with a fake Messages API: key only in `x-api-key` | pass | same test |
| 7.b4 | Env/argv of every spawned child process: allow-listed env, no secrets | pass | same test |
| 7.b5 | Sandbox env refuses a secret value hidden under a harmless name | **fixed** | X › "mounts the world read-only, passes no env or key into the sandbox, refuses smuggled secret values"; `packages/archil/test/sandbox-boundary.test.ts` › "refuses a live secret value under any env name …" |
| 7.b6 | DATABASE_URL password alone is redacted in logs | **fixed** | S › "the fake secrets are live in the server config …" |

## 8. Sandbox boundary

| id | check | result | evidence |
|---|---|---|---|
| 8.a | Plan steps/read tools are an allow-list; unknown or prototype names → `unknownTool`, nothing runs | pass | X › "plan steps may only name act tools", "read-tool calls by unknown / prototype names are refused …" |
| 8.b | Worker runner refuses unknown/prototype-chain tool names (exit 2) | pass | `apps/worker/test/sandbox-boundary.test.ts` › "the runner refuses unknown and prototype-chain tool names …" |
| 8.c | Worker client refuses prototype-chain tool names before writing a job or spawning | **fixed** | `apps/worker/test/sandbox-boundary.test.ts` › "the client refuses unknown tools before writing a job …" |
| 8.d | Worker tool registry is exactly the fixed set and matches contracts | pass | `apps/worker/test/sandbox-boundary.test.ts` › "the registry is exactly the fixed tool set …" |
| 8.e | No `eval`/`new Function`/`vm`/shell `child_process` on user or model content (all spawns are fixed programs, `shell: false`) | pass | grep audit, see `sandbox-boundary.md` |
| 8.f | Behaviours are data: code-like actions/triggers/fields rejected | pass | X › "the compiler rejects code-like actions, triggers and fields" |
| 8.g | Over-budget behaviour suspended with a diagnostic | pass | `packages/game-sdk/test/runtime.test.ts` › "suspends an over-budget behaviour …"; `compiler.test.ts` › "enforces budgets …" |
| 8.h | Archil adapter (fake client): world mounted read-only, no env/keys; argv quoted per word; eval builtins refused | pass | `packages/archil/test/sandbox-boundary.test.ts` › "create: read-only world mount …", "the API key the provider was built with …", "exec: argv is quoted word by word …" |
| 8.i | Agent workspace in Archil mode: one `/world` mount, `readOnly: true`, no env/keys in creates/commands/uploads | pass | X › "mounts the world read-only, passes no env or key …" |

### What runs in-process in local mode, and why it is safe

Full write-up: [`sandbox-boundary.md`](sandbox-boundary.md). **No generated code runs in any mode; only shipped code runs.**

- **Server process:** the game-sdk behaviour compiler and interpreter (strict data documents, closed action set, per-tick instruction budgets, spawn caps, suspension when over budget); Rapier physics on validated entity data; prefab builds from the curated catalogue; parsers for untrusted files (GLB validator, PNG/WebP checks, hash-checked worker outputs); HTTP calls to the AI provider and the fixed read tools (pure queries).
- **Child process:** only the worker bundle, launched with `shell: false`, an allow-listed env (`PATH`, `SYSTEMROOT`, `TEMP`, …), a Zod-validated job file and the fixed tool set; file access confined in code to its job dir and the pinned world revision.
- Local mode is **not** an OS isolation boundary (it runs with the server user's privileges) and is labelled `local`, for development or a single trusted host. Archil mode adds a VM boundary, a read-only world mount and no control-plane key (the checkpointer receives only a disk-scoped mount token and unsets it).

## Holes found and fixed

| # | Hole | Severity | Fix (files) |
|---|---|---|---|
| 1 | Spectators could score (interact, pickups, triggers, checkpoints) | medium | "play" permission required; spectators excluded from triggers (`apps/server/src/rooms/world-room.ts`, `packages/game-sdk/src/session.ts`) |
| 2 | Removed/demoted member could join with a reservation minted before the change (role frozen in ticket) | high | join re-checks access in the DB and seats the current role (`world-room.ts`) |
| 3 | Inherited-member names (`toString`, `constructor`, …) in set/read paths threw: no reply, no strike; commit seam threw | medium | own-key lookups (`packages/protocol/src/paths.ts`, `packages/protocol/src/world/engine.ts`) |
| 4 | Deeply nested message values overflowed the stack inside Zod | medium | iterative depth check (`CLIENT_MESSAGE_MAX_DEPTH = 32`) + try/catch (`packages/protocol/src/messages.ts`) |
| 5 | `compileBehaviour` threw `RangeError` on deep documents | low/medium | `budgetDepth` diagnostic (`packages/game-sdk/src/compiler.ts`) |
| 6 | NaN/Infinity at the trusted commit seam threw `CanonicalJsonError` | low | typed `schema` error (`engine.ts`) |
| 7 | Corrupted source blob on import → generic 500 | low | `integrityError`/`conflict` (`apps/server/src/branching/import.ts`) |
| 8 | Commit with a malformed asset wrote orphan blobs before failing | low | validate before writing (`apps/server/src/commit/commit-service.ts`) |
| 9 | Publish with a bad cover wrote the scrubbed release first (unbounded disk growth) | low/medium | check cover before scrub (`apps/server/src/publish/publish.ts`) |
| 10 | Retrying a failed job skipped concurrency and spend caps | medium | same checks/lock as submit (`apps/server/src/orchestrator/submit.ts`, `routes.ts`) |
| 11 | "Adjust" inherited the high-cost confirmation | medium | follow-up starts unconfirmed (`orchestrator/routes.ts`) |
| 12 | Alternatives daily cap could be raced | medium | re-check inside the insert transaction under a per-user lock (`apps/server/src/alternatives/service.ts`) |
| 13 | Entity names could close the `<world_context>` block and pose as instructions | medium | escape delimiter tags, names as JSON strings, system prompt states the block is data (`apps/server/src/ai/provider.ts`, `orchestrator/context.ts`) |
| 14 | Asset gateway lacked a sandbox CSP / active-type downgrade (defence in depth) | low | `apps/server/src/assets/gateway.ts` |
| 15 | Sandbox env checked by name only, not by secret value | low | `secretValues` passed to sandbox providers (`packages/archil/src/local/local-sandbox.ts`, `orchestrator/workspace.ts`, `orchestrator/index.ts`, `alternatives/service.ts`, `branching/index.ts`) |
| 16 | DATABASE_URL password alone not registered with the log redactor | low | `apps/server/src/config/config.ts` |
| 17 | Worker client accepted prototype names as tools (runner still refused) | low | `Object.hasOwn` (`apps/worker/src/client/worker-client.ts`) |

## Residual risks

- Rate limits are in-process memory: they reset on restart and apply per instance. Quota/spend checks use DB locks and hold across processes.
- No dedicated room-ticket limit; tickets fall under the general per-user limit (200 burst, then 4/s) and each reserves a seat.
- A high-cost confirmation is not tied to an amount; afterwards only per-step daily spend caps bound the plan.
- Alternatives are not counted against job concurrency/global caps (limited by fan-out size and sets per day).
- Open SSE streams and live release rooms are not cut when a member is removed (checked at connect). Join has a one-DB-round-trip window between the access check and seating.
- Spectators still get an avatar/physics body and can send pointing messages; they can no longer affect scores. Spectator trigger/collision scoring is blocked in code but only the interact path is tested. Gameplay attacks were exercised with the treasure-hunt template only.
- Behaviour params accept any finite number at schema level (bounded by declared min/max at bind time).
- Orphan blobs can still result from other mid-commit failures (disk errors).
- Members of a source world can import from its releases even with remix off (by design).
- The client-message depth cap of 32 would refuse a future legitimately deeper message.
- Local mode is not OS-sandboxed; use Archil mode for untrusted users. GLB validation and prefab builds run in-process (budgeted, but a slow path blocks the event loop).
- `scan:secrets` knows only `.env` values; deployment-only keys are caught by name/pattern only. The env-name refusal pattern does not match `TOKEN`; new credentials must be added to `SECRET_ENV_VARS`.
- Tool/worker error messages shown to the job creator were not audited for file paths.

## Not verified

- No live Archil/Anthropic/OpenAI/Meshy calls (fake clients only); OpenAI and Meshy request bodies not captured.
- Room WebSocket and browser runtime traffic not scanned for secrets.
- Multi-process deployment.
- Negative controls: 2.f and the spectator fix were shown failing before the fix; holes 3–6 were reproduced in scratch runs; 7, 8 and 15–17 rest on code reading.
