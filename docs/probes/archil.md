# Archil capability probe — verified API surface for Build Party

Status: **verified live**, in addition to the types and docs (probe date 2026-12-13).

- Region and runtime: `aws-us-east-1`, from Windows 11, using the project-local Node 22.24.0.
- Smoke probe: three runs, all with every step `ok` except run 2. Run 2 had one transient failure, described below.
- Contract suite against real Archil: **13/13 pass**.
- Final report: `probes/archil/out/smoke-report.json`, run `20261213-115301-b647`. Run 2's report is kept as `out/smoke-report.run2-connection-closed.json`.
- After every run, the account was checked and held 0 sandboxes and 0 disks.

Probe project: `probes/archil/` (standalone npm project, `disk@1.20.0`).

Credentials:
- `smoke.ts` reads the git-ignored repo-root `.env` itself and imports only `ARCHIL_API_KEY`, `ARCHIL_REGION`, `ARCHIL_S3_BASE_URL` and `ARCHIL_MAX_THROTTLE_WAIT`. Variables already set in the environment take precedence, and the other secrets in that file are never loaded.
- The key value is registered with the report scrubber, together with any minted mount token and account identifiers (`user_…`). The output files were scanned afterwards and contained no secret value.

## How these facts were verified

| Tag | Meaning |
|---|---|
| **T** | Read in the installed type declarations. `D` = `probes/archil/node_modules/disk/dist/archil-CeYN2QNf.d.mts`, `I` = `.../disk/dist/index.d.mts`, `A` = `.../node_modules/@archildata/api-types/index.d.ts` (the OpenAPI types the SDK is generated against). `:N` is a line number. |
| **C** | Read in the SDK's compiled JS, `.../disk/dist/node/index.mjs`. Used only to confirm env var names and runtime behaviour. |
| **Doc** | Official documentation that was fetched and read (URL given). |
| **Live** | Observed against real Archil (`aws-us-east-1`) by `npm run smoke` and `npm run test:contract` with `ARCHIL_CONTRACT_LIVE=1`. Timings are wall-clock milliseconds from Windows, including WAN latency (about 250 ms per control-plane round trip). They come from run `20261213-115301-b647` unless noted. |
| **Compile** | `tsc --noEmit` passes against the installed declarations. This covers `smoke.ts`, `lib/*` and `contract/*`. |

Docs pages read: sdks/typescript, api-reference/disks/create-disk, api-reference/sandboxes/create-sandbox, compute/sandboxes/introduction, concepts/sharing-disks, concepts/branches-and-checkpoints, concepts/authorization, details/consistency, protocols/s3-api, reference/archil-cli, reference/regions, reference/limits, administration/billing, mounting/linux, compute/serverless-execution, llms.txt, archil.com/guides/evaluating-storage/can-you-fork-it, and archil.com/holiday-hackathon.

---

## 1. Client construction, auth, regions

- **Package and exports.** The npm package is `disk`, version 1.20.0 (`package.json`). Module-level helpers: `configure(opts)`, `createDisk`, `listDisks`, `getDisk`, `createSandbox`, `listSandboxes`, `getSandbox`, `exec`, `workspace`, `createApiKey`, `listApiKeys` and `deleteApiKey` (T `I`). There is also a class: `new Archil(opts)` exposes `.disks`, `.sandboxes`, `.images`, `.tokens`, `.git`, `.exec()` and `.workspace()` (T `D:2001-2050`).
- **`ArchilOptions` (T `D:1894-1930`).** The options are `apiKey`, `region`, `baseUrl`, `s3BaseUrl`, `tls.ca`, `git.endpoint`, `maxThrottleWait` (seconds to keep retrying a create/start/resume/fork while a region has no capacity) and `timeout` (per-request seconds; no limit by default).
- **Environment variables the SDK reads (C `index.mjs:4306-4321`).** Only the names in the first list are read by the SDK client:
  - `ARCHIL_API_KEY`: required unless you pass `apiKey`.
  - `ARCHIL_REGION`: required unless you pass `region`. There is no default.
  - `ARCHIL_MAX_THROTTLE_WAIT`: optional. Defaults to 10 seconds.
  - `ARCHIL_S3_BASE_URL`: optional. Without it the SDK derives the S3 host by replacing `control.` with `s3.` in the control-plane hostname.
  - `ARCHIL_GIT_URL`: optional, used for `archil.git`.

  Variables read only by the bundled CLIs, not by the client: `ARCHIL_BASE_URL` and `ARCHIL_PROFILE`.

  Variables used only by the separate Linux `archil` client: `ARCHIL_MOUNT_TOKEN` (Doc reference/archil-cli, mounting/linux).
- **Regions (C `index.mjs:103-108`; Doc reference/regions).** The SDK hard-codes four regions:
  - `aws-us-east-1`
  - `aws-us-west-2`
  - `aws-eu-west-1`
  - `gcp-us-central1`

  An unknown region throws `Unknown region "…". Valid regions: …` (Live). Sandboxes and serverless exec exist **only in the three AWS regions**. Checkpoints and branches are also documented for AWS only. Each client uses a single region. **API keys are tied to one region**: "A key for one region cannot manage disks in another" (Doc concepts/authorization).
