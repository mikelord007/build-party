# Build Party worker image (documented; NOT built or tested in this repo yet — Docker was not available).
# Linux + Node 24 + Python 3 + pinned headless Blender + glTF CLI tools, with the worker bundle baked in.
# Runs as a non-root user and contains no credentials.
#
# Build from the repo root after `npx pnpm@10.34.10 --filter @buildparty/worker run bundle`:
#   docker build -f apps/worker/image/Dockerfile -t buildparty/worker:0.1.0 .
# Run one job (the job directory is the only writable mount; the world disk is read-only):
#   docker run --rm --network none -v "$PWD/job:/work/jobs/job_1" -v "/path/to/world:/mnt/world:ro" \
#     buildparty/worker:0.1.0 run --job /work/jobs/job_1

FROM node:24.11.1-bookworm-slim

ARG BLENDER_VERSION=4.2.3
ARG BLENDER_SERIES=4.2
# sha256 of blender-${BLENDER_VERSION}-linux-x64.tar.xz from download.blender.org — fill in and verify before the first build.
ARG BLENDER_SHA256=REPLACE_WITH_PUBLISHED_SHA256
ARG GLTF_TRANSFORM_VERSION=4.2.1
ARG GLTF_VALIDATOR_VERSION=2.0.0-dev.3.10

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    BP_WORKER_HOME=/opt/bp-worker

# Python 3 + the shared libraries headless Blender needs (no X server: Blender runs with -b).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils python3 \
      libx11-6 libxi6 libxxf86vm1 libxfixes3 libxrender1 libxkbcommon0 libsm6 libgl1 libegl1 libglib2.0-0 \
 && rm -rf /var/lib/apt/lists/*

# Pinned Blender LTS, checksum-verified, exposed as `blender` on PATH (the worker detects it there).
RUN curl -fsSLo /tmp/blender.tar.xz "https://download.blender.org/release/Blender${BLENDER_SERIES}/blender-${BLENDER_VERSION}-linux-x64.tar.xz" \
 && echo "${BLENDER_SHA256}  /tmp/blender.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/blender \
 && tar -xJf /tmp/blender.tar.xz -C /opt/blender --strip-components=1 \
 && ln -s /opt/blender/blender /usr/local/bin/blender \
 && rm /tmp/blender.tar.xz \
 && blender -b --factory-startup --version

# glTF tools for offline inspection/debugging (the worker itself does not shell out to them).
RUN npm install -g --no-fund --no-audit "@gltf-transform/cli@${GLTF_TRANSFORM_VERSION}" "gltf-validator@${GLTF_VALIDATOR_VERSION}" \
 && npm cache clean --force

# The worker: one self-contained ESM bundle (+ its metadata) and the Blender script it embeds.
COPY apps/worker/dist/worker.bundle.mjs apps/worker/dist/worker.bundle.json ${BP_WORKER_HOME}/
COPY apps/worker/blender/decimate.py ${BP_WORKER_HOME}/blender/decimate.py

# Same guest layout as Archil sandboxes: bundle at /work/bin, jobs under /work/jobs, world at /mnt/world.
RUN groupadd --system --gid 10001 bp \
 && useradd --system --uid 10001 --gid bp --home-dir /work --shell /usr/sbin/nologin bp \
 && mkdir -p /work/bin /work/jobs /mnt/world \
 && ln -s ${BP_WORKER_HOME}/worker.bundle.mjs /work/bin/worker.bundle.mjs \
 && chown -R bp:bp /work

USER bp
WORKDIR /work
ENTRYPOINT ["node", "/work/bin/worker.bundle.mjs"]
CMD ["version"]
