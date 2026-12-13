# @buildparty/archil

Server-side storage and sandbox layer for Build Party: world disks on **Archil** managed disks,
agent tools in **Archil sandboxes**, and clearly-labelled **local** stand-ins (`provider: "local"`)
for development without credentials. Evidence for every Archil behaviour: `docs/probes/archil.md`.

> **Node only. Never import from the browser bundle.** `exports` has only a `node` condition
> (`@buildparty/source` is nested under `node` too), so browser resolution fails; `src/index.ts`
> also throws at import time if `window`/`document` exist. The Archil SDK needs **Node ≥ 22.19**;
> run through pnpm (`useNodeVersion: 22.24.0`). `ArchilStorageProvider` refuses older Node.

## Public API

```ts
import {
  ArchilStorageProvider, ArchilSandboxProvider, archilOptionsFromEnv,   // Archil
  LocalStorageProvider, LocalSandboxProvider,                           // local (NOT Archil)
  WorldDisk, importJobOutputs, readJobOutputManifest, JobOutputManifest,
  createOperationLog, recordOperations, quoteArgv,
} from "@buildparty/archil";

const log = createOperationLog();                 // "Behind the world": real ops + timings
log.subscribe((e) => panel.push(e));              // { op, target (sanitised), ms, ok, provider, attempts, error? }
const storage = new ArchilStorageProvider({ ...archilOptionsFromEnv(), log });
const disk = await storage.createDisk("wld-abc");  // { provider, diskId, name, region, createdAt }
const world = new WorldDisk(storage, { diskId: disk.diskId });
```

- **`StorageProvider`** — `createDisk/getDisk/deleteDisk/listDisks`; per `(diskId, branch)`:
  `read/write/writeAtomic/stat/exists/list/delete/flush/verify`; `createCheckpoint`, `listCheckpoints`,
  `createBranch(diskId, name, { fromCheckpoint, fromBranch })`, `listBranches`, `readAtCheckpoint`.
  `write(..., { ifAbsent: true })` is create-only. Every call takes `{ signal, timeoutMs }`.
- **`SandboxProvider`** — `create({ image, mounts, env, timeoutMs, idleTimeoutMs, labels, ... })`,
  `get` (reattach), `status`, `exec(id, argv, { timeoutMs, maxOutputBytes, onOutput, signal })`,
  `upload/download` (size-capped), `stop/start/pause/resume`, `fork`, `destroy`, `remainingMs`.
- **Errors** — `StorageError` with `code`: `NotFound | AlreadyExists | Conflict | Unsupported | Transient |
  Auth | QuotaExceeded | Invalid | Timeout | Aborted | LimitExceeded | Integrity | Forbidden | Internal`
  (plus `instanceof` subclasses). Only `Transient` is retried (bounded, exponential backoff + jitter), and only
  for idempotent operations. Archil 409s without a code are marked `ambiguous`.
- **`WorldDisk`** — layout, blobs, revisions, index, integrity, releases, saves/branches (below).
- **Handoff** — `JobOutputManifest` (zod; accepts the worker's full `job-output.json`: `status`, `result`,
  `worker`, `timings`, ... are typed loosely and preserved; files stay strict; non-`ok` jobs are refused),
  `readJobOutputManifest`, `parseJobOutputManifest`, `importJobOutputs(source, manifest, disk, { concurrency,
  transfer, packMaxBytes, probeNode, limits })` → `{ files, importedBytes, stats }`.

## Capability matrix

