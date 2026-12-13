# Branching, publishing and alternatives: live Archil numbers

Source: `apps/server/test/branching-live.test.ts` (opt-in `ARCHIL_BRANCH_LIVE=1`), raw data in
`apps/server/test-results/branching-live.json`. One run, region `aws-us-east-1`, 2026-12-13,
run id `894435`. The test used real Archil disks and sandboxes with `bp-test-` names. Cleanup
deleted both test disks entirely, and no disks or sandboxes were left over. This was a single
run, so treat the numbers as indicative rather than as a benchmark.

## Results (ms)

| Step | Wall | Notes |
| --- | ---: | --- |
| Named save (HTTP) | 18 644 | Includes draining the writer and the save record. The provider checkpoint itself took 7 678 ms: a cold tool sandbox (create 2 713, destroy 1 591) plus the CLI chain (2 815, of which `checkpoints.create` was 11 ms). |
| Fork (HTTP) | 5 384 | Branch create plus manifest-hash verification and the marker round trip took 3 194; reading the base took 527; adopting it as a new world took 1 595. |
| Parent hash (14 files) | ~4 950 | Taken before and after the child commit. The two hashes were identical. |
| Child commit | 21 379 | First commit on a cold branch writer (lease, load and write over S3). |
| Child loaded in a fresh server | 19 023 | Cold load from the branch, followed by a full graph check. |
| Import one object, child to parent | 25 154 | Includes a cold parent writer on the second server. No blobs needed copying. |
| Publish (11 files, 266 KiB) | 23 376 | pin 10 608, scrub 5 484, write 4 193, byte scan 3 027. |
| Remix into a new disk (copy) | 16 906 | disk create 3 200, copy release files 6 898, graph verify 2 689, adopt 3 397. |
| Alternatives, 3 variants | 72 153 | template 18 359 (create, upload bundle, sha check, stop); 3 sequential `sandbox.fork()` calls totalling 9 863 (3 910 / 3 145 / 2 808); parallel generate plus preview 36 897; cleanup of forks then the template 5 218. |
| Choose one variant | 12 738 | Commits it as a normal proposal. |
| Account cleanup | 12 396 | Whole-disk delete of 2 disks, then a check that nothing is left. |

## Archil limits that shaped the design

- **Checkpoints and branches cannot be deleted individually.** Only deleting the whole disk
  removes them. Every named save and every fork therefore leaves a permanent checkpoint on the
  source disk, and every fork leaves a permanent branch, until the root world's disk is deleted.
  This is why there are per-user daily caps (saves 50, forks and remixes 10). Deleting a fork
  world removes its database rows, but its branch stays on the parent disk.
- **Branches cannot be mounted.** Sandbox mounts always mount the root. Jobs on fork worlds
  therefore receive the pinned revision as immutable input files (`in/world/...`) through the
  trusted server, and `createSandbox` refuses to mount a branch locator.
- **Checkpoints are created only through the CLI inside a sandbox.** That costs about 7.7 s cold
  per save, and each save briefly uses one sandbox slot.
- **`sandbox.fork()` needs an unmounted source.** A failed fork leaves the source `pending`, and
  a sandbox with forks cannot be deleted. Alternatives therefore fork sequentially from a clean,
  unmounted template that holds only the worker bundle, and clean up forks before the template.
  Fan-out is capped at 4 because the free plan allows 5 sandboxes.
- **Credentials cover all branches of a disk.** An unrelated remixer must never get a branch of
  the source disk. Remixes by strangers copy only the scrubbed release files into a new disk
  that the remixer owns. The free plan allows 5 disks, so each such remix uses one disk.

## Not measured here

- Warm checkpoints (tool sandbox kept warm). Tests run with `keepWarmMs: 0`.
- Several concurrent users, or more than one alternatives set at a time.
- Release room play on Archil. Play is covered by the local-provider tests only.