- **Auth header.** `Authorization: Bearer key-…` (Doc api-reference/disks/create-disk).
- **Errors (Doc sdks/typescript; T `I`).** The error classes are `ArchilError`, `ArchilApiError`, `ArchilS3Error`, `SandboxPauseError`, `SandboxFileTransferError` and `ImageBuildError`. All of them carry `status`, and `code` when the server sends one. The SDK retries 429, 5xx and network errors before it throws.

## 2. Disks

- **Create (T `D:1626`; Doc create-disk).** Call `archil.disks.create({ name })` or `createDisk({ name })`, which is `POST /api/disks`.
  - `name` is required: 1–100 characters, using letters, digits, `-` and `_`.
  - Leaving out `mounts` gives you an **Archil-managed disk**, which is what checkpoints and branches need.
  - The request has **no region field and no size field**. The region comes from the client. Managed disks have no size cap on paid plans, but the Free plan is limited to 10 GB per disk.
  - Creation returns `{ disk, token, tokenIdentifier, authorizedUsers }`. The **one-time mount token** is created automatically. The probe revokes it immediately.
  - If a disk with the same name and the same configuration exists, the call returns 200 and that existing disk.
- **Get, list, delete.** Use `archil.disks.get(id)`, `list({limit,cursor,name})`, `listPage` and `listPages`, then `disk.delete()` (T `D:1581-1637`, `D:1269`). Useful disk fields:
  - `status`: one of `available | creating | deleting | deleted | failed`.
  - `capabilities`: a disk that supports checkpoints lists `["checkpoints"]` (A `:3157-3169`).
- **Reading and writing files without FUSE.** The SDK's file API on `Disk` is the S3-compatible object API (T `D:1167-1468`):
  - Read and inspect: `getObject`, `headObject`, `objectExists`, `listObjects`, `listObjectsPages`.
  - Write: `putObject` (single PUT up to 16 MiB by default, multipart above that), `appendObject` (at most 1 MiB per call, never retried automatically) and `multipart.*`.
  - Delete: `deleteObject` (idempotent) and `deleteObjects` (batches of up to 1000 keys).
  - Other: `share(key, {expiresIn})` creates a signed download URL (7 days at most). `grep` and `exec` are also on the disk object.
  - It is pure JS over HTTPS, so it **works on Windows**. Live evidence: an authenticated request from win32 on Node 22.24 reached the control plane and got 401 with a fake key.
  - **Rename is not part of the object API.** S3 CopyObject is copy-only, and the SDK has no method for it. The docs say: "For atomic renames: mount the disk as a file system or use `disk.exec`". The contract's Archil implementation supports `atomicMode: "exec-rename"`: it writes `.tmp/…` with `putObject`, then runs `mv -f` through `disk.exec`.
  - **Live timings:**
    - `putObject` takes about 250–310 ms warm. The first one after creating a disk took 1.65–1.73 s.
    - `getObject` and `headObject` take about 250–290 ms.
    - `writeAtomic` in exec-rename mode takes about 1.7 s, because it pays for a serverless exec.
  - **Live: directory markers.** Directories created through POSIX (`mkdir` or `mv` inside `disk.exec` or a mount) appear in a **recursive** `listObjects` as zero-byte keys ending in `/`, such as `.tmp/` and `scenes/a/`. Directories that exist only because of a `putObject` do not appear. The Archil provider filters out keys ending in `/`. Before that fix, the contract test "no temp objects visible" failed live.
  - **Atomicity.** A single `putObject` replaces the whole object. Conditional create is possible with `If-None-Match: *`, but the SDK has no option for it, so it needs raw REST (Doc protocols/s3-api).
  - **Flush and fsync.** An object-API write is committed to the disk when the call returns. Docs: "strongly read-after-write consistent with committed writes". There is no flush call because nothing needs flushing.
- **`disk.mount()` (T `D:1467`; C `index.mjs:2586`).** It needs `@archildata/native`, which is **not** a dependency of `disk`. Without that package it throws "Native client not available".
  - The Linux FUSE client (`curl -s https://archil.com/install | sh`) supports **Linux only**: x86-64 or arm64, root, and `/dev/fuse`. macOS gets a separate FSKit app. **There is no Windows client** (Doc mounting/linux, reference/archil-cli).
- **Limits (Doc reference/limits).**
  - Files: up to 1 PiB per file.
  - Clients: 5,000 per disk.
  - Throughput: 1 GB/s write per disk; 8 GiB/s read per client.
  - Disks per region: Free 5, Developer 1,000, Team 25,000.
  - Object API: PutObject up to 5 GiB; ListObjects and DeleteObjects up to 1000 keys per request.
  - Control-plane request body: 512 KiB.

## 3. Sandboxes

- **Create (T `D:1716-1770`; Doc create-sandbox).** Call `archil.createSandbox(req, {wait})` or `archil.sandboxes.create(...)`, which is `POST /api/sandboxes`. The SDK waits for `running` unless you pass `wait:false`.

  | Option | Notes |
  |---|---|
  | `name` | 1–63 lowercase letters, digits and `-`. Unique within the account. |
  | `vcpuCount` | 1–32. |
  | `memSizeMiB` | 256–65536. |
  | `baseImage` or `imageId` | Mutually exclusive. `imageId` comes from `images.build`. |
  | `env` | |
  | `maxTtlSeconds` | |
  | `idleTtlSeconds` | |
  | `onTimeout` | `pause` or `delete`. Can only be set at creation. |
  | `maxConcurrentExecs` | Default 32, maximum 256. |
  | `network` | Egress policy. Paid plans only. |
  | `ports` | |
  | `mounts` | See the next bullet. |
  | `labels` | Up to 32. |
  | `desktop` | |

  **Default image conflict:** the SDK comment says `ubuntu:26.04` (`D:1727`), while the docs and API reference say `node:24-bookworm`. The probe pins `node:24-bookworm`.
