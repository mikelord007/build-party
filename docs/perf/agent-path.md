# Agent path, live: Claude + Archil together

Live proof of the full agent path. The setup is `STORAGE_PROVIDER=archil` (world disk and worker sandbox
on Archil, `aws-us-east-1`) and `AI_PROVIDER=anthropic` (planner `claude-opus-5-5`), run by
`apps/server/test/full-live.test.ts`:

```
FULL_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/full-live.test.ts
```

Raw records are kept locally and not committed: `apps/server/test-results/full-live.json` (attempt 3),
`full-live.attempt1.json` and `full-live.attempt2.json`. Every attempt is a single sample on a heavily
loaded dev machine: two other agents' Playwright suites held the CPU at about 99%.

## Result: partial pass

The castle, dragon and drawbridge jobs went end to end on Claude + Archil. The run stopped at the fourth
prompt (towers), so the "only the left one blue" check and the reload into a fresh server **were not
reached live**.

| Step (attempt 3) | Status | Submit → done | Planner (rounds / calls) | Tokens in / out (ledger) |
|---|---|---|---|---|
| "Build a castle on that hill" (frozen hit on the hilltop) | applied; entranceUsable passed in the Archil sandbox; 3 terrain edits committed (flatten, ramp, paint) | 39.6 s | 0 / 0 | 10,301 / 362 |
| "add a dragon flying near the castle" | applied (dragon + patrolCircle behaviour) | 30.2 s | 0 / 0 | 10,535 / 540 |
| "add a working drawbridge and raise it when the dragon comes close" (castle selected) | applied; `drawbridge` behaviour on `castle-…-drawbridge`; entrance re-check passed | 39.5 s | 2 / 2 | 33,800 / 898 |
| "put two little towers beside the gate but leave room for horses" | **failed** `repairInvalid` | 49.3 s | 3 / 3, plus 3 repair calls | 45,426 / 1,429, plus 18,721 / 540 for the repairs |

- Prompt caching works: each plan is roughly 9.6k cache-read tokens plus under 2k cache-write tokens. Only
  4–10 input tokens per request are uncached.
- Time to first token for the plans was 1.4–2.1 s; plan latency was 4–5.5 s for the single-request plans.
- Cleanup after every attempt: **0 `bp-test-` disks and 0 sandboxes left** (cleanup took 4.2–5.4 s).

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
   - Open: the repair turn's argument schema should reuse the strict enum from the act-tool schema, so
     an invalid relation cannot be produced. Not fixed in this pass.

## Spend

| | Spend (USD) |
|---|---|
| Claude, attempt 1 (usage ledger estimate) | 0.109 |
| Claude, attempt 2 | 0.063 |
| Claude, attempt 3 | 0.140 |
| **Claude, total** | **≈ $0.31** |
| Archil, total | well under $0.05: one 1-vCPU sandbox for a few minutes per attempt, one small disk, deleted |

## Not verified live

- "Make only the left one blue" with Claude. It is covered with the fixture planner in
  `test/agents-gameplay.test.ts`, which uses two viewer poses where left and right swap.
- The fresh-server reload comparison: manifest hash, asset blob hashes, behaviour-document hashes and
  authorship. Related coverage:
  - `test/archil-live.test.ts`, fixture planner + Archil. Its record `archil-agents-live.json` predates
    this work and was not re-run here.
  - `test/gameplay-rounds.test.ts`, local: export graph and verifyRevision.
