# Build Party acceptance table

Status as of **2026-12-15**, commit **`daef5d5`**. This table was compiled by reading the tests and result files; no tests were run to produce it. Every "last run" fact below comes from the lead's run record or from result files and docs in the repo.

**Mode** says what the proof actually ran against:

- **Local fixture.** Embedded PostgreSQL, local disk storage, the scripted fixture planner (deterministic rules, not a model), the real worker bundle in a local child process, and real Colyseus rooms.
- **Server SDK clients.** Vitest drives a real server over HTTP and WebSocket. No browser and no rendering.
- **Headless browser.** Playwright Chromium rendering WebGL through SwiftShader (software rendering), against a real server with a temp data dir and the fixture planner.
- **`/sandbox`.** A single-player world that runs in the browser with no server.
- **Real Claude.** Anthropic API, planner `claude-opus-5-5`.
- **Real Archil.** Archil disks and sandboxes in `aws-us-east-1`.

A row is marked **pass** only when something that actually ran shows the required proof. Where that run came before later code changes, the row says so.

**When things last ran:**

- **Server full suite.** 319 passed and 11 skipped (the opt-in live tests) on 2026-12-14. This matches the count in `docs/security/REPORT.md` at commit `25f3334`, so it was probably the same run.
  - Seven commits since then changed server code. After that, only targeted files ran: world-plan, protocol, vehicle-rule, vehicle-interact, livepeer, release-cover, and the two agents-recovery spatial-conflict tests.
  - Server test files added after `25f3334` with no run on record: `link-preview`, `retheme`, `reference-images`, `ai-preview-images`, `share-lib`, `world-templates`.
- **Web unit tests.** 243 passed (35 files) on 2026-12-14.
- **Package and worker suites.** `packages/*/test`, `apps/worker/test`: no run is on the lead's record, except protocol (101 passed).
- **Web e2e.** Each spec ran once on 2026-12-13/14. None has been re-run since the design fixes, camera changes, conflict-card changes or vehicle work.
  - `agent.spec.ts` runs serially, so after the clarification test failed, the five tests after it never ran.
  - `app.spec.ts` reported 10 tests. The file now has 11, because the "ideas" test was added later, so that test has never run.

## Table