| | Local | Archil |
|---|---|---|
| `durability` | `fsync` | `committed-on-return` (object API) |
| `atomicWrite` | `temp-rename` (temp + fsync + rename + dir fsync where the OS allows) | `object-put` (one PUT replaces the object); opt-in `exec-rename` via `disk.exec` |
| `conditionalCreate` | yes (hard link of a fsynced temp) | yes (S3 `If-None-Match: *`, **verified live**) |
| `checkpoints` | yes (hard-link snapshots) | yes — Linux CLI in a short-lived trusted sandbox |
| `listCheckpoints` | yes | **no** (CLI-only, would need the API key in the guest) → use `WorldDisk` save records |
| `readAtCheckpoint` | yes | yes (S3 `?versionId=`) |
| `branches` / `nestedBranches` | yes / yes | yes / yes |
| `checkpointDelete`, `branchDelete`, `mergeBranch` | false | false (platform) |
| `mountBranch` | false | false (no sandbox-API field) |
| `diffCheckpoints` | false | false (REST/CLI only, unverified) |
| `branchIsSecurityBoundary` | false | false |
| sandbox `arbitraryCommands` | **no** — allow-listed Node runner only | yes (argv → `quoteArgv`) |
| sandbox `mounts`, `pause`, `fork` | no, no, no | yes (readOnly verified; pause types-only), yes |

## Archil specifics

- Credentials only from server env (`ARCHIL_API_KEY`, `ARCHIL_REGION`, optional `ARCHIL_S3_BASE_URL`,
  `ARCHIL_MAX_THROTTLE_WAIT`). Sandbox env is refused if it contains a secret by name or by value;
  error messages are scrubbed. The auto mount token from `createDisk` is revoked immediately.
- Branch files and checkpoint reads use raw S3 (`{disk}.{branch}`, `?versionId=`), because the SDK's
  `Disk` targets root only. Directory-marker keys (`…/`) are filtered from listings.
- `createCheckpoint`: warm pool of ONE trusted tool sandbox (no mounts, no env, TTL 10 min,
  `onTimeout: delete`; lazy, reused for `keepWarmMs` — default 120 s, 0 under test runners —, recycled
  before its TTL, recreated when lost; `prewarmCheckpoints()`; `dispose()` waits and destroys) →
  one-use 30-min mount token → ONE exec of a constant `sh -c` script with positional args:
  `mkdir`, `archil mount [--branch]` (token in that process env only, unset after mounting), `sync`,
  `checkpoints create`, always `unmount` → revoke the token. `fused: false` runs one exec per step.
  Step timings (incl. `chain.*` from in-guest markers, `warm`) are returned in `CheckpointInfo.timings`.
  The CLI is never installed via `curl | sh` (missing CLI → `Unsupported`).
- `download` of a missing guest file → `NotFound` (the SDK wraps `cat`'s error as a 500; only its
  `No such file` / `Is a directory` / `Permission denied` diagnostics are reclassified, transport
  failures stay `Transient`).
- `createBranch` disambiguates 409 with `getBranch` (exists → `AlreadyExists`; else retry "not committed").
- `exec`: argv only. The transport needs a string, so argv goes through the single audited
  `quoteArgv` (single-quote every word; NUL refused; `eval`/`exec`/`.` refused as argv[0]), tested
  against a real `sh`. Output is streamed with a hard byte cap; cap/timeout/abort kill the process.
  `connection_closed` is retried once on a fresh connection only for `idempotent: true` commands.
  One SDK `Sandbox` object is cached per id (re-creating it re-opened the process connection: ~1.3 s/exec
  instead of ~0.25 s, measured live).
- `fork` refuses any sandbox with mounts (platform 409 `sandbox_fork_mounted`) and waits for the
  source to leave `pending` afterwards.

## Job output import (handoff)

1. one concurrent round of world-disk `stat`s (already stored? external `dependsOn` present?);
2. Archil (argv sandboxes): ONE `node -e <constant PROBE_SCRIPT> -- <jobDir> <limits> <pack:bytes:path>...`
   exec that lstat()s, opens with `O_NOFOLLOW|O_NONBLOCK`, fstat()s (same inode), realpath-confines to the
   job dir and sha256-hashes every output, returning the bytes (base64) of not-yet-stored outputs within
   `packMaxBytes` (default 256 KiB; larger outputs download in parallel). Every output is validated before anything is stored. No `node` in the
   guest → `stat` + per-file downloads;
