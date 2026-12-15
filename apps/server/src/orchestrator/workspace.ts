/**
 * Builder workspaces: ONE persistent sandbox per active builder per world/branch, created lazily,
 * reused across that builder's jobs, stopped when idle and transparently recreated after expiry or
 * a restart (the `sandboxes` table is the durable record; everything inside the sandbox can be
 * reconstructed: the worker bundle is uploaded once per sandbox and verified by sha256, job
 * directories are `/work/jobs/<workerJobId>`).
 *
 * - local: `LocalSandboxProvider` whose ONLY allow-listed runner is the worker bundle; the pinned
 *   world revision is passed by descriptor (worldRef pointing at the local world disk directory).
 * - archil: `ArchilSandboxProvider`; the world disk is mounted read-only at `/world`.
 *
 * Jobs in one workspace run serially (one builder's jobs are serial anyway); different builders
 * have different workspaces and run in parallel.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ArchilSandboxProvider, type ArchilStorageProvider, type ImportResult, LocalSandboxProvider, type SandboxProvider, type WorldDisk, importJobOutputs } from "@buildparty/archil";
import { type RunToolResult, type ToolArgs, type ToolName, WorkerClient } from "@buildparty/worker";
import type { Db } from "../db/db.js";
import type { Logger } from "../log/logger.js";
import type { DiskWorldStorage } from "../storage/disk-storage.js";
// --- branching: fork worlds live on storage branches, which sandboxes cannot mount
import { handoffMount, materializeWorldInputs } from "../branching/handoff.js";
import { parseDiskLocator } from "../storage/disk-storage.js";
// --- end branching

export const GUEST_BUNDLE = "/work/bin/worker.bundle.mjs";
export const ARCHIL_WORLD_MOUNT = "/world";

export interface WorkspaceOptions {
  db: Db;
  storage: DiskWorldStorage;
  /** Absolute path of `apps/worker/dist/worker.bundle.mjs`. */
  bundlePath: string;
  /** Local sandboxes' scratch directory. */
  scratchRoot: string;
  logger?: Logger | undefined;
  /** Stop sandboxes idle for this long (default 10 min). */
  idleStopMs?: number;
  /** Archil sandbox session lifetime (default 2 h, paused at timeout). */
  sessionMs?: number;
  /** Name prefix of Archil sandboxes (tests use `bp-test-`). */
  namePrefix?: string;
  archilImage?: string | null;
  /**
   * Live server secret values (config.secretValues). The sandbox providers refuse any env map that
   * carries one, by value as well as by name (without this only names were checked).
   */
  secretValues?: readonly string[];
}

interface Live {
  key: string;
  rowId: string;
  userId: string;
  worldId: string;
  branchId: string;
  diskId: string;
  sandboxId: string;
  bundleVerified: boolean;
  lastUsed: number;
  queue: Promise<unknown>;
  busy: number;
  /** Last world revision this sandbox's mount was refreshed for (Archil mount caches, see refreshMount). */
  mountRevisionId?: string;
}

export interface ToolRun<T extends ToolName> {
  workerJobId: string;
  tool: T;
  args: ToolArgs<T>;
  seed: number;
  inputs?: Record<string, Uint8Array>;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (fraction: number, message: string | null) => void;
  /** Pin the world revision the tool reads. */
  world: { revisionId: string; manifestHash: string } | null;
}

export class Workspaces {
  readonly mode: "local" | "archil";
  readonly provider: SandboxProvider;
  private readonly live = new Map<string, Live>();
  private readonly bundle: { bytes: Uint8Array; sha256: string };
  private timer: NodeJS.Timeout | null = null;
  readonly stats = { created: 0, reused: 0, recreated: 0, bundleUploads: 0, stopped: 0, mountRefreshes: 0 };