| # | Row | Result | Mode | Evidence (summary; details below) | Gaps |
|---|---|---|---|---|---|
| 1 | Brand and logo | partial | Static assets; headless browser; server SDK | Brand set in `apps/web/public/brand`. `app.spec.ts` › "brand, title, favicon, OG and logo names" (ran). `link-preview.test.ts` (no recorded run). Design review screenshots. | No record that Fable did the review. OG image never fetched by a test. Invite preview never seen in a chat app or on mobile. |
| 2 | Four friends | pass | Headless browser, 4 contexts, local fixture | `four-friends.spec.ts` › "four friends share one world" (1/1, 2026-12-13/14). `docs/screens/four-friends.png` | Not re-run since the UI changes. The shared edit was sent through the client's debug handle, not a UI gesture (the two-friends spec does use UI gestures). |
| 3 | Concurrent creation | partial | Server SDK, local fixture, real worker | `agents.test.ts` › "four builders at once, submitted out of order, with forest -> castle and dragon -> castle dependencies". `agents-forest-concurrent.test.ts` | Fixture planner only, never a real model. Placement is asserted only for the forest entrance check and the castle in other tests. The browser test "four builders at once" did not run. |
| 4 | Spatial context | partial | Browser (paint); server SDK fixture; real Claude (paint-left) | `agent.spec.ts` › "Paint this one gold…" (ran, passed). `agents.test.ts` frozen hit point. Live "make only the left one blue". | The browser test that walks away after "Build a castle here" did not run. The server test never moves the player after submitting. |
| 5 | Conflict and undo | pass | Server SDK, local; headless browser (two-friends) | `edits.test.ts` (4 named tests). `two-friends.spec.ts` conflict and per-person undo (ran). | Both runs predate the conflict-card rewrite (`f625d6e`). The deleted-target case is server-only. |
| 6 | Playability | partial | Headless browser (`/sandbox` and server); server SDK; headless game-sdk | `movement.spec.ts` 6/6. `play.spec.ts` 7/7. `play-scenarios.spec.ts` 3/4. `gameplay-scenarios.test.ts`. `templates.test.ts` | The race failed in the full spec run (passed alone). Team capture headless only. Vehicles never in a browser. Nothing re-run since the vehicle and camera work. |
| 7 | Durable storage | pass | Real Claude + real Archil (1 run); local; headless browser | `full-live.test.ts` attempt 5, `reloadIdentical: true`. `durability.test.ts`. `durability.spec.ts` | One live sample, run 2026-12-13, before later changes. Behaviours compared by hash, not played after the reload. |
| 8 | Recovery | partial | Server SDK, local fixture; protocol unit | `agents-recovery.test.ts` (4 tests). `jobs-messages.test.ts` state machine. `quotas.test.ts` deadline | Cancelled jobs cannot be retried by design. Retry after a timeout is shown only at state-machine level. Never on Archil. |
| 9 | Fork isolation | pass | Local; real Archil (1 run); headless browser | `branching.test.ts` fork and import tests. `branching-live.test.ts` (`parentUnchanged`). `branching.spec.ts` fork test | "Playable child" means a room snapshot plus a revision graph check. No round was played in the child. |
| 10 | Alternatives | pass | Local runners; real Archil `sandbox.fork()` (1 run); headless browser | `alternatives.test.ts` › "three distinct variants…". `branching-live.test.ts`. `branching.spec.ts` alternatives | Distinctness is asserted by seed, style and model hash, not visually. Never requested through a real model. |
| 11 | Publication | pass | Server SDK, local; headless browser; real Archil publish and remix (1 run) | `branching.test.ts` › "stranger: plays…", "publication pinning…". `branching.spec.ts` publish test | Browser never visits the ancestor from the remix. Archil live run has no stranger-denial checks. |
| 12 | Security and limits | pass | Server SDK, local (fake AI); bundle scan | `docs/security/REPORT.md`: 78 checks, 57 pass, 21 fixed, 0 fail. `scan:secrets` 0 hits (66 files, 2026-12-15) | Suite last ran before 7 server commits. Room WebSocket traffic and real server logs not scanned. No live provider calls. |
| 13 | Performance | partial | Headless browser (software rendering) + server smoke, local storage | `docs/perf/shared-world.md` (hardware, scene, all six metrics). `docs/perf/agent-path.md`. `docs/perf/branching.md` | No real-GPU numbers. Small scenes (2–4 towers). Not measured on Archil. Not re-measured after later changes. |

## Per-row evidence

### 1. Brand and logo: partial

What ran or exists:

- **The brand set.** `apps/web/public/brand/` holds `symbol.svg` (compact mark), `logo-light.svg`, `logo-dark.svg`, `favicon.svg`, `favicon-16.png`, `favicon-32.png`, `app-icon*`, `apple-touch-icon.png` and `og-image.png` (1200×630).
  - `README.md` in that folder documents the concept, colours, clear space and the export scripts.
  - Review renders: `_review/contact-sheet.png` and `_review/mobile-360.png`.
  - Head tags are in `apps/web/index.html`.
- **`apps/web/e2e/app.spec.ts` › "brand, title, favicon, OG and logo names"** (ran in the "app 10" run). It checks:
  - the page title;
  - that the icon link points at `/brand`;
  - the manifest link;
  - that `og:title` and `og:image` are present;
  - the logo link "Build Party home";
  - that the favicon URL returns OK.
- **`app.spec.ts` › phone › "home and join on a phone"** (390 px) ran.
- **`apps/server/test/link-preview.test.ts`** checks absolute `og:image`/`twitter:image` for every page, the generic card for `/join` (the invite preview), and release covers. It was added after the security run and has no run on record.
- **`docs/design/review/REVIEW.md`** (14 Dec, hardware GPU, fixture and local mode) rates the logo lockup at 44/32 px and the symbol at 16 px as good (`60-logo-16-32.png`). It flags the soft 16 px favicon (P2-25), which the brand README now describes as pixel-snapped.
  - Phone shots: `03-home-signed-out-390.png`, `46b-stranger-play-page-390.png`.
  - After-fix shots: `docs/design/review/after/`.

