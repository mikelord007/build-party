# Working rules for parallel build agents

Several agents work in this repository at the same time. Follow these rules exactly.

- **Stay in your assigned directories.** Never edit another package's source. If you need a change
  elsewhere, describe it in your final report.
- **pnpm**: not on PATH. Run `npx pnpm@10.34.10 <args>` from the repo root. Workspace scripts run on
  Node 22.24 automatically (`useNodeVersion` in `pnpm-workspace.yaml`); the system `node` is 22.14, which
  is too old for the Archil SDK. To run a script on the pinned Node use `npx pnpm@10.34.10 exec node ...`
  or a package script.
- **Install mutex**: `pnpm install` / `pnpm add` rewrite the shared lockfile. Before running either, take the
  lock with `mkdir .pnpm-install.lock` at the repo root (retry every ~10 s while it fails), and release it
  with `rmdir .pnpm-install.lock` immediately afterwards, even on failure. Declare dependencies in your own
  package.json, then run one `npx pnpm@10.34.10 install` under the lock. Never delete the lockfile.
- **Git**: do not commit, stash, reset or checkout. The lead commits.
- **Secrets**: the repo-root `.env` holds live keys. Never print, log, copy or commit values. Load with
  `process.loadEnvFile` / `--env-file`. Keep keys out of client bundles, AI context, logs and test output.
- **Package conventions**: scope `@buildparty/*`, ESM, TypeScript strict, `src/` → `dist/` via `tsc`,
  scripts `build`, `typecheck`, `test` (vitest). Workspace deps as `"workspace:*"`. Packages export a
  `@buildparty/source` condition pointing at `src` so tests and Vite can consume sources without a build
  (see `packages/protocol/package.json`).
- **Verified facts live in `docs/probes/*.md`** (PlayCanvas, Colyseus, Rapier, Archil, Anthropic, Meshy).
  Use those API shapes; do not guess. The design spec is `docs/design/experience.md`, tokens are
  `apps/web/src/styles/tokens.css`, brand assets are in `apps/web/public/brand/`.
- **Honesty**: never present a scripted or local result as an AI or Archil result. Label local/fixture modes.
- **Finish** with `build`, `typecheck` and `test` passing for your packages, and a concise report: public API,
  what was verified and how, what is unverified, and requests for other packages.
