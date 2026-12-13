# Worker image

**Status: documented only. This image has not been built or run** (no Docker on the development machine).
The live Archil run instead uses the stock `node:24-bookworm` sandbox image and uploads the bundle to
`/work/bin/worker.bundle.mjs`; Blender is not present there, so `optimiseModel` uses its built-in
vertex-clustering decimator.

## Contents

| Component | Version | Why |
| --- | --- | --- |
| Debian bookworm slim + Node | 24.x (pinned tag) | runs `worker.bundle.mjs` (Node >= 22.19 works) |
| Python 3 | bookworm package | Blender scripting; nothing else uses it |
| Blender (headless, `-b`) | 4.2 LTS, checksum-pinned | optional `optimiseModel` decimation via `blender/decimate.py` |
| `@gltf-transform/cli`, `gltf-validator` | pinned | manual inspection only; the worker never shells out to them |
| Worker bundle | from `pnpm --filter @buildparty/worker run bundle` | baked in at `/opt/bp-worker`, linked to `/work/bin` |

Fill in `BLENDER_SHA256` from download.blender.org before the first build; the build fails on a mismatch.

## Rules

- Non-root (`bp`, uid 10001); `/work` is the only writable tree. Mount the world read-only at `/mnt/world`.
- No credentials, tokens or `.env` in the image or its build context; run with `--network none`.
- The worker never spawns a shell. Blender is started with an argv list and fixed flags.
  Set `BP_WORKER_NO_BLENDER=1` to force the built-in decimator.

## Build and run

```sh
npx pnpm@10.34.10 --filter @buildparty/worker run bundle
docker build -f apps/worker/image/Dockerfile -t buildparty/worker:0.1.0 .
docker run --rm --network none -v "$PWD/job:/work/jobs/job_1" buildparty/worker:0.1.0 run --job /work/jobs/job_1
```

Exit codes: 0 ok, 2 invalid input, 3 budget exceeded, 4 tool failure, 5 cancelled.