Gaps:

- No document names Fable as the reviewer. `REVIEW.md` has no reviewer name. If the lead knows Fable wrote it, that needs to be recorded.
- No test fetches `og-image.png` or the app icons.
- The invite preview was never seen as a rendered card in a chat app or on a phone (`MANUAL-TESTS.md` #33 and #88 are still open).

### 2. Four friends: pass

- **`apps/web/e2e/net/four-friends.spec.ts` › "four friends share one world"** passed 1/1. The spec was last changed at `4e8fc7d` (2026-12-13). What it shows:
  - Four browser contexts join through invite links (two Build, one Watch).
  - Every page sees 4 avatars and `people-count` = 4.
  - A's view has 3 distinct remote colours.
  - The spectator gets no undo control.
  - Caro adds a tower and all four pages see its colour without a refresh. `expectConverged` checks that revision and state hash match across pages and against the database head.
  - Composite shot: `docs/screens/four-friends.png`.
- **Supporting:** `two-friends.spec.ts` › "two friends: invite, distinct identities, walking seen smoothly, forged moves ignored" and › "shared edit: A drags with the gizmo, B recolours, both converge with the database" (11/11).

Gaps: not re-run since the later UI and camera changes. The four-way edit goes through `__bpDebug.net` rather than a UI gesture.

### 3. Concurrent creation: partial

- **`apps/server/test/agents.test.ts` › "four builders at once, submitted out of order, with forest -> castle and dragon -> castle dependencies."**
  - Forest, dragon and chests are submitted before the castle, by four different users.
  - It asserts that the forest and dragon applied after the castle's revision, that each logged a "waiting … castle" event, that there is exactly 1 castle, 3 chest roots and a dragon prefab.
- **`apps/server/test/agents-forest-concurrent.test.ts`** runs four concurrent jobs with chests on the castle approach. The forest's entrance check runs and correctly reports that the blockage was not caused by its own job.
- **`agents-recovery.test.ts` › "a pure-add job that loses a race for the same spot rebuilds once on the latest world"** (re-run in the targeted run).
- **`agents-placement-failure.test.ts`**: builds land clear of avatars.

Gaps:

- Fixture planner only. No concurrent run with real Claude exists; `full-live` was sequential.
- The four-builders test does not assert where the forest, dragon or chests end up.
- The browser test `agent.spec.ts` › "four builders at once: private threads never leak…" did not run in the last run. `docs/screens/four-builders.png` comes from an earlier run (committed in `21617f9`).

### 4. Spatial context: partial

"Paint this one" is shown:

- **`agent.spec.ts` › "Paint this one gold changes only the selected tower, in both browsers"** ran and passed (headless browser, fixture).
- **`showcase.spec.ts` › "painting one castle tower recolours only that tower (no new geometry)"** (`/sandbox`, pixel samples).
- **Server, fixture:** `agents.test.ts` › "towers beside the gate…, only the left one blue…".
- **Real Claude:** `ai-live.test.ts` (paint-left applied, `apps/server/test-results/ai-live.json`, 2026-12-13) and `full-live.test.ts` (only the left tower changed, `docs/perf/agent-path.md`).

"Build here after moving" is only approximated:

- `agents.test.ts` › "builds a castle on the selected hill…" asserts the castle sits within 1.5 m of the frozen hit point while the player stands 50 m away, but the player never moves after submitting.
- `packages/protocol/test/jobs-messages.test.ts` › "freezes the selection context at submission".
- The real proof is `agent.spec.ts` › "castle at the marked point even after walking away…". It never ran: it comes after the failed clarification test in a serial spec.

### 5. Conflict and undo: pass

All four required cases are in `apps/server/test/edits.test.ts` (server SDK, two clients, local):

- **Compatible edits:** "castle red (A) + double height (B) from the same base both survive".
- **Inconsistent colours:** "two different colours: edit.conflict with both swatches and authors; keepMine resolves".
- **Deleted target:** "editing a deleted target gives a safe conflict with retarget candidates".
- **Undo:** "undo by A preserves B's later change".

Browser: `two-friends.spec.ts` › "undo is per person: A undoes the move, B's later recolour survives" and › "conflict: both recolour the same tower from the same base; the second sees a card and resolves" (11/11). `undo-persist.test.ts` covers undo after a restart.

Gaps:

- All of this ran before `f625d6e` (no self-conflicts, queued edits per object, plain-language conflict card) and later conflict work. The new card is only unit-tested (`apps/web/src/world/conflictValue.test.ts`, `net/editQueue.test.ts`); see `MANUAL-TESTS.md` #53–56 and #70.
- The deleted-target case was never shown in a browser.

### 6. Playability: partial

The required items, mostly from the headless-browser runs:

| Required | Proof that ran | Mode |
|---|---|---|
| Walk over the bridge | `movement.spec.ts` › "walks over the lowered drawbridge into the courtyard; a raised drawbridge blocks"; `castle-approach.test.ts` (server over the wire); `agents-castle-hill.test.ts` (village → ramp → bridge → courtyard) | `/sandbox`; server SDK |
| Ride and dismount | `movement.spec.ts` › "mounts the dragon with E, flies, and dismounts safely on the ground"; `play.spec.ts` › "dragon: A rides and flies, B sees it, B is refused, A dismounts…"; `gameplay-scenarios.test.ts` › "2. friendly dragon…, horse…" | `/sandbox`; headless browser; server SDK |
| Slide on ice | `movement.spec.ts` › "slides further on the frozen lake than it stops on grass"; `play-scenarios.spec.ts` › "frozen lake…"; `gameplay-scenarios.test.ts` › "4. frozen lake…" | browser; server SDK |
| Treasure round | `play.spec.ts` › "treasure hunt: countdown, personal chests once each, late joiner, queued rule change, first to five, results" | headless browser |
| Race | `play-scenarios.spec.ts` › "race: grid, countdown lights, gates in order…" **timed out under load in the spec run and passed when run alone**; `gameplay-scenarios.test.ts` › "5. race…" | headless browser; server SDK |
| Reset and return to the world | `play.spec.ts` › "rematch, end round, return to build"; `gameplay-scenarios.test.ts` › "7. … return to build" | headless browser; server SDK |

Additional templates:

- **Browser smoke:** `play-scenarios.spec.ts` › "smoke: farm, carousel, villager, obstacle course". The villager is only talked to; the quest is not completed.
- **Server:** `gameplay-scenarios.test.ts` 6a/6b/6c, `gameplay-drawbridge.test.ts`, `agents-gameplay.test.ts` (fixture prompts).
- **Headless game-sdk:** `packages/game-sdk/test/templates.test.ts`, which is the only place `teamCapture` and kart power-ups are tested.
- **Vehicles:** `vehicle-interact.test.ts` (2 passed in the targeted run) and `packages/simulation/test/vehicles.test.ts`. No browser run (`MANUAL-TESTS.md` §K).

Gaps:

- No browser run since the vehicle, camera and interact-latch changes (`82913b9`, `ea8d80b`, `ba8cfe7`).
- The race has no clean full-suite pass.
- Team capture, boat and vehicles were never played in a browser.
- `ai-live-gameplay.test.ts` (real Claude gameplay prompts) has no run on record.
- All play ran with local storage.

Browser QA pass 2026-12-15 (headless Chromium, software rendering, live demo with real Claude and Archil storage): a tractor built by the real planner was mounted with E, driven 9.6–11.9 m with W, steered with A/D and exited with E, with and without pointer lock. The pass found and fixed two bugs: keys went to the Build/Play button after a mouse click (so E and WASD never reached the game), and "in front of me" builds landed 12 m behind the player. Mouse-look direction and camera-relative walking passed. Both fixes were then re-verified on the redeployed build: the owner's flow (click Play, E, W, E) passed, and a car requested "right in front of me" landed 12 m directly ahead and was driven 20.6 m.

### 7. Durable storage: pass

- **Real Claude + real Archil.** `apps/server/test/full-live.test.ts`, attempt 5, run `709f17`, recorded 2026-12-13T23:38Z (`docs/perf/agent-path.md`; raw `apps/server/test-results/full-live.json`, which is local and not committed).
  - Five prompts applied.
  - Then `agents.stop({ destroySandboxes: true })` and `s.stop()`.
  - A fresh server with a fresh storage client reloads the world.
  - It asserts that the manifest hash, the sorted asset blob hashes, the behaviour-document blob hashes and per-entity authorship (`userId/via/jobId`) are identical: `reloadIdentical: true`.
- **Local:** `durability.test.ts` › "restart: manifest hash, entity snapshot hash and authorship are identical" and › "a second process cannot open a branch; a stale writer cannot commit after takeover; a crash before COMMIT leaves the head unchanged".
- **Browser:** `durability.spec.ts` › "restart: a fresh server on the same data dir serves the identical world" (2/2). A new browser context recovers the owner and sees the same revision, manifest hash, state hash and rendered entity count.
- `archil-live.test.ts` (house job in an Archil sandbox, fresh-server reload) recorded a pass in `apps/server/test-results/archil-agents-live.json` (2026-12-13).

Gaps: one live sample, taken before later server commits. Behaviours were compared as stored documents, not exercised after the reload.

### 8. Recovery: partial

`apps/server/test/agents-recovery.test.ts`, local fixture:

- **"a crash between artifact import and commit recovers on another instance with exactly one result."** The `beforeCommit` hook throws. Instance B takes over with a higher fence. Exactly 3 roots exist and the plan is billed once.
- **"cancelling mid-generation fences the late result: nothing is committed."**
- **"a failed job can be retried and resumes from its checkpoint (plan billed once)."**
- **"a second orchestrator takes over an expired lease; the stale instance is fenced."**

Cancelled and timed-out jobs:

- `packages/protocol/test/jobs-messages.test.ts`:
  - The legal-transition table makes `cancelled` terminal, so a cancelled job cannot be retried; the user resubmits.
  - "retries conflicts and retryable failures up to maxRetries" covers retrying a `provider: timeout` failure.
  - "cancellation bumps the fence so a stale worker cannot commit".
- `quotas.test.ts` › "a job past JOB_DEADLINE_SEC fails with deadlineExceeded" asserts that nothing was committed, but does not retry.
- Browser: `agent.spec.ts` › "rate limit is explained, and cancelling mid-job applies nothing" ran.

Gaps:

- No end-to-end retry of a timed-out job.
- "Retry a cancelled job" is answered by refusing it.
- The recovery tests were not re-run since `461da8b` changed that file; only its two spatial-conflict tests ran.
- None of this ran on Archil.

### 9. Fork isolation: pass

- **Local:** `apps/server/test/branching.test.ts`.
  - › "fork: storage branch, verified base, parent byte-identical after child edits": parent disk hashed before the fork, child edit, parent hash and state hash unchanged, and the child's own room snapshot contains the edit.
  - › "import one object with its dependencies from the fork into the parent; undo via revert": only the tower and its flag child are imported, with attribution.
- **Real Archil:** `branching-live.test.ts` (run `894435`, 2026-12-13, `docs/perf/branching.md`).
  - Parent hash (14 files) taken before and after the child commit is identical.
  - The child loads in a fresh server with a clean revision graph check.
  - One object (`fork-marker`) is imported into the parent.
- **Browser:** `branching.spec.ts` › "fork world is isolated, and things can be brought back" (4/4). Screenshots: `docs/screens/fork-world.png`, `lineage.png`.

Gap: no gameplay round was played in the child.

### 10. Alternatives: pass

- **Local:** `apps/server/test/alternatives.test.ts` › "three distinct variants in parallel, held aside until one is chosen; the others stay retrievable".
  - Distinct worker jobs, seeds, styles (gothic, japanese, floating-fantasy) and model hashes.
  - Head and state hash unchanged until a variant is chosen.
  - Ephemeral preview state.
  - Choosing one adds exactly that root; the others stay retrievable and hash-verified.
- Confirmation gate: `agents-alternatives.test.ts`.
- **Real Archil:** `branching-live.test.ts`, mode `archil-fork`, 3 ready variants with distinct model hashes, then choose.
- **Browser:** `branching.spec.ts` › "alternatives: confirm the estimate, preview one, choose it" ("Previewing option B" with the live entity count unchanged). Screenshot: `docs/screens/alternatives.png`.

Gaps:

- The design review (P1-14) found the thumbnails looked identical. The framing fix is unit-tested (`agents-followups.test.ts`) and visible in `docs/design/review/after/28-alternatives-ready-1440.png`.
- Alternatives were never requested through real Claude.

### 11. Publication: pass

- **Local, server SDK:** `branching.test.ts`.
  - › "stranger: plays (separate parties), remixes into a NEW disk, sees redacted lineage, cannot edit or read private data":
    - private routes return 404;
    - a stranger's edit in the release room gets `edit.rejected` `forbidden`;
    - draft-only hashes return 404 at the gateway;
    - the remix lands on a new disk holding only release files;
    - the lineage shows the ancestor release while private forks are redacted.
  - › "publication pinning: draft edits after publishing do not change the release".
  - › "unpublish: owner only…".
- **Browser:** `branching.spec.ts` › "publish, a stranger plays from the link, then remixes".
- **Real Archil:** `branching-live.test.ts` publish (11 files) and remix into a new disk.

Gaps:

- The browser never opens the ancestor from the remix's lineage.
- The Archil run does not repeat the stranger edit-denial or private-read checks.
- Release covers (`5cc14b3`) were only targeted-tested (`release-cover.test.ts`, 6).

### 12. Security and limits: pass

- **`docs/security/REPORT.md`:** 78 checks, 57 pass, 21 fixed, 0 fail. Each refusal test also asserts that state is unchanged.
  - Forged scores: `security-gameplay.test.ts` 1.a–1.e.
  - Unauthorized edits: `security-authz.test.ts` 2.a–2.i.
  - Malformed patches: `security-patches.test.ts` 3.a–3.j.
  - Invalid imports: `security-imports.test.ts` 4.a–4.h.
  - Jobs over budget and prompt injection: `security-jobs.test.ts` and `quotas.test.ts` 5.a–5.e.
  - Secrets in logs, job payloads, AI requests and child-process env: `security-secrets.test.ts` 7.b1–7.b6.
- **`scripts/scan-secrets.ts`:** 0 hits in the web bundle (66 files) on 2026-12-15. The REPORT also records 0 hits in the worker bundle (126 files) and a planted-value negative control.
- Git history was scanned for both key values before the repo went public: 0 hits.

Gaps:

- The 78-check suite last ran at about `25f3334`. Later server commits (link previews, cover upload, Livepeer, vehicles, retheme, reference images) have only targeted tests, or none on record.
- Room WebSocket and browser runtime traffic were never scanned (REPORT "Not verified").
- Log scanning ran in-test only; no real `.data/logs` scan is recorded.
- The provider paths (Archil, Anthropic, OpenAI, Meshy) used fake clients in these tests.

Browser QA pass 2026-12-15: with the API returning an ngrok-style 404 and the room socket refused, the client showed the outage banner (never an access-denied message) and reconnected by itself about 12 s after unblocking. No security checks were re-run in this pass.

### 13. Performance: partial

`docs/perf/shared-world.md` (2026-12-13). Machine: Intel Core Ultra 7 258V, 8 logical cores, 31.5 GB RAM, Windows 11. Browsers render through SwiftShader. Scene: empty island plus 2–4 towers, 125–130 draw calls. Storage: local.

| Metric | Measured |
|---|---|
| Frame time | about 100 ms (about 10 fps), software rendering |
| Scene load | 120–750 ms snapshot → ready; 3.5–5.1 s for a new world; 17–30 s for the invite path |
| Network traffic (per client) | 2 idle: about 1000 B/s up, 490 down. 4 idle: 420–450 up, about 1090 down. 4 walking: about 1170–1190 down |
| Server tick (30 Hz) | smoke mean 0.76 ms, p95 1.40. With 4 browsers: mean 1.38–1.75, p95 4.4–5.3 |
| Replication delay | smoke edit→ack mean 25 ms. Browser→browser mean 101 ms, p95 131 ms. Movement smoke 45.6 ms mean |
| Memory, repeat visits | 23.2 → 24.3 MB heap over 4 visits, with 0 leaked views, contexts, meshes or physics worlds |

- Sources: `four-friends.spec.ts`, `two-friends.spec.ts` › "measure…", `durability.spec.ts` › "repeat visits…", `showcase.spec.ts` › "frame-time sample on software GL", and the server smoke (`smoke-two-clients.ts`).
- Archil timings: `docs/perf/agent-path.md` and `docs/perf/branching.md`. These are single samples on a loaded machine.
- `gameplay-scenarios.test.ts` › "tick cost: 8 players…" covers tick cost on the server only.

Gaps:

- No real-GPU frame times.
- No large or agent-built scene; the showcase numbers exist only in console output, not in docs.
- Not measured against Archil storage.
- Not re-measured after later changes.

## Known gaps and what would close them

1. **Stale browser evidence.** Every e2e spec ran once before the design, camera, conflict and vehicle changes. Fix: one full `e2e` run on the current commit, plus re-running `agent.spec.ts` past the clarification test. That re-run also covers rows 3 and 4: the walk-away castle and four builders.
2. **Stale server suite.** Fix: re-run the full server suite at `daef5d5` so the six new test files without a recorded run, and the security suite, ran against current code.
3. **Fable review (row 1).** Fix: a recorded Fable review of the current rendered brand (desktop and mobile), plus a test or manual check that `og-image.png` loads and the invite card renders in a chat app.
4. **Real-model concurrency (row 3).** Fix: an opt-in live run of four concurrent jobs with Claude, asserting placement of the forest, dragon and chests.
5. **Recovery on Archil and timed-out retry (row 8).** Fix: an end-to-end test that retries a `deadlineExceeded` or provider-timeout job, and the crash-before-commit test run against Archil.
6. **Playability (row 6).** Fix: a clean race pass in the full spec; browser coverage of team capture, boat and vehicles; one run of `ai-live-gameplay.test.ts`.
7. **Security scope (row 12).** Fix: scan WebSocket frames and a real server log directory with `scan:secrets`, and re-run the 78-check suite.
8. **Performance (row 13).** Fix: frame time and load on a real GPU with a larger agent-built scene, plus server numbers with Archil storage.
9. **Not done at all:** OpenAI and Meshy never ran live; Livepeer was tested only against a fake; the worker container image is unbuilt; there is no demo recording.

## How to re-run

From the repo root. pnpm is not on PATH, so use `npx pnpm@10.34.10` (from `docs/running.md`).

```
npx pnpm@10.34.10 run typecheck
npx pnpm@10.34.10 run test                                   # all packages, serial
npx pnpm@10.34.10 --filter @buildparty/server run test       # server only
npx pnpm@10.34.10 --filter @buildparty/web run test          # web unit tests
npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/edits.test.ts   # one file
npx pnpm@10.34.10 --filter @buildparty/server run smoke      # two SDK clients, perf numbers

npx pnpm@10.34.10 --filter @buildparty/web run e2e:install   # once: Playwright Chromium
npx pnpm@10.34.10 --filter @buildparty/web run build
npx pnpm@10.34.10 e2e                                        # all browser specs (writes apps/web/test-results/net-perf.json)
npx pnpm@10.34.10 --filter @buildparty/web exec playwright test e2e/net/agent.spec.ts   # one spec

npx pnpm@10.34.10 run scan:secrets -- --build                # built bundle
npx pnpm@10.34.10 run scan:secrets -- .data/logs             # also scan a log dir
```

Live tests are opt-in, need keys, spend a little, and clean up `bp-test-` resources:

```
FULL_LIVE=1          npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/full-live.test.ts
ARCHIL_BRANCH_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/branching-live.test.ts
ARCHIL_E2E_LIVE=1    npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/archil-live.test.ts
AI_LIVE=1            npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/ai-live.test.ts test/ai-live-gameplay.test.ts
```

The single-file and single-spec commands are built from the `test`, `exec` and `e2e` scripts in `package.json` rather than copied from the docs. The live-test commands come from the README and from each test's `LIVE` flag.
