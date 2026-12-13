/**
 * Provider contracts for Build Party world storage and agent sandboxes.
 *
 * Every capability that is not universally supported is a flag; callers check the flag instead of
 * catching. Evidence for each Archil flag: docs/probes/archil.md.
 */
import type { CallOptions, OperationLog, ProviderName } from "./ops.js";

export type { CallOptions, OperationEvent, OperationListener, OperationLog, ProviderName } from "./ops.js";

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

/** Persisted record of a world disk. */
export interface DiskRecord {
  provider: ProviderName;
  /** Archil: `dsk-<16 hex>`. Local: `local-<16 hex>`. */
  diskId: string;
  name: string;
  /** Archil region (`aws-us-east-1`), or `local`. */
  region: string;
  /** ISO-8601. */
  createdAt: string;
}

/** One branch of a disk. `branch` undefined = the disk's root. */
export interface DiskRef {
  readonly diskId: string;
  readonly branch?: string;
}

export interface ObjectStat {
  key: string;
  size: number;
  etag?: string;
  modifiedAt?: string;
}

export interface ListResult {
  objects: ObjectStat[];
  /** Immediate sub-"directories" (non-recursive listing only), each ending in "/". */
  prefixes: string[];
}

export interface WriteOptions extends CallOptions {
  contentType?: string;
  /**
   * Create-only: fail with `AlreadyExists` if the key exists. Requires `capabilities.conditionalCreate`.
   * Local: hard-link of a fsynced temp file (atomic, race-free). Archil: S3 `If-None-Match: *`.
   */
  ifAbsent?: boolean;
}

export interface WriteResult extends ObjectStat {
  /** What the provider guaranteed when the call returned. */
  durability: Durability;
}

export type Durability = "committed-on-return" | "fsync";

export interface FlushResult {
  kind: "committed" | "noop-already-committed";
}

export interface VerifyResult {
  ok: boolean;
  /** `sha256:<hex>` actually served (absent when the object is missing). */
  actual?: string;
  size?: number;
  missing: boolean;
}

export interface CheckpointTimings {
  /** Total ms for createCheckpoint. */
  totalMs: number;
  /** Named steps (Archil: sandbox create, token mint, mount, sync, checkpoint, unmount, revoke, destroy). */
  steps: { step: string; ms: number; ok: boolean }[];
  /** Archil: the checkpoint ran in an already-warm tool sandbox (no create / destroy on the path). */
  warm?: boolean;
}

export interface CheckpointInfo {
  name: string;
  ref: DiskRef;
  /** ISO-8601 (local clock at creation). */
  createdAt: string;
  timings?: CheckpointTimings;
}

export interface BranchInfo {
  ref: DiskRef & { branch: string };
  fromCheckpoint: string;
  /** Branch the checkpoint was taken on; undefined = root. */
  fromBranch?: string;
  createdAt: string;
  /** Archil: the branch's own filesystem id (`dsk-…` form). NOT usable as a sandbox mount. */
  filesystemId?: string;
}

export interface StorageCapabilities {
  readonly provider: ProviderName;
  /** What a returned write guarantees. Archil object API: committed-on-return. Local: fsync. */
  readonly durability: Durability;
  /**
   * How writeAtomic achieves atomic replace.
   *  - `object-put`: a single object PUT replaces the whole object (readers see old or new).
   *  - `temp-rename`: temp file + fsync + rename (+ directory fsync where the OS allows).
   *  - `exec-rename`: Archil `.tmp/` PUT then `mv -f` through serverless `disk.exec` (opt-in, slow).
   */
  readonly atomicWrite: "object-put" | "temp-rename" | "exec-rename";
  /** `write({ifAbsent:true})` is supported. */
  readonly conditionalCreate: boolean;
  readonly checkpoints: boolean;
  readonly listCheckpoints: boolean;
  /** Archil: "Deleting individual branches or checkpoints is not currently supported". */
  readonly checkpointDelete: false;
  readonly branchDelete: false;
  /** Archil: "Branches diverge and don't merge back". */
  readonly mergeBranch: false;
  readonly branches: boolean;
  readonly nestedBranches: boolean;
  readonly readAtCheckpoint: boolean;
  /** A sandbox mount can select a branch. Archil: false (no field; only the guest CLI `--branch`). */
  readonly mountBranch: false;
  /** Checkpoint diff. Archil: REST/CLI only, unverified live -> false here. */
  readonly diffCheckpoints: false;
  /** Branches are a security boundary. Archil: false (credentials cover every branch). */
  readonly branchIsSecurityBoundary: false;
}