  constructor(private readonly o: WorkspaceOptions) {
    if (!existsSync(o.bundlePath)) throw new Error(`worker bundle missing at ${o.bundlePath}; run the worker package's bundle script`);
    const bytes = new Uint8Array(readFileSync(o.bundlePath));
    this.bundle = { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
    this.mode = o.storage.provider === "archil" ? "archil" : "local";
    if (this.mode === "archil") {
      const client = (o.storage.storage as ArchilStorageProvider).client;
      this.provider = new ArchilSandboxProvider({ client, secretValues: [...(o.secretValues ?? [])] });
    } else {
      this.provider = new LocalSandboxProvider({ scratchRoot: o.scratchRoot, runners: { worker: o.bundlePath }, secretValues: o.secretValues ?? [] });
    }
    const idle = o.idleStopMs ?? 600_000;
    this.timer = setInterval(() => void this.stopIdle(idle).catch(() => undefined), Math.min(60_000, Math.max(1000, idle / 2)));
    this.timer.unref();
  }

  get bundleSha256(): string {
    return this.bundle.sha256;
  }

  private async diskIdOf(worldId: string): Promise<string> {
    const r = await this.o.db.query<{ diskId: string }>(`SELECT storage_disk_id AS "diskId" FROM worlds WHERE id = $1`, [worldId]);
    const d = r.rows[0]?.diskId;
    if (!d) throw new Error(`world ${worldId} has no disk`);
    return d;
  }

  /** World mount (Archil) or local disk directory (local) the worker reads the pinned revision from. */
  private mountFor(diskId: string): string {
    if (this.mode === "archil") return ARCHIL_WORLD_MOUNT;
    const root = (this.o.storage.storage as unknown as { root: string }).root;
    return join(root, diskId, "@root", "files");
  }

  private async createSandbox(l: Pick<Live, "userId" | "worldId" | "branchId" | "diskId">): Promise<string> {
    const name = `${this.o.namePrefix ?? "bp-"}ws-${randomBytes(5).toString("hex")}`;
    if (this.mode === "archil") {
      const info = await this.provider.create({
        name,
        ...(this.o.archilImage ? { image: this.o.archilImage } : {}),
        // --- branching: a branch locator is never mounted (that would silently mount the ROOT).
        mounts: parseDiskLocator(l.diskId).branch ? [] : [{ diskId: l.diskId, path: ARCHIL_WORLD_MOUNT, readOnly: true }],
        timeoutMs: this.o.sessionMs ?? 2 * 3_600_000,
        onTimeout: "pause",
        labels: { app: "build-party", role: "agent-workspace" },
        vcpu: 1,
        memoryMiB: 1024,
      });
      return info.id;
    }
    const info = await this.provider.create({ image: "worker", name, timeoutMs: this.o.sessionMs ?? 2 * 3_600_000 });
    return info.id;
  }

  private async ensureRunning(l: Live): Promise<void> {
    let status: string;
    try {
      status = await this.provider.status(l.sandboxId);
    } catch {
      status = "missing";
    }
    if (status === "running") return;
    if (status === "stopped" || status === "paused" || status === "exited") {
      try {
        if (status === "paused") await this.provider.resume(l.sandboxId);
        else await this.provider.start(l.sandboxId);
        if ((await this.provider.status(l.sandboxId)) === "running") {
          l.bundleVerified = false;
          return;
        }
      } catch {
        /* fall through: recreate */
      }
    }
    // Expired, deleted or unknown to this process: recreate from durable data.
    l.sandboxId = await this.createSandbox(l);
    l.bundleVerified = false;
    this.stats.recreated += 1;
    await this.o.db.query(`UPDATE sandboxes SET provider_sandbox_id = $2, status = 'ready', bundle_sha256 = NULL, last_used_at = now() WHERE id = $1`, [l.rowId, l.sandboxId]);
    this.o.logger?.info("agent workspace recreated", { worldId: l.worldId, sandboxId: l.sandboxId, mode: this.mode });
  }

  /**
   * A warm Archil sandbox's FUSE mount caches directory listings for up to 5 minutes, so a revision
   * committed after the previous job (written through the object API) can be invisible to the reader
   * ("revision ... is not on the world mount"). Documented hand-off (docs/probes/archil.md §4): the
   * writer has committed, the orchestrator signals, the reader runs `archil invalidate-cache` before
   * reading. Done once per new revision per sandbox (~0.3 s live); a failure is logged and the worker
   * still reports `worldUnavailable` if the revision really is missing.
   */
  private async refreshMount(l: Live, revisionId: string): Promise<void> {
    if (this.mode !== "archil" || l.mountRevisionId === revisionId) return;
    const r = await this.provider.exec(l.sandboxId, ["archil", "invalidate-cache", ARCHIL_WORLD_MOUNT], { timeoutMs: 60_000, maxOutputBytes: 2000, idempotent: true }).catch((e: unknown) => ({ exitCode: -1, stdout: "", stderr: String(e) }));
    if (r.exitCode === 0) {
      l.mountRevisionId = revisionId;
      this.stats.mountRefreshes += 1;
    } else this.o.logger?.warn("archil invalidate-cache failed", { sandboxId: l.sandboxId, exitCode: r.exitCode, stderr: String(r.stderr ?? "").slice(0, 200) });
  }

  /** Upload the bundle once per sandbox; verify the guest copy by sha256 (Archil). */
  private async ensureBundle(l: Live): Promise<void> {
    if (l.bundleVerified || this.mode === "local") {
      l.bundleVerified = true;
      return;
    }
    const check = async () => {
      const r = await this.provider.exec(l.sandboxId, ["node", "-e", `const c=require("crypto"),f=require("fs");try{process.stdout.write(c.createHash("sha256").update(f.readFileSync(${JSON.stringify(GUEST_BUNDLE)})).digest("hex"))}catch{}`], { timeoutMs: 60_000, maxOutputBytes: 1000, idempotent: true });
      return r.stdout.trim();
    };
    if ((await check()) !== this.bundle.sha256) {
      await this.provider.upload(l.sandboxId, GUEST_BUNDLE, this.bundle.bytes, { maxBytes: 64 * 1024 * 1024 });
      this.stats.bundleUploads += 1;
      const got = await check();
      if (got !== this.bundle.sha256) throw new Error(`worker bundle hash mismatch in sandbox (${got.slice(0, 12)} != ${this.bundle.sha256.slice(0, 12)})`);
    }
    l.bundleVerified = true;
    await this.o.db.query(`UPDATE sandboxes SET bundle_sha256 = $2 WHERE id = $1`, [l.rowId, this.bundle.sha256]);
  }

  private async open(userId: string, worldId: string, branchId: string): Promise<Live> {
    const key = `${userId}/${worldId}/${branchId}`;
    const existing = this.live.get(key);
    if (existing) {
      this.stats.reused += 1;
      return existing;
    }
    const diskId = await this.diskIdOf(worldId);
    const row = await this.o.db.query<{ id: string; sandboxId: string | null; provider: string; bundle: string | null }>(
      `SELECT id, provider_sandbox_id AS "sandboxId", provider, bundle_sha256 AS bundle FROM sandboxes WHERE user_id = $1 AND world_id = $2 AND branch_id = $3`,
      [userId, worldId, branchId],
    );
    let rowId = row.rows[0]?.id;
    let sandboxId = row.rows[0]?.provider === this.mode ? row.rows[0]?.sandboxId ?? null : null;
    if (!rowId) {
      rowId = `sbx_${randomBytes(10).toString("hex")}`;
      await this.o.db.query(
        `INSERT INTO sandboxes (id, user_id, world_id, branch_id, provider, status) VALUES ($1, $2, $3, $4, $5, 'creating')
         ON CONFLICT (user_id, world_id, branch_id) DO NOTHING`,
        [rowId, userId, worldId, branchId, this.mode],
      );
      const again = await this.o.db.query<{ id: string }>(`SELECT id FROM sandboxes WHERE user_id = $1 AND world_id = $2 AND branch_id = $3`, [userId, worldId, branchId]);
      rowId = again.rows[0]!.id;
    }
    if (!sandboxId) {
      sandboxId = await this.createSandbox({ userId, worldId, branchId, diskId });
      this.stats.created += 1;
      await this.o.db.query(`UPDATE sandboxes SET provider = $2, provider_sandbox_id = $3, status = 'ready', bundle_sha256 = NULL, last_used_at = now() WHERE id = $1`, [rowId, this.mode, sandboxId]);
    }
    const l: Live = { key, rowId, userId, worldId, branchId, diskId, sandboxId, bundleVerified: false, lastUsed: Date.now(), queue: Promise.resolve(), busy: 0 };
    this.live.set(key, l);
    return l;
  }

  /** Run one worker tool in the builder's workspace (serial per workspace). */
  async runTool<T extends ToolName>(owner: { userId: string; worldId: string; branchId: string }, run: ToolRun<T>): Promise<RunToolResult<T>> {
    const l = await this.open(owner.userId, owner.worldId, owner.branchId);
    const task = async (): Promise<RunToolResult<T>> => {
      // A job stopped (cancelled / lease lost) while it waited in this queue gives its turn up
      // instead of holding the builder's workspace for a result nobody will read.
      if (run.signal?.aborted) throw new Error("tool run cancelled while queued");
      l.busy += 1;
      l.lastUsed = Date.now();
      try {
        await this.ensureRunning(l);
        await this.ensureBundle(l);
        const client = new WorkerClient({ sandboxProvider: this.provider, sandboxId: l.sandboxId });
        // --- branching: fork world -> pinned immutable files handed over as job inputs (no mount).
        let inputs = run.inputs;
        let mount: string | null = null;
        if (run.world && parseDiskLocator(l.diskId).branch) {
          const m = await materializeWorldInputs(this.o.storage.open(l.diskId), run.world.revisionId, run.world.manifestHash);
          inputs = { ...(run.inputs ?? {}), ...m.inputs };
          mount = handoffMount(this.mode, run.workerJobId);
        }
        // --- end branching
        if (run.world && !mount) await this.refreshMount(l, run.world.revisionId);
        return await client.runTool({
          jobId: run.workerJobId,
          tool: run.tool,
          args: run.args,
          seed: run.seed,
          ...(inputs ? { inputs } : {}),
          ...(run.signal ? { signal: run.signal } : {}),
          timeoutMs: run.timeoutMs ?? 300_000,
          ...(run.world ? { worldRef: { mount: mount ?? this.mountFor(l.diskId), revisionId: run.world.revisionId, manifestHash: run.world.manifestHash } } : {}),
          onProgress: (line) => {
            if (line.t === "progress") run.onProgress?.(line.total > 0 ? line.done / line.total : NaN, line.label);
            else if (line.t === "step" && line.status !== "done") run.onProgress?.(NaN, line.label);
          },
        });
      } finally {
        l.busy -= 1;
        l.lastUsed = Date.now();
        await this.o.db.query(`UPDATE sandboxes SET last_used_at = now(), status = 'ready' WHERE id = $1`, [l.rowId]).catch(() => undefined);
      }
    };
    const p = l.queue.then(task, task);
    l.queue = p.catch(() => undefined);
    return p;
  }

  /** Import a successful run's outputs onto the world disk (idempotent: present blobs are skipped). */
  async importOutputs(result: RunToolResult<ToolName>, disk: WorldDisk): Promise<ImportResult> {
    if (!result.manifest) throw new Error("worker run has no output manifest");
    return importJobOutputs(result.source, result.manifest, disk);
  }

  /** Stop sandboxes idle for longer than `idleMs` (state is reconstructible; resume on next use). */
  async stopIdle(idleMs: number): Promise<number> {
    let n = 0;
    for (const l of this.live.values()) {
      if (l.busy > 0 || Date.now() - l.lastUsed < idleMs) continue;
      try {
        await this.provider.stop(l.sandboxId);
        n += 1;
        this.stats.stopped += 1;
        await this.o.db.query(`UPDATE sandboxes SET status = 'stopped' WHERE id = $1`, [l.rowId]);
      } catch {
        /* already gone */
      }
      this.live.delete(l.key);
    }
    return n;
  }

  /** Stop every workspace (shutdown) or destroy them (tests). */
  async closeAll(o: { destroy?: boolean } = {}): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const l of [...this.live.values()]) {
      await l.queue.catch(() => undefined);
      try {
        if (o.destroy) {
          await this.provider.destroy(l.sandboxId);
          await this.o.db.query(`UPDATE sandboxes SET status = 'deleted' WHERE id = $1`, [l.rowId]).catch(() => undefined);
        } else {
          await this.provider.stop(l.sandboxId);
          await this.o.db.query(`UPDATE sandboxes SET status = 'stopped' WHERE id = $1`, [l.rowId]).catch(() => undefined);
        }
      } catch {
        /* best effort */
      }
      this.live.delete(l.key);
    }
  }

  liveSandboxIds(): string[] {
    return [...this.live.values()].map((l) => l.sandboxId);
  }
}