- **Mounts (`SandboxMountSpec`, T `D:433-445`; `ExecMountSpec`, T `D:1938-1972`; A `SandboxMount`).** Each mount takes `{ disk, path?, subdirectory?, readOnly?, conditional?, queueMs? }`.
  - **Plain (exclusive):** the mount takes the disk's root delegation. `queueMs` limits how long it waits for that.
  - **`readOnly: true`:** writes fail with EROFS. The mount never takes a delegation.
  - **`conditional: true`:** the mount writes **without** a delegation checkout. This is what lets several clients write concurrently, and the **last write to reach the disk wins**. It is *not* an ownership lock.
  - `disk_id` must match `^dsk-[0-9a-f]{16}$`, and each disk can be mounted only once per sandbox. **There is no field for selecting a branch** (Doc create-sandbox).
  - Mounts persist across stop/start and pause/resume. To replace them, pass new mounts to `start({ mounts })` while the sandbox is stopped (T `D:520-527`).
  - The guest does not receive any disk credential: the mount spec only carries the disk ID.
  - **Live: a `readOnly` mount** shows up in the guest as `dsk-…[aws-us-east-1] on /mnt/world type fuse.archil (ro,relatime,user_id=0,group_id=0,allow_other)`. Writing to it fails with `touch: cannot touch '/mnt/world/…': Read-only file system`. Platform mounts are therefore the regular Archil FUSE client.
  - **Live: the `node:24-bookworm` guest** (amd64, kernel 6.18) ships the Linux `archil` CLI preinstalled at `/usr/local/bin/archil` (`Archil Client: v1.0.0-1796426303`) and has `/dev/fuse`. The CLI-only operations therefore work inside sandboxes: `invalidate-cache`, `sync`, `checkout`, `mount --branch` and `checkpoints create`.
  - **Live: `conditional: true` was not exercised.** It is types and docs only.
- **`exec` vs `run` (T `D:576-583`, `D:705-742`).**
  - `sandbox.exec(cmd, opts)` waits for the process to exit and returns `{status, exitCode, exitReason?, stdout, stderr}`.
  - `sandbox.run(cmd, opts)` returns a `SandboxProcess` handle straight away. The handle offers:
    - `output`, an async iterator of `{stream, offset, data}` chunks; one consumer per handle
    - `sendInput`, `closeStdin`, `resize`, `kill`, `disconnect` and `wait`
    - `id` and `cursor`
  - Options: `cwd`, `env`, `timeoutSeconds` (on expiry the status becomes `timed_out`), `terminal` and `collectOutput`.
  - `sandbox.attach(processId, {offset, shared})` reattaches to a running process from any client.
  - **The SDK does not cap output size.** Callers have to bound it themselves; `ArchilSandboxProvider.exec` does this by killing the process once a byte cap is reached.
  - Sandbox commands have no per-command time limit. Serverless `disk.exec` is limited to 5 minutes and 4 MiB per output stream.
  - **Live:**
    - `exec` round trip: about 250–400 ms. The first `exec` on a new sandbox took about 2.0–2.3 s.
    - `run`: returns a handle in 263 ms. Streaming `output` followed by `wait()` worked.
    - **Run 2 failure:** one `sandbox.exec` failed immediately (230 ms) with `Error: connection_closed: Process connection closed before exit`. It was the first exec after the CLI `archil unmount` in that sandbox. Runs 1 and 3 did not hit it.
    - Consequence: treat `connection_closed` as a transient transport error. Retry idempotent commands, and reattach non-idempotent ones with `attach(processId, {offset})`. The smoke probe now retries once, visibly: both attempts are recorded.
- **File transfer (T `D:402-413`; C `index.mjs:3322-3392`).**
  - `sandbox.files.uploadFile(bytes|Blob|stream, remotePath, {mode})` streams over stdin to a temp file, then runs `chmod` and `mv -f` (an atomic replace that also creates parent directories).
  - `sandbox.files.downloadFile(remotePath, chunk => …)` runs `cat` and streams the output.
  - Errors surface as `SandboxFileTransferError`. Both calls use the process channel rather than a separate file API.
- **Lifecycle (T `D:585-627`; Doc sandboxes).**

  | Call | What it does |
  |---|---|
  | `refresh()` | Re-reads the sandbox's state. |
  | `start({mounts?})` | Cold boot from disk. |
  | `stop()` | SIGTERM, then VM shutdown. The root fs and mounted disks are kept, and the root disk is checkpointed. |
  | `pause()` | Keeps memory and processes; throws `SandboxPauseError` on failure. |
  | `resume()` | Continues a paused sandbox. |
  | `setTimeout({timeoutSeconds, idleTtlSeconds})` | Changes the TTLs. |
  | `delete()` | Deletes the root fs. The sandbox must be stopped, exited or failed first, and it cannot have forks. |

  Lifecycle calls wait by default; pass `{wait:false}` to return early. **Connecting to a paused sandbox returns 409**, so call `resume()` first.

  **Live timings** (1 vCPU, 2 GiB, `node:24-bookworm`, waiting for the state change):

  | Operation | Time |
  |---|---|
  | `create` to `running` | 1.2–3.8 s |
  | `stop` | about 1.03 s |
  | `start` to `running` | 2.4–3.0 s |
  | `delete` | about 0.27–0.30 s |
  | `getSandbox(id)` (reattach) | about 0.25 s |

  After stop/start, the worker's `/root/bp-state/state.json` and `/work/out/model.gltf` were intact. `stop()` set `checkpoint` (the root-disk checkpoint) on the sandbox. `pause` and `resume` were **not** exercised live.