export interface CreateBranchOptions extends CallOptions {
  fromCheckpoint: string;
  /** Branch the checkpoint was taken on; omit for root. */
  fromBranch?: string;
}

export interface StorageProvider {
  readonly provider: ProviderName;
  readonly capabilities: StorageCapabilities;
  readonly log: OperationLog;

  // --- disk lifecycle
  createDisk(name: string, opts?: CallOptions): Promise<DiskRecord>;
  getDisk(diskId: string, opts?: CallOptions): Promise<DiskRecord>;
  deleteDisk(diskId: string, opts?: CallOptions): Promise<void>;
  /** Disks whose name starts with `namePrefix` (cleanup / verification). */
  listDisks(namePrefix?: string, opts?: CallOptions): Promise<DiskRecord[]>;

  // --- files (per disk + branch)
  read(ref: DiskRef, key: string, opts?: CallOptions & { maxBytes?: number }): Promise<Uint8Array>;
  write(ref: DiskRef, key: string, data: Uint8Array | string, opts?: WriteOptions): Promise<WriteResult>;
  /** Replace so that no reader observes a partial object; see `capabilities.atomicWrite`. */
  writeAtomic(ref: DiskRef, key: string, data: Uint8Array | string, opts?: WriteOptions): Promise<WriteResult>;
  /** null when absent. */
  stat(ref: DiskRef, key: string, opts?: CallOptions): Promise<ObjectStat | null>;
  exists(ref: DiskRef, key: string, opts?: CallOptions): Promise<boolean>;
  list(ref: DiskRef, prefix?: string, opts?: CallOptions & { recursive?: boolean }): Promise<ListResult>;
  /** Idempotent. */
  delete(ref: DiskRef, key: string, opts?: CallOptions): Promise<void>;
  flush(ref: DiskRef, opts?: CallOptions): Promise<FlushResult>;
  /** Re-hash the served bytes. `sha256` may be hex or `sha256:<hex>`. */
  verify(ref: DiskRef, key: string, sha256: string, opts?: CallOptions): Promise<VerifyResult>;

  // --- history
  createCheckpoint(ref: DiskRef, name: string, opts?: CallOptions): Promise<CheckpointInfo>;
  /** Throws Unsupported when `!capabilities.listCheckpoints`. */
  listCheckpoints(ref: DiskRef, opts?: CallOptions): Promise<CheckpointInfo[]>;
  createBranch(diskId: string, name: string, opts: CreateBranchOptions): Promise<BranchInfo>;
  listBranches(diskId: string, opts?: CallOptions): Promise<BranchInfo[]>;
  readAtCheckpoint(ref: DiskRef, checkpoint: string, key: string, opts?: CallOptions): Promise<Uint8Array>;
}

// ---------------------------------------------------------------------------------------------
// Sandboxes
// ---------------------------------------------------------------------------------------------

export interface SandboxMount {
  /** Root disk id. Branches cannot be mounted through the sandbox API (`mountBranch === false`). */
  diskId: string;
  /** Absolute guest path. */
  path: string;
  readOnly?: boolean;
  /**
   * Archil `conditional: true`: writes WITHOUT a delegation; concurrent writers are
   * last-write-wins. NOT an ownership lock. Unverified live.
   */
  conditional?: boolean;
}

