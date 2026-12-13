/**
 * Build Party provider contracts, derived from what Archil (`disk` 1.20.0)
 * actually offers. See docs/probes/archil.md for the evidence behind each
 * capability flag.
 *
 * Design rules that come straight from the platform:
 *  - World files are addressed by key relative to the world root (S3-style,
 *    forward slashes, no `..`). The trusted Node service uses the object API —
 *    it never needs a FUSE mount (none exists on Windows anyway).
 *  - Checkpoints are immutable and cannot be deleted; branches start from a
 *    committed checkpoint, are independent, can be nested, and never merge back.
 *  - A branch is NOT a security boundary (credentials cover every branch).
 */

/** A world disk, or one branch of it. */
export interface WorldRef {
  /** Provider ID of the root world disk (Archil: `dsk-…`; LOCAL: directory name). */
  readonly diskId: string;
  /** Branch name, or undefined for the root. */
  readonly branch?: string;
  /** Human name given at creation. */
  readonly name: string;
}

export interface ObjectStat {
  key: string;
  size: number;
  /** Provider entity tag, if any (Archil: quoted MD5 for single-part objects). */
  etag?: string;
  modifiedAt?: Date;
}

export interface ListResult {
  objects: ObjectStat[];
  /** Immediate "directories" when listing non-recursively. */
  prefixes: string[];
}

export interface CheckpointRef {
  readonly name: string;
  readonly world: WorldRef;
  readonly createdAt: Date;
}

export interface BranchInfo {
  readonly ref: WorldRef;
  readonly fromCheckpoint: string;
  /** Branch the checkpoint was taken on; undefined = root. */
  readonly fromBranch?: string;
  readonly createdAt: Date;
}

export interface FlushResult {
  /**
   * What the flush actually guaranteed:
   *  - "committed": data is on the provider's durable store and visible to new readers
   *  - "noop-already-committed": writes through this provider are committed on return
   */
  readonly kind: "committed" | "noop-already-committed";
}

export interface StorageCapabilities {
  readonly provider: "local" | "archil";
  /** writeAtomic replaces the object in one step (readers see old or new, never partial). */
  readonly atomicReplace: boolean;
  /** writeAtomic uses a real temp-file + rename on a POSIX filesystem. */
  readonly tempRename: boolean;
  readonly checkpoints: boolean;
  readonly branches: boolean;
  readonly nestedBranches: boolean;
  readonly readAtCheckpoint: boolean;
  /** Archil: false ("Deleting individual branches or checkpoints is not currently supported"). */
  readonly deleteCheckpointOrBranch: false;
  /** Archil: false ("Branches diverge and don't merge back into their parent"). */
  readonly mergeBranch: false;
}

export interface StorageProvider {
  readonly capabilities: StorageCapabilities;

  // --- world-disk lifecycle
  createWorld(name: string): Promise<WorldRef>;
  getWorld(diskId: string): Promise<WorldRef>;
  deleteWorld(ref: WorldRef): Promise<void>;

  // --- files
  read(ref: WorldRef, key: string): Promise<Uint8Array>;
  /** Returns null if absent. */
  stat(ref: WorldRef, key: string): Promise<ObjectStat | null>;
  write(ref: WorldRef, key: string, data: Uint8Array | string): Promise<ObjectStat>;
  /**
   * Replace `key` so that no reader can observe a partial object. Implementations
   * write to a temp key/file under `.tmp/` and rename where the platform offers
   * an atomic rename; otherwise they use a single atomic object PUT.
   */
  writeAtomic(ref: WorldRef, key: string, data: Uint8Array | string): Promise<ObjectStat>;
  list(ref: WorldRef, prefix?: string, opts?: { recursive?: boolean }): Promise<ListResult>;
  remove(ref: WorldRef, key: string): Promise<void>;
  /** Make every write that returned so far durable and visible to new readers. */
  flush(ref: WorldRef): Promise<FlushResult>;

  // --- history
  checkpoint(ref: WorldRef, name: string): Promise<CheckpointRef>;
  readAtCheckpoint(ref: WorldRef, checkpoint: string, key: string): Promise<Uint8Array>;
  branch(ref: WorldRef, opts: { name: string; fromCheckpoint: string }): Promise<BranchInfo>;
  listBranches(ref: WorldRef): Promise<BranchInfo[]>;

  // --- integrity
  /** sha256 hex of the object as the provider currently serves it. */
  hash(ref: WorldRef, key: string): Promise<string>;
  verifyHash(ref: WorldRef, key: string, sha256Hex: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Sandboxes

export interface SandboxMountRequest {
  /** Root world disk ID. Archil sandbox mounts cannot select a branch (disk_id must match ^dsk-[0-9a-f]{16}$). */
  diskId: string;
  /** Absolute guest path. */
  path: string;
  subdirectory?: string;
  /** Reader: never takes a delegation. */
  readOnly?: boolean;
  /** Shared-compatible writer: writes without a delegation checkout. */
  conditional?: boolean;
}

export interface SandboxSpec {
  name: string;
  image?: string;
  vcpu?: number;
  memoryMiB?: number;
  env?: Record<string, string>;
  mounts?: SandboxMountRequest[];
  /** Hard session lifetime, seconds (Archil: 60..86400). */
  maxTtlSeconds?: number;
  /** Seconds without a process connection before pause (0 disables). */
  idleTtlSeconds?: number;
  onTimeout?: "pause" | "delete";
  labels?: Record<string, string>;
}

export type SandboxState = "pending" | "running" | "pausing" | "paused" | "stopping" | "stopped" | "exited" | "failed" | "deleting" | "deleted";

export interface SandboxHandle {
  readonly id: string;
  readonly name: string;
  readonly state: SandboxState;
}

export interface ExecRequest {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutSeconds: number;
  /** Hard cap on retained stdout+stderr bytes; the process is killed when exceeded. */
  maxOutputBytes: number;
  onChunk?: (stream: "stdout" | "stderr", data: Uint8Array) => void;
}

export interface ExecOutcome {
  status: "completed" | "failed" | "cancelled" | "timed_out" | "output_limit";
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  ms: number;
}

export interface SandboxProvider {
  create(spec: SandboxSpec): Promise<SandboxHandle>;
  /** Reattach to an existing sandbox by provider ID. */
  get(id: string): Promise<SandboxHandle>;
  exec(id: string, req: ExecRequest): Promise<ExecOutcome>;
  upload(id: string, data: Uint8Array, guestPath: string, mode?: number): Promise<void>;
  download(id: string, guestPath: string, maxBytes: number): Promise<Uint8Array>;
  pause(id: string): Promise<SandboxHandle>;
  resume(id: string): Promise<SandboxHandle>;
  stop(id: string): Promise<SandboxHandle>;
  start(id: string): Promise<SandboxHandle>;
  /** Archil: a sandbox with mounts must be stopped first; forks share (not branch) mounted disks. */
  fork(id: string, name?: string): Promise<SandboxHandle>;
  /** Stops first when required (Archil: delete requires stopped/exited/failed; no live forks). */
  destroy(id: string): Promise<void>;
}