- **Readiness.** `create` and `start` wait for `running`. `status` takes the values `pending | running | pausing | paused | stopping | stopped | exited | failed | deleting | deleted` (A `SandboxState`).
- **Session expiry.**
  - `maxTtlSeconds` is 60–86400 (default 86400). `idleTtlSeconds` is 0–86400 (default 1800).
  - Only open process connections count as activity.
  - Free-plan sessions last 30 minutes at most.
  - **Conflict:** the docs say "at most 24 hours", while the OpenAPI types say "36 hours at most" (A `:2433`, `:2447`). Plan for 24 hours.
- **Fork (T `D:594-603`; A fork route `:1318-1347`, `ForkSandboxRequest`).** Call `sandbox.fork({name?, labels?, wait?})`.
  - The fork checkpoints the sandbox's **root disk** and branches it.
  - **A sandbox with mounts must be stopped before forking** (T `D:1758-1762`; Doc). Otherwise the call returns 409 `sandbox_fork_mounted`.
  - **Additional mounts are shared, not branched.** The fork mounts the same disks as a new client, so exclusive mounts conflict.
  - A sandbox without mounts can be forked while running, paused or stopped. Forking a running sandbox pauses it briefly and drops attached process connections.
  - Forks can themselves be forked.
  - The REST call accepts `checkpoint` to fork saved state without touching the source. The SDK passes this internally.
  - **Live: forking a running reader with a `readOnly` mount was refused** in 2.35 s with `ArchilApiError` 409, `code: "sandbox_fork_mounted"`. The message was "sandbox has mounted disks: disk dsk-… is mounted at /mnt/world; stop the sandbox before forking it". The rule applies to read-only mounts too.
  - Because `fork()` pauses the source before it sends the request, the refused source was left in status `pending` (resuming) and not `running`. **Call `refresh()` or wait for `running` after a failed fork.**
  - **Live: forking a stopped sandbox without mounts** took 2.15 s. The fork booted `running` and saw the source's `/root` state file and its `/work/out` artifact, both byte-identical (sha256 matched).
- **Reattach by ID.** `archil.getSandbox(id)` or `archil.sandboxes.get(id)`. You can also look sandboxes up with `list({ name, namePrefix, labels, disk })`.
- **Limits and plans.**
  - Size: 1–32 vCPU and 0.25–64 GiB memory, on x86-64.
  - Concurrent sandboxes: Free 5, Developer 20, Team 250.
  - Free-plan egress is restricted to a managed allowlist and cannot be changed.

## 4. Consistency (Doc details/consistency, concepts/sharing-disks, protocols/s3-api)

- **The disk itself.** The disk is strongly consistent and renames are atomic. Staleness comes only from the read and write caches on mounted clients.
- **Mounted writers** buffer writes and send them roughly once a second. These calls wait until the writes reach the disk:
  - `fsync`/`fdatasync`
  - `archil sync <mnt>`
  - `archil checkin`
  - `archil unmount`
  - `close`, unless the writer holds a delegation
  - a clean sandbox `stop` or `pause`, which flushes the root fs and every mounted disk
- **How a reader sees a writer's new files.**
  - `open()` rechecks the file with the disk (client 0.8.29 and later). An already-open file can keep serving stale data, so close and reopen it.
  - Attributes are cached for up to 30 seconds.
  - **Directory listings are cached for up to 5 minutes.** `archil set-cache-expiry <dir> --readdir-expiry 0` turns this off.
  - `archil invalidate-cache <mnt|file>` drops cached data.
  - Documented hand-off pattern: the writer runs `archil sync` or `fsync`, the orchestrator signals the reader (rather than having readers poll the filesystem), and the reader runs `archil invalidate-cache` before it reads.
  - The docs do not say whether the `archil` CLI exists in sandbox guests. **Live: it is preinstalled in `node:24-bookworm` sandboxes.** In every run, both readers ran `archil invalidate-cache /mnt/world` then `sha256sum` on the scene and matched the writer's hash **on the first attempt**. That pass took about 260–310 ms per reader and ran about 0.6 s after the writer's `putObject` returned. The readers had not listed the directory beforehand, so their caches were cold. Behaviour without `invalidate-cache` was not tested separately.