export interface SandboxCreateSpec {
  /** Archil: base image (default `node:24-bookworm`). Local: name of an allow-listed runner. */
  image?: string;
  mounts?: SandboxMount[];
  env?: Record<string, string>;
  /** Hard session lifetime. Archil: 60 s .. 24 h. */
  timeoutMs?: number;
  /** Idle expiry (no process connection). 0 disables. */
  idleTimeoutMs?: number;
  /** What happens at timeout (Archil; default `delete` for throwaway workers). */
  onTimeout?: "pause" | "delete";
  labels?: Record<string, string>;
  /** Archil: 1-63 of [a-z0-9-]. Generated when omitted. */
  name?: string;
  vcpu?: number;
  memoryMiB?: number;
}

export type SandboxStatus =
  | "pending"
  | "running"
  | "pausing"
  | "paused"
  | "stopping"
  | "stopped"
  | "exited"
  | "failed"
  | "deleting"
  | "deleted";

export interface SandboxInfo {
  id: string;
  name: string;
  provider: ProviderName;
  status: SandboxStatus;
  labels: Record<string, string>;
  mounts: SandboxMount[];
  createdAt: string;
  /** Hard expiry of the current session, if known. */
  expiresAt?: string;
}

export interface ExecOptions extends CallOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Hard timeout; the process is killed when it expires. Required. */
  timeoutMs: number;
  /** Hard cap on retained stdout+stderr bytes; the process is killed when exceeded. Required. */
  maxOutputBytes: number;
  onOutput?: (stream: "stdout" | "stderr", data: Uint8Array) => void;
  /** Retry once on a transport error before the process started (Archil `connection_closed`). Default false. */
  idempotent?: boolean;
  /** Short non-secret label for the operation log (e.g. `checkpoint.mount`). */
  label?: string;
}

export type ExecStatus = "exited" | "timeout" | "output-limit" | "cancelled" | "failed";

export interface ExecResult {
  status: ExecStatus;
  /** Present when the process exited. */
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  ms: number;
}

export interface TransferOptions extends CallOptions {
  maxBytes: number;
  mode?: number;
}

export interface SandboxCapabilities {
  readonly provider: ProviderName;
  readonly mounts: boolean;
  readonly pause: boolean;
  readonly stopStart: boolean;
  readonly fork: boolean;
  readonly reattach: boolean;
  /** Arbitrary argv (Archil) vs. allow-listed runner only (local). */
  readonly arbitraryCommands: boolean;
  /** exec transport takes a shell string (argv is quoted by the audited `quoteArgv`). */
  readonly shellStringTransport: boolean;
}

export interface SandboxProvider {
  readonly provider: ProviderName;
  readonly capabilities: SandboxCapabilities;
  readonly log: OperationLog;

  create(spec: SandboxCreateSpec, opts?: CallOptions): Promise<SandboxInfo>;
  /** Reattach by id. */
  get(id: string, opts?: CallOptions): Promise<SandboxInfo>;
  status(id: string, opts?: CallOptions): Promise<SandboxStatus>;
  /** argv only. Never a shell string. */
  exec(id: string, argv: readonly string[], opts: ExecOptions): Promise<ExecResult>;
  upload(id: string, guestPath: string, data: Uint8Array, opts: TransferOptions): Promise<void>;
  download(id: string, guestPath: string, opts: TransferOptions): Promise<Uint8Array>;
  stop(id: string, opts?: CallOptions): Promise<SandboxInfo>;
  start(id: string, opts?: CallOptions): Promise<SandboxInfo>;
  pause(id: string, opts?: CallOptions): Promise<SandboxInfo>;
  resume(id: string, opts?: CallOptions): Promise<SandboxInfo>;
  /** Only from an unmounted template; waits for the source to leave `pending`. */
  fork(id: string, opts?: CallOptions & { name?: string; labels?: Record<string, string> }): Promise<SandboxInfo>;
  destroy(id: string, opts?: CallOptions): Promise<void>;
  /** Milliseconds until the session's hard expiry (undefined when unknown). */
  remainingMs(info: SandboxInfo, now?: number): number | undefined;
}
