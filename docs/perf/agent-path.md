# Agent path, live: Claude + Archil together

Live proof of the full agent path. The setup is `STORAGE_PROVIDER=archil` (world disk and worker sandbox
on Archil, `aws-us-east-1`) and `AI_PROVIDER=anthropic` (planner `claude-opus-5-5`), run by
`apps/server/test/full-live.test.ts`:

```
FULL_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/full-live.test.ts
```

Raw records are kept locally and not committed: `apps/server/test-results/full-live.json` (attempt 5,
also copied to `full-live.attempt5.json`), plus `full-live.attempt1.json` … `full-live.attempt4.json`.
Every attempt is a single sample on a heavily loaded dev machine (other agents' suites held the CPU
near 99%), so treat timings as upper bounds, not benchmarks.

## Result: full pass (attempt 5, run `709f17`, 2026-12-13)

All five prompts applied on Claude + Archil. The test then stopped the server and reloaded the world into a
fresh server: manifest hash, asset blob hashes, behaviour-document hashes and authorship were identical
(`reloadIdentical: true`).

| Step (attempt 5) | Status | Submit → done | Planner (rounds / calls) | Tokens in / out (ledger) | Spend (USD) |
|---|---|---|---|---|---|
| "Build a castle on that hill" (frozen hit on the hilltop) | applied; entranceUsable passed in the Archil sandbox; 3 terrain edits | 55.0 s | 0 / 0 | 10,696 / 356 | 0.061 |
| "add a dragon flying near the castle" | applied (dragon + patrol behaviour) | 28.1 s | 0 / 0 | 10,928 / 504 | 0.017 |
| "add a working drawbridge and raise it when the dragon comes close" (castle selected) | applied; `drawbridge` behaviour; entrance re-check passed | 39.0 s | 2 / 2 | 34,962 / 902 | 0.034 |
| "put two little towers beside the gate but leave room for horses" | applied: one "Gate Towers" composite with left/right tower parts; 2 repair turns (one `recipeInvalid` retry on the towers step, one `invalidInput` retry on the entrance check), both succeeded | 62.8 s | 1 / 1, plus 2 repair calls | 22,749 / 1,061, plus 18,699 / 512 for the repairs | 0.065 |
| "make only the left one blue" | applied; only `…-left-tower` changed (`baseColour #2F5FD0`), right unchanged | 27.3 s | 0 / 0 (fast tier, `claude-sonnet-5-5`) | 11,709 / 222 | 0.031 |
| **Total** | | | | **109,743 / 3,557** | **0.208** |

- World creation (Archil disk + seed): 19.8 s. Fresh-server reload: 22.3 s. Cleanup: 4.2 s.
- Workspaces: 1 sandbox created and reused 6 times; 3 mount refreshes (`archil invalidate-cache`).
- Prompt caching works: each plan is about 10k cache-read tokens plus under 2k cache-write tokens. Only
  4–8 input tokens per request are uncached.
- Time to first token was 1.4–2.2 s. Plan latency was 3.3–5.3 s for single-request plans and 11.6–12.4 s
  for plans with tool rounds.
- Cleanup after every attempt: **0 `bp-test-` disks and 0 sandboxes left**.
- The test has a spend guard: it stops before the next prompt once Claude spend passes $0.30. It was not
  triggered.

## What the attempts found

1. **Attempt 1: drawbridge job `workerLost` ("The worker stopped responding.").**
   - The agent test harness uses a 3 s job lease (made for the crash/takeover tests), renewed every 1 s
     by a timer.
   - During multi-round Claude planning on the CPU-starved machine, the in-process lease reaper won, and
     the job was failed after 81 s.
   - Production uses `JOB_LEASE_TTL_SEC=30`. The live test now runs with 30 s.
   - Follow-up: a 3 s lease cannot survive a blocked event loop of about 2 s or more. Harness tests that
     plan with a real model should not use it.
2. **Attempt 2: drawbridge entrance check `worldUnavailable` ("revision rev_… is not on the world
   mount").**
   - The sandbox is warm and reused across jobs. Its read-only Archil FUSE mount caches directory
     listings for up to 5 minutes (docs/probes/archil.md §4).
   - The job's progressive commit made a new revision through the object API, and the reused mount
     could not see it.
   - **Fix:** `Workspaces.refreshMount` (apps/server/src/orchestrator/workspace.ts) runs
     `archil invalidate-cache /world` once per new revision per sandbox, before the worker reads it.
     This is the documented hand-off. Counted in `workspaces.stats.mountRefreshes`.
   - Attempt 3 confirms it live: the drawbridge job applied.
3. **Attempt 3: towers job `repairInvalid`.**
   - The step failed, and the repair model returned `place.relation` outside
     `behind | inFrontOf | leftOf | rightOf | near`, twice for the left tower.
   - **Fix:** the repair turn now uses a strict structured-output schema (`repairSchemaFor(plan)`: the
     stepId is an enum of the plan's step ids). It has the same read tools as planning, plus
     `checkStepArgs`, which validates an act-tool `argsJson` against the server schema. Rejected args are
     fed back with the allowed values named (e.g. `place.relation: "beside" is not allowed; allowed
     values: behind | inFrontOf | leftOf | rightOf | near`), for up to 2 rounds. Covered offline by
     `test/agents-repair-strict.test.ts` (a fake provider returns an invalid relation, then a valid one).
4. **Attempt 4: all four build jobs applied, including towers, after one repair retry.** The test then
   failed on its own assumption: it expected two root entities, but `composePrefab` produces one root
   ("Gate Towers") with the towers as child parts. Test-only fix: towers are taken from the composite's
   children. Claude spend was $0.188. The paint and reload steps were not reached.
5. **Attempt 5: full pass** (table above).

## Spend

| | Spend (USD) |
|---|---|
| Claude, attempt 1 (usage ledger estimate) | 0.109 |
| Claude, attempt 2 | 0.063 |
| Claude, attempt 3 | 0.140 |
| Claude, attempt 4 | 0.188 |
| Claude, attempt 5 | 0.208 |
| **Claude, total** | **≈ $0.71** |
| Archil, total | well under $0.05: one 1-vCPU sandbox for a few minutes per attempt, one small disk, deleted |

## Not verified live

- Timings are single samples on a CPU-saturated machine. No repeat runs, no percentiles.
- Repair behaviour live was a single sample: one success after a retry. An invalid relation did not come up
  live in attempts 4–5, so the new feedback path is covered only by the offline fake-provider test.