- **Writes through the object API** are committed on return, and **S3 reads are always fresh**. "Writes made through a mount become visible to the S3 API after `fsync` or a background flush commits them". A conflicting `PutObject` or `DeleteObject` on a file a mount is actively writing under a delegation returns **409**.
- **Single-writer ownership.**
  - **Exclusive** (a plain sandbox mount, or `archil mount --exclusive`) holds the disk's root delegation. Other clients can only read.
  - **Conditional** sandbox mounts take no delegation, and the last writer wins.
  - **`archil checkout <path>`** gives an exclusive lock on a subtree. Other writers, including S3 `PutObject`, are refused until `archil checkin`.
  - **Automatic delegation:** a sole writable client gets a whole-disk delegation after about 10 seconds of quiet, or about 10 minutes after an S3 write. Archil revokes it when another client mounts the disk or an S3 request touches it.
  - **Orphaned delegations** stay in place until they are released. The SDK offers `disk.listDelegations()` and `disk.revokeDelegation({clientId, inodeId})` for this (T `D:1229-1252`).
  - Unsent writes are lost on a crash, so unmount (or at least sync) before stopping a sandbox.

## 5. Checkpoints and branches

- **Creating a checkpoint: CLI only.** No method in `disk` 1.20.0 and no route in the OpenAPI types creates a checkpoint. The checkpoint routes in A are: `POST/GET /api/disks/{id}/branches`, `GET /api/disks/{id}/branches/{name}` and `GET /api/disks/{id}/checkpoints/{from}/diff/{to}`. The only documented command is `archil checkpoints create <MOUNTPOINT> <NAME>`, which takes no flags and must run on a disk **mounted by the Linux client**. Checkpoint names must be unique per branch.
- **Listing checkpoints: CLI only.** `archil checkpoints list <DISK_ID> --region R [--branch B] [--json]` (needs `ARCHIL_API_KEY`).
- **Diffing checkpoints.** Use the REST route `GET /api/disks/{id}/checkpoints/{from}/diff/{to}?branch=`, which has no SDK method, or the CLI command `archil diff <DISK_ID> <FROM> <TO> --region R [--branch B] [--name-status]`.
- **Creating a branch: SDK, REST and CLI.**
  - SDK: `disk.createBranch({ name, fromCheckpoint, fromBranch?, idempotencyKey? })` (T `D:825-839`, `D:1253-1261`).
  - REST: `POST /api/disks/{id}/branches`.
  - Errors: 409 if the name exists or the checkpoint is **not yet committed**; 404 if the checkpoint or branch is missing.
  - Other SDK calls: `disk.listBranches()` and `disk.getBranch(name)`. `Branch` has the fields `{root_filesystem_id, branch_name, filesystem_id, from_checkpoint_name, from_checkpoint_filesystem_id, created_at}`.
  - CLI: `archil branches --region R create <DISK_ID> <BRANCH> --from-checkpoint <CKPT> [--from-branch <B>]` and `archil branches --region R list <DISK_ID>`.
- **Nested branches** are supported (`fromBranch` / `--from-branch`).
- **Using a branch.**
  - Mount it with `archil mount <org>/<disk> <mnt> --region R --branch <B>` (Linux).
  - Address it over S3 as **bucket `{diskId}.{branch}`**.
  - Read a past state with `GET/HEAD ...?versionId=<checkpoint>` (Doc protocols/s3-api).
  - The SDK `Disk` object always targets the root bucket. That is why `lib/archil-s3.ts` exists: it does raw REST with `Bearer <api key>`, which the docs allow.
- **A sandbox mount cannot select a branch.** The schema has no branch field and `disk_id` must be a `dsk-…` ID. The sandbox page says "mount a branch of that disk" but documents no way to do it from the sandbox API.
- **Retention:** "Deleting individual branches or checkpoints is not currently supported". **There is no merge-back** ("Branches diverge and don't merge back into their parent"). A branch is **not a security boundary**, because credentials cover every branch.
- **Live, full chain inside a sandbox, total about 2.4 s:**
  - The CLI was preinstalled.
  - `/dev/fuse` was present.
  - Minting a one-use, 30-minute token took 267 ms.
  - `archil mount <org>/<disk> /mnt/bp-ckpt --region aws-us-east-1` took 409 ms. The token was passed as `ARCHIL_MOUNT_TOKEN` in the process environment.
  - `archil sync` took 247 ms.
  - `archil checkpoints create` took 268 ms and printed "Checkpoint '…' created successfully."
  - `archil unmount` took 249 ms.
  - Revoking the token took 261 ms.
- **Live: branches.**
  - `disk.createBranch` succeeded on the **first attempt** right after the checkpoint (258 ms), so no 409 "not committed" was seen. `getBranch` took 292 ms and `listBranches` 269 ms.
  - The branch's `filesystem_id` has the same `dsk-<16 hex>` form as a disk ID. **Not tested:** whether that ID is accepted as a sandbox mount `disk_id`. That use is undocumented, so do not rely on it.
  - On the branch bucket `{disk}.{branch}`, the first GET took 1.75–1.95 s and later ones about 250 ms. A PUT took 0.8–1.1 s.
  - After editing the branch, the parent's sha256 was unchanged and so was `GET …?versionId=<checkpoint>` (252 ms).
  - The nested branch chain worked in the live contract suite: checkpoint on a branch via `archil mount --branch`, then `createBranch({fromBranch})`, then `listBranches()` lineage. That test took 6.5 s.
  - **A disk that still has branches and checkpoints was deleted with `disk.delete()`** (305 ms), and afterwards the account listed no disks. Branch and checkpoint history therefore disappears together with its disk.
  - Provider bug found live: 409 covers both "name exists" and "not committed". A provider that retries every 409 spends about 55 s on a duplicate name. `ArchilStorageProvider.branch` now checks `getBranch` before it retries.