3. bounded concurrency (default 6): download (unless packed) → length + sha256 re-checked locally →
   `putBlob`. A stored blob is skipped only if it exists with the declared size AND the sandbox-side hash
   equals the manifest hash. `stats` reports the path taken.

## Local providers (labelled `local`, never presented as Archil)

- `LocalStorageProvider({ root })` → `<root>/<diskId>/<branch|@root>/{files,tmp,checkpoints}/…`.
  Keys are validated (no `..`, absolute, drive, backslash, NUL, control chars), resolved, prefix-checked
  and realpath-checked (symlink/junction escapes → `Forbidden`). Branches are independent hard-link
  copies of a checkpoint with `lineage.json`.
- `LocalSandboxProvider({ scratchRoot, runners: { name: "/abs/worker.js" } })` runs ONLY
  `process.execPath <runner> ...argv[1..]` (`shell: false`), cwd in a per-sandbox scratch dir, env
  allow-list, timeout, output cap, kill on cancel. Guest paths (`/work/jobs/<jobId>/…`) map into the
  scratch dir. It is not an isolation boundary.

## World disk layout

```
world.json                                   WorldIndex (rebuildable)
revisions/<revisionId>/manifest.json         immutable, canonical JSON — the commit point
revisions/<revisionId>/operations.json       OperationsFile (hash in manifest.checksums)
objects/<hex>.json  terrain/<hex>.bin  models/<hex>.glb  textures/<hex>.ktx2  audio/<hex>.ogg
animations/<hex>.glb  behaviours/<hex>.json  recipes/<hex>.json  previews/<hex>.png|webp
collision/<hex>.bin                          BPCM v1 meshes (magic, version, header/size, indices checked)
releases/<releaseId>/manifest.json           ReleaseManifest
saves/<checkpointId>.json                    save record: provider checkpoint ↔ revision + manifest hash
branch.json                                  identity marker on branches we create
```
`<hex>` is the 64-hex part of `sha256:<hex>`. Blobs are size/magic/JSON/MIME-checked per kind.

- `putBlob(kind, bytes)` (idempotent, race-safe; ONE create-only write on the happy path, `stat` only when
  the key exists, wrong-size objects replaced), `getBlob` (hash-verified; bounded LRU cache), `hasBlob`,
  `statBlob` (one concurrent round of `stat`s). `collision` lookups also find older meshes under `terrain/`.
- `writeRevision(manifest, operations)` — protocol schemas; every referenced hash must exist on this
  disk (`MissingDependenciesError`). Default `verifyDependencies: "incremental"`: references in
  `knownHashes` (e.g. the parent revision's refs) or already seen by this instance (putBlob / getBlob /
  stat / verify hits; blobs are immutable and never deleted by us) are skipped; the rest get targeted
  `stat`s (bounded concurrency) — never a folder listing. `"full"` lists every blob folder (strict).
  operations.json and manifest.json are create-only puts (read back only on AlreadyExists); operations.json then manifest.json written immutably (identical →
  idempotent, different → `Conflict`); then `world.json` head advances.
- `readRevision`, `listRevisions`, `readWorldIndex`/`writeWorldIndex`, `rebuildIndex()`,
  `findOrphans()` (report only), `verifyRevision()`.
- `writeRelease`, `exportRelease(revisionId, { releaseId })` — only the manifest, reachable blobs and
  the release manifest/thumbnail (never operations.json, saves, chat, notes, drafts, logs);
  `copyReleaseTo(otherDisk, revisionId)` for remixes into a new disk.
- `createSave(...)` / `listSaves` / `branchFromSave(checkpointId, name)` — verifies the branch holds the
  saved manifest hash, writes `branch.json` to the branch and checks it did not land on the parent.

## Tests

`npx pnpm@10.34.10 --filter @buildparty/archil test` — contract suite vs. local, WorldDisk, handoff,
local sandbox, quoting/injection, ops/retry. Live (creates `bp-test-*` resources, cleans up, checks the
account for leftovers, writes `test-results/live-timings.json`):
`ARCHIL_CONTRACT_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/archil test:live`.
