# Build Party: the single-process production server (scripts/serve.ts: API + rooms + asset gateway +
# built web app on one port), launched exactly like the root `pnpm start` script.
#
#   docker build -t buildparty .
#   docker run --rm -p 2567:2567 --env-file .env -e APP_ORIGIN=https://your.host -e TRUST_PROXY=1 \
#     -v buildparty-data:/data buildparty
#
# No secrets are baked in (.env is excluded by .dockerignore): pass them at run time. Without
# DATABASE_URL the embedded PostgreSQL runs inside the container under /data (non-hosted mode only).

ARG NODE_IMAGE=node:22.24.0-bookworm-slim

# ---------------------------------------------------------------------------------------- build
FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@10.34.10 --activate
WORKDIR /app
# Manifests first so the dependency layer is cached across source edits.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/ packages/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @buildparty/web run build

# -------------------------------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=2567 \
    DATA_DIR=/data
WORKDIR /app
COPY --from=build --chown=node:node /app /app
# Embedded PostgreSQL refuses to run as root; everything runs as the image's unprivileged `node` user.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 2567
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||2567)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/server/node_modules/tsx/dist/cli.mjs", "--conditions=@buildparty/source", "scripts/serve.ts"]