- **Requirements:** a managed disk, the proprietary format and an AWS region. Bring-your-own-bucket disks cannot checkpoint on Developer or Team plans. Median times: checkpoint about 13 ms, branch about 33 ms.

## 6. Credentials

| Credential | How it is issued | Scope |
|---|---|---|
| **API key** | Console, or `archil.createApiKey({name, description, permissions?})` (A `CreateApiTokenRequest`). | Full access to the organization's disks and sandboxes **in one region**. `permissions` defaults to `*`, and the scope strings are undocumented apart from `workspace:exec`. |
| **Disk mount token** | `disk.addUser({ type:"token", nickname, ttl?, expiresAt?, oneUse?, readOnly? })` (A `TokenUser:3030`). `disk.createToken(nickname)` is the no-options shortcut. Revoke with `disk.removeTokenUser(identifier)`. | One disk, **including all its branches**. Shown only once. Pass it as `ARCHIL_MOUNT_TOKEN` in the environment, never in argv. |
| **S3 credentials** | `disk.createS3Credentials({ nickname?, ttl?, expiresAt?, readOnly? })`. | The whole disk, with no per-prefix scoping. Keep them server-side and give browsers `disk.share()` URLs instead. |
| **AWS IAM / STS** | `addUser({type:"awssts", principal, ttl?, oneUse?, readOnly?})`. | |
| **Sandbox port tokens** | `sandbox.createPortToken(port, {ttl})`. | HTTP access to one port. |

- **Sandbox mounts need no credential in the guest.**
- **Must never leave the trusted server:** the API key, S3 secret keys, and any mount token that is not single-use and short-lived.
- The probe mints a `oneUse`, 30-minute token only for the CLI checkpoint step, passes it through the process environment, and revokes it in `finally`.

## 7. Pricing and quotas for cost controls (Doc administration/billing, reference/limits)

- **Plans.**
  - Free: $0. 5 disks, 10 GB per disk, 5 concurrent sandboxes, sessions of at most 30 minutes. The monthly allowance is 1,000 exec calls and 1 vCPU-hour of sandbox time. **These are hard caps.**
  - Developer: $10 monthly minimum, 20 concurrent sandboxes.
  - Team: $500 monthly minimum, 250 concurrent sandboxes, plus $500 per extra block of 500.
- **Storage:** $0.20 per GiB-month of active data. Managed disks add $0.025 per GB-month of archive storage. Branches bill only the data they add.
- **Sandbox compute:** $0.055 per vCPU-hour plus $0.020 per GiB-hour, sampled each minute. Paused and stopped sandboxes are not charged for compute.
- **Serverless exec and grep:** $0.05 per 1,000 calls. An exec larger than 2 vCPU / 4 GiB counts as several calls.
- **Egress:** $0.07 per GB out of Archil. Traffic inside Archil is free.
- **Fan-out caps to enforce in the app:**
  - the plan's concurrent-sandbox limit
  - `maxConcurrentExecs` per sandbox
  - `onTimeout:"delete"` plus a short `maxTtlSeconds` for throwaway workers
  - the 5-minute limit on serverless exec
  - `maxThrottleWait`, so capacity waits are bounded
- **Hackathon context:** $100 of credits for one month; submissions close Dec 14 11:59pm PT (archil.com/holiday-hackathon).

---

## Operation → interface → verified by

"Live" times are from run `20261213-115301-b647` unless noted. Operations that were not run live are marked **types/docs only**.

