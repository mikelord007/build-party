# Shared world: measured numbers

Measured 2026-12-13 on one laptop: Intel Core Ultra 7 258V (8 logical cores), 31.5 GB RAM,
Windows 11. **Browsers render with SwiftShader (software GL, headless Chromium)**, not the Arc
140V GPU, and the server, its embedded PostgreSQL and up to four browsers share the 8 cores. Treat
every client-side number below as a worst case dominated by software rendering; the server-only
smoke numbers are the clean protocol numbers.

Scene: a server "empty island" (hilly heightfield terrain, 1 spawn entity) plus 2–4 procedural
towers placed by the tests; 125–130 draw calls per frame. Storage: local disk
(`STORAGE_PROVIDER=local`, not Archil). Agent: fixture. Rooms: 30 Hz tick, patches every 50 ms.

Sources: `apps/server` smoke (`npx pnpm@10.34.10 --filter @buildparty/server run smoke`, two SDK
clients, no rendering) and the Playwright suite (`apps/web/e2e/net/*.spec.ts`, which writes
`apps/web/test-results/net-perf.json` on every run).

## Edit latency (propose → `edit.committed`)

| | before (a) | after (a) |
| --- | --- | --- |
| smoke: edit → A ack, ms (mean / p50 / p95 / max, n=21) | 22.6 / 23.5 / 28.0 / 32.5 | 25.0 / 24.5 / 29.5 / 48.0 |
| smoke: edit → B sees it, ms (mean / p95) | 22.7 / 28.2 | 25.2 / 29.7 |
| server commit breakdown, mean ms (validate / blobs / manifest / db / total) | 1.2 / 5.9 / 9.1 / 3.8 / 20 | 0.9 / 5.7 / 10.9 / 4.7 / 22.2 |

(a) = the commit service keeps the head manifest and writes with `updateIndex: false` and
`knownHashes` from the parent manifest. **On local disk it made no measurable difference** (both
runs are within noise: one fresh world, ~21 edits each). The saving is in storage round trips
(no index rewrite, no re-upload of known blobs), which matters on Archil's remote disk, not on a
local SSD. Not yet measured against Archil.

Browser-to-browser, in the e2e run (two software-GL browsers + server on the same 8 cores, n=10):

| | mean | p50 | p95 | max |
| --- | --- | --- | --- | --- |
| edit → ack in the editing browser, ms | 87 | 94 | 112 | 112 |
| edit → visible in the other browser's state, ms | 101 | 113 | 131 | 131 |

The gap to the smoke numbers is CPU contention (the commit's server-side `totalMs` rose to
134–302 ms mean in the e2e runs while four software renderers were busy).

## Movement

| | value |
| --- | --- |
| smoke: input → visible on the other client (no rendering), ms mean / p95 | 45.6 / 47.3 (patch every 50 ms) |
| e2e: key press → other browser's state row moves, ms (n=5) mean / p95 | 95–340 / 149–415 across runs |
| e2e: key press → other browser's drawn body moves, ms (n=5) mean / p95 | 165–386 / 225–525 across runs |
| remote body, sampled at 60 Hz in the watching browser | max step 0.10–0.33 m, max implied speed 5–8 m/s, no jumps |

The e2e input latencies are dominated by software rendering: each browser runs ~10 fps, so a
key press waits up to a frame before it becomes an input, the watching page handles patches
between its own long frames, and remote bodies are drawn 150 ms behind (interpolation delay).
Walking speed in software GL is also lower than the controller's 4.5 m/s (1.2–2.4 m/s measured)
because the fixed-step input loop catches up at most 5 steps per frame.

Remote smoothing (this change): snapshots are stamped on a steady 50 ms patch clock instead of raw
receive time (bursty delivery behind long frames otherwise squeezed two patches into one instant)
and the drawn body eases toward the interpolated pose; real teleports (counter change or > 3 m)
snap. Before this, the same test saw 0.4–0.8 m hops (27–48 m/s implied).

## Bandwidth per client (WebSocket payload bytes, both directions)

| | up B/s | down B/s |
| --- | --- | --- |
| 2 players, both idle (10 s) | ~1000 | ~490 |
| 4 players, all idle (8 s) | 420–450 | ~1090 |
| 4 players, all walking (4 s) | 415–485 | ~1170–1190 |

Upload is dominated by `player.input` at 30 Hz (sent even when standing still, so the server's
input clock keeps running) plus presence (`presence.point`, at most 8/s and only on change; the
2-player idle window had the camera still settling, hence ~1 KB/s). Download is the state patches.

## Room tick (server, 30 Hz)

| | mean ms | p95 ms | max ms |
| --- | --- | --- | --- |
| smoke, 2 clients, no browsers | 0.76 | 1.40 | 9.6 |
| e2e, 2 browsers | 1.07–3.11 | 4.1–5.8 | 19–337 |
| e2e, 4 browsers | 1.38–1.75 | 4.4–5.3 | 25–42 |

The 337 ms max was one stall during the full suite (four software renderers + PostgreSQL + a
commit on 8 cores); p95 stays far under the 33 ms tick budget.

## Client frame time (software GL)

~10 fps / ~100 ms per frame in every browser, with 2 or 4 browsers rendering at once (125–130
draw calls each). This is SwiftShader on a shared CPU; it says nothing about GPU frame time.

## Scene load

| | ms |
| --- | --- |
| first snapshot → world ready (assets, collision) | 120–750 |
| Home → Start Empty → world live (owner, includes world creation ~300 ms) | 3500–5100 |
| invite link → join card → world live (friend, while the owner's browser renders) | 17 000–30 000 |
| revisit an already-loaded world in the same tab | 1150–1270 |

The invite path is slow under software GL: the join card renders a 3D avatar preview (~9–12 s
until it has drawn) and the world itself then loads while another software renderer is busy.

## Memory after repeat visits

Home ↔ `/w/:id` four times in one tab (after `gc()`): JS heap 23.2 MB baseline →
23.6 / 23.9 / 24.1 / 24.3 MB. After every visit: 0 views, 0 WebGL contexts, 0 GPU meshes, 0
physics worlds, engine listener count back to baseline, the room seat released and
`__bpDebug.net` gone. Growth ~0.3 MB per visit (React/route caches); the test bounds it.

## Restart durability

Stop the server, start a fresh process on the same data dir, reopen from a new browser context via
the owner recovery link: same revision, same manifest hash
(`sha256:4e7bfba0…` in the last run), same client state hash, same rendered entity count (3).