| Operation | SDK method | REST / S3 | Linux CLI | Verified by |
|---|---|---|---|---|
| Configure client, auth | `new Archil({apiKey,region,...})`, `configure()` | Bearer key | — | T `D:1894`, C `:4306`, **Live** |
| Create disk | `archil.disks.create({name})` | `POST /api/disks` | — | **Live** 1.9–2.9 s; `capabilities: ["checkpoints"]`; status `available` right away |
| Revoke auto mount token | `disk.removeTokenUser(id)` | `DELETE /api/disks/{id}/users/token` | — | **Live** 0.27 s |
| Get / list / delete disk | `disks.get`, `disks.list`, `disk.delete()` | `GET/DELETE /api/disks/{id}` | — | **Live** get 0.26 s, delete 0.31 s (also works with branches present) |
| Read/write/stat/list/delete file | `getObject`, `putObject`, `headObject`, `listObjects`, `deleteObject` | S3 `/{diskId}/{key}` | — | **Live** 0.25–0.31 s warm; first PUT about 1.7 s; contract suite 13/13 |
| Atomic temp + rename | — | — (CopyObject is copy-only) | `mv` in `disk.exec` | **Live** about 1.7 s per write (contract, exec-rename mode) |
| Flush (object API) | not needed: committed on return | — | — | **Live** (readers saw the data on the first try) + Doc |
| Flush (mounted writer) | — | — | `archil sync <mnt>`, `fsync`, `unmount` | **Live** `archil sync` 0.25 s (CLI mount) |
| Reader refresh | — | — | `archil invalidate-cache <mnt>` | **Live** (0.26–0.31 s including sha256) |
| Create sandbox with `readOnly` mount | `archil.sandboxes.create` / `archil.createSandbox` | `POST /api/sandboxes` | — | **Live** 1.2–3.8 s; EROFS confirmed |
| Sandbox with `conditional: true` mount | same | same | — | **types/docs only** |
| Sandbox with plain (exclusive) mount and `queueMs` | same | same | — | **types/docs only** |
| Blocking command | `sandbox.exec` | process WebSocket | — | **Live** 0.25–0.4 s warm; one transient `connection_closed` in run 2 |
| Streamed command | `sandbox.run` → `output` / `wait` | process WebSocket | — | **Live** 0.26 s to handle |
| Reattach to a process | `sandbox.attach(id,{offset,shared})` | — | — | **types/docs only** |
| Upload / download file | `sandbox.files.uploadFile` / `downloadFile` | process channel | — | **Live** upload 2.0–2.6 s (first process on that sandbox), download 0.25 s |
| Stop / start | `stop()` / `start()` | `POST /api/sandboxes/{sid}/stop|start` | — | **Live** stop about 1.03 s, start 2.4–3.0 s; root fs survives |
| Pause / resume | `pause()` / `resume()` | `POST .../pause|resume` | — | **types/docs only** |
| Delete sandbox | `delete()` | `DELETE /api/sandboxes/{sid}` | — | **Live** about 0.27–0.30 s after stop |
| Fork a stopped sandbox (no mounts) | `sandbox.fork()` | `POST /api/sandboxes/{sid}/fork` | — | **Live** 2.15–3.0 s; state inherited |
| Fork a running sandbox with mounts | `sandbox.fork()` | same | — | **Live** refused with 409 `sandbox_fork_mounted` |
| Reattach to a sandbox by ID | `archil.getSandbox(id)` / `sandboxes.get` | `GET /api/sandboxes/{sid}` | — | **Live** 0.25 s |
| Set TTLs | `sandbox.setTimeout()` | `POST .../timeout` | — | **types/docs only** (the smoke probe sets TTLs at create) |
| Purpose-scoped mount token | `disk.addUser({type:"token",ttl,oneUse})` | `POST /api/disks/{id}/users` | — | **Live** 0.27 s; revoked in 0.26 s |
| **Create checkpoint** | **none** | **none** | `archil checkpoints create <mnt> <name>` | **Live** 0.27 s (inside a sandbox, on a CLI mount) |
| List checkpoints | none | none | `archil checkpoints list` | **types/docs only** |
| Diff checkpoints | none | `GET /api/disks/{id}/checkpoints/{from}/diff/{to}` | `archil diff` | **types/docs only** |
| Create branch | `disk.createBranch({name,fromCheckpoint})` | `POST /api/disks/{id}/branches` | `archil branches create` | **Live** 0.26 s, first attempt |
| Nested branch | `createBranch({fromBranch})` | same | `--from-branch` | **Live** (contract suite) |
| List / get branch | `listBranches()`, `getBranch()` | `GET .../branches[/{name}]` | `archil branches list` | **Live** 0.27 s / 0.29 s |
| Read/write a branch | none (Disk is root-only) | S3 bucket `{diskId}.{branch}` with Bearer key | `archil mount --branch` | **Live** (S3 GET, PUT and list; `mount --branch` in the contract suite) |
| Read at a checkpoint | none | S3 `GET ...?versionId=<ckpt>` | — | **Live** 0.25 s |
| Mount a branch through the sandbox API | **not supported** | **not supported** (no field; the branch `filesystem_id` looks like `dsk-…` but is untested) | `archil mount --branch` inside the guest | Doc + **Live** (CLI route) |
| Delete branch/checkpoint, merge | **not supported** | **not supported** | **not supported** | Doc (deleting the disk removes them: **Live**) |
| Delegations | `disk.listDelegations()`, `revokeDelegation()` | `/api/disks/{id}/delegations` | `archil checkout/checkin` | **types/docs only** |

## Still unverified live

- `conditional: true` and plain (exclusive, `queueMs`) sandbox mounts. Also concurrent writers and how a 409 from an S3 PUT against an active mount delegation behaves.
- Behaviour without `invalidate-cache`: how stale a reader is when it relies only on `open()` rechecks and on cached directory listings.
- `pause` / `resume` (including `SandboxPauseError`), `setTimeout`, idle expiry, `onTimeout: "delete"` expiry, `attach()`, `kill()`, PTY, and exceeding output bounds.
- `archil checkpoints list`, `archil diff` and the REST diff route; branch creation hitting 409 "not committed" (never observed).
- Whether a branch `filesystem_id` (`dsk-…`) is accepted as a sandbox mount `disk_id`. It is undocumented; do not use it.
- Free-plan limits: the account plan was not inspected.
- Windows `disk.mount()`, because `@archildata/native` is not installed.

Rerun:

```bash
cd probes/archil
npm run smoke                       # reads ../../.env (ARCHIL_* only), writes out/smoke-report.json
npm run smoke -- --dry-run          # plan only, no network
ARCHIL_CONTRACT_LIVE=1 npm run test:contract   # live contract needs ARCHIL_API_KEY/ARCHIL_REGION in the environment
```

The smoke probe costs well under $0.05 per run: 4 sandboxes of about 30 s each at 1 vCPU / 2 GiB, plus one small disk that is deleted at the end.

## Where the brief's assumptions differ from the platform

| Brief assumed | Reality |
|---|---|
| `archil.createSandbox` | **Exists** (module function, plus `archil.sandboxes.create`). |
| `sandbox.exec` / `sandbox.run` | **Both exist.** `exec` blocks and returns the result; `run` returns a streaming handle. Neither caps output size, so the caller must. |
| Sandbox file transfer | **Exists** as `sandbox.files.uploadFile` / `downloadFile`. It is implemented over the process channel (`cat` and `mv`), not as a separate file API. |
| `readOnly: true` mounts | **Exist.** |
| `conditional: true` writer mounts | **Exist, but conditional means lock-free concurrent writes with last-writer-wins**, not a guarded single writer. Single-writer ownership needs a plain (exclusive) mount, `archil checkout`, or app-level discipline (the trusted Node service is the only writer through the object API). |
| `sandbox.fork()` | **Exists.** A sandbox with mounts **must be stopped first**; live, it returned 409 `sandbox_fork_mounted`, even for a `readOnly` mount. Mounted disks are **shared, not branched**; only the root fs is branched. |
| CLI checkpoints and branches | **Checkpoint creation is CLI-only and needs a Linux FUSE mount. Live: it works inside a sandbox (CLI preinstalled, `/dev/fuse` present).** There is no SDK or REST call to create or list checkpoints. Branch creation, though, **is** in the SDK and REST (`disk.createBranch`). |
| (implicit) Sandboxes can mount a branch | **Not supported.** Use S3 `{disk}.{branch}` or Linux `archil mount --branch`. |
| (implicit) The Node service could mount the disk | **No Windows client.** `disk.mount()` needs an uninstalled native package. Use the object API instead. |
| (implicit) Delete or merge branches | **Not supported.** |
| (implicit) One API key works everywhere | **API keys are per region.** |
| (implicit) `npx archil` is the mount CLI | **Two different tools share the name `archil`.** The npm `archil` CLI handles login, disk and sandbox. The Linux `archil` binary handles mount, checkpoints, branches, sync and invalidate-cache. The `disk` package itself installs the `disk` and `sandbox` bins. |
| Node 22.14 is fine | **It is not. Every network call fails** (next section). |


## Node 22.14 (Live)

- `disk@1.20.0` and its dependency `undici@8.14.1` declare `engines.node >= 22.19.0`. `npm install` prints EBADENGINE warnings but installs anyway.
- **On the system Node 22.14.0, with the real key:**
  - `import "disk"` succeeds, and so do the constructor checks.
  - **Every HTTP request then throws `TypeError: Cannot read properties of undefined (reading 'bind')`** at `node_modules/undici/lib/interceptor/decompress.js:78:30`.
  - That line runs `createZstdDecompress.bind(...)` when undici's module loads. `zlib.createZstdDecompress` does not exist in Node 22.14 (`typeof` reports `undefined`), and undici is loaded lazily on the first request.
  - Result: the SDK cannot make any control-plane, S3 or exec call on 22.14. It fails before any network traffic.
- **The live runs used a project-local Node instead.** The system Node was not changed. `probes/archil/package.json` has the devDependency `"node": "22.24.0"` (the npm `node` package), so `npm run …` resolves `node` to `node_modules/.bin/node`, which is v22.24.0.
  - This was added before the "do not upgrade Node" instruction arrived. It affects only this probe directory.
  - Removing it means `npm uninstall node` in `probes/archil`. The probe will then refuse to start (exit 3) until the machine has Node 22.19 or later.
- **Decision for the app:** the workspace that imports `disk` needs Node 22.19 or later. Earlier versions are a hard failure, not just a warning.
- `smoke.ts` checks `process.versions.node` and exits with code 3 and an explanation on versions earlier than 22.19.

## Contract (probes/archil/contract)

- `types.ts`: `StorageProvider` and `SandboxProvider`, with capability flags. Both `mergeBranch` and `deleteCheckpointOrBranch` are typed `false`.
- `local-storage.ts`: **LOCAL**, the filesystem double. It is not Archil. Behaviour:
  - Each world lives in an isolated directory.
  - Every write is temp file, then fsync, then rename.
  - Checkpoints are immutable hard-link snapshots (copies if linking fails), with a manifest of sha256 hashes.
  - Branches are independent directories with `lineage.json`.
  - Nested branches work. History cannot be deleted and nothing merges.
- `archil-storage.ts`: the Archil `StorageProvider`. Root disk via the SDK object API; branches and checkpoint reads via S3 `{disk}.{branch}` and `?versionId=`; checkpoints via the in-sandbox CLI `Checkpointer`.
  - **Run live.** It passed the full suite after two fixes that the live run uncovered: filtering out directory markers, and not retrying a 409 on a duplicate branch name.
- `archil-sandbox.ts`: the Archil `SandboxProvider`, with bounded streamed exec, upload/download, lifecycle, fork and reattach.
  - It compiles, and the smoke probe exercises the same SDK calls live. The provider class itself has no live test suite yet.
- `storage.contract.ts`: one suite with 13 checks, run once per implementation. Results:
  - LOCAL: `npm run test:contract` → **13/13 pass**. The live Archil suite is skipped unless `ARCHIL_CONTRACT_LIVE=1`.
  - **Archil, live with `ARCHIL_CONTRACT_LIVE=1`: 13/13 pass, about 29 s.** The full checkpoint → branch → nested-branch chain took about 18 s.
  - Combined run: **26/26**.
  - `npm run typecheck` (`tsc --noEmit`, with `skipLibCheck: false`) → clean against the installed `disk` declarations.
