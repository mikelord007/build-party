/**
 * Checkpoint creation for Archil. `disk` 1.20.0 has NO SDK/REST call that creates a checkpoint; the
 * only documented way is the Linux CLI `archil checkpoints create <MOUNTPOINT> <NAME>` on a disk
 * mounted by the Linux client. Verified live (docs/probes/archil.md §5): inside a `node:24-bookworm`
 * sandbox the CLI is preinstalled and `/dev/fuse` exists.
 *
 * Chain (nothing user-supplied is ever interpolated into a shell):
 *   1. a trusted tool sandbox (no mounts, no env, TTL `maxLifetimeMs`, onTimeout delete). It is a
 *      warm pool of size 1: created lazily, reused while warm, destroyed after `keepWarmMs` idle,
 *      recycled before its TTL, and recreated when it was lost (deleted / stopped under us);
 *   2. mint a one-use, 30-minute disk mount token (server side, SDK);
 *   3. ONE exec of a constant `sh -c` script with positional arguments (target, mountpoint, region,
 *      checkpoint name, optional branch): `mkdir`, `archil mount` (token in the process env only —
 *      never argv, never the sandbox's persistent env; unset right after the mount), `archil sync`,
 *      `archil checkpoints create`,
 *      then always `archil unmount`. It prints `@step <epoch-ms>` markers used for step timings.
 *      (`fused: false` runs the same steps as separate execs, like before.)
 *   4. finally revoke the token; destroy the sandbox unless kept warm.
 * The API key never enters the sandbox; the warm sandbox holds no credentials between checkpoints
 * (the token is per-exec env, one-use, revoked right after).
 *
 * Measured live before this design (cold, unfused): ~6.7 s per checkpoint, of which ~4.6 s was
 * sandbox create + first `archil version` + destroy. See test-results/live-timings.json.
 */
import { randomBytes } from "node:crypto";
import type { Archil, Disk } from "disk";
import { StorageError, UnsupportedError } from "../core/errors.js";
import { sanitizeId, type OperationLog } from "../core/ops.js";
import type { CheckpointTimings } from "../core/types.js";
import { ArchilSandboxProvider, DEFAULT_SANDBOX_IMAGE } from "./archil-sandbox.js";
import { archilErrorMapper, scrubMessage } from "./errors.js";

export interface ArchilCheckpointerOptions {
  client: Archil;
  region: string;
  log: OperationLog;
  image?: string;
  /**
   * Keep the tool sandbox warm for this long after a checkpoint (ms); 0 = destroy after each.
   * Default 120 s, but 0 under a test runner (`VITEST` set or `NODE_ENV=test`).
   */
  keepWarmMs?: number;
  /** Platform TTL of a tool sandbox (ms, `onTimeout: delete`). Default 10 min. Recycled 2 min before. */
  maxLifetimeMs?: number;
  /** One exec per checkpoint (default true). `false`: one exec per CLI step (diagnostics). */
  fused?: boolean;
  /** Labels added to the tool sandbox. */
  labels?: Record<string, string>;
  /** Name prefix of the tool sandbox. Default `bp-ckpt`. */
  namePrefix?: string;
  secretValues?: string[];
}

const RECYCLE_MARGIN_MS = 120_000;

/** Default warm time: on in servers, off under test runners (tests opt in explicitly). */
export function defaultKeepWarmMs(env: NodeJS.ProcessEnv = process.env): number {
  return env.VITEST !== undefined || env.NODE_ENV === "test" ? 0 : 120_000;
}

/**
 * The fused chain. A constant: every value arrives as a positional parameter ($1 target, $2 mount
 * point, $3 region, $4 checkpoint name, $5 optional branch) and is only ever used quoted.
 * Exit codes: 127 CLI missing, 10 mkdir, 11 mount, 12 sync, 13 checkpoints create,
 * 14 checkpoint created but unmount failed.
 */
export const CHECKPOINT_CHAIN_SCRIPT = [
  "set -u",
  'command -v archil >/dev/null 2>&1 || { echo "archil CLI not found" >&2; exit 127; }',
  "ts() { date +%s%3N 2>/dev/null || echo 0; }",
  'echo "@start $(ts)"',
  'mkdir -p -- "$2" || exit 10',
  'echo "@mkdir $(ts)"',
  'if [ "$#" -ge 5 ]; then archil mount "$1" "$2" --region "$3" --branch "$5" || exit 11; else archil mount "$1" "$2" --region "$3" || exit 11; fi',
  "unset ARCHIL_MOUNT_TOKEN",
  'echo "@mount $(ts)"',
  "rc=0",
  'archil sync "$2" || rc=12',
  'if [ "$rc" -eq 0 ]; then echo "@sync $(ts)"; archil checkpoints create "$2" "$4" || rc=13; fi',
  'if [ "$rc" -eq 0 ]; then echo "@checkpoints.create $(ts)"; fi',
  'if archil unmount "$2"; then echo "@unmount $(ts)"; elif [ "$rc" -eq 0 ]; then rc=14; fi',
  'rmdir -- "$2" 2>/dev/null || true',
  'exit "$rc"',
].join("\n");

const CHAIN_FAILURES: Record<number, string> = { 10: "mkdir", 11: "mount", 12: "sync", 13: "checkpoints create", 14: "unmount" };

interface ToolSandbox {
  id: string;
  createdAt: number;
}

export class ArchilCliCheckpointer {
  private readonly sandboxes: ArchilSandboxProvider;
  private tool: ToolSandbox | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly keepWarmMs: number;
  private readonly maxLifetimeMs: number;

  constructor(private readonly opts: ArchilCheckpointerOptions) {
    this.sandboxes = new ArchilSandboxProvider({ client: opts.client, log: opts.log, ...(opts.secretValues ? { secretValues: opts.secretValues } : {}) });
    this.keepWarmMs = Math.max(0, opts.keepWarmMs ?? defaultKeepWarmMs());
    this.maxLifetimeMs = Math.max(4 * 60_000, opts.maxLifetimeMs ?? 600_000);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Serialised: one checkpoint at a time per checkpointer. */
  create(disk: Disk, name: string, branch: string | undefined, signal?: AbortSignal): Promise<CheckpointTimings> {
    return this.enqueue(() => this.createNow(disk, name, branch, signal));
  }

  /** Create the tool sandbox ahead of a burst (no-op when warm or when keep-warm is off). */
  prewarm(): Promise<void> {
    if (this.keepWarmMs <= 0) return Promise.resolve();
    return this.enqueue(async () => {
      await this.acquire([], undefined);
      this.armIdleTimer();
    });
  }

  private usable(t: ToolSandbox | undefined): t is ToolSandbox {
    return t !== undefined && Date.now() - t.createdAt < this.maxLifetimeMs - RECYCLE_MARGIN_MS;
  }

  /** The warm tool sandbox, or a new one. Returns whether it was reused. */
  private async acquire(steps: CheckpointTimings["steps"], signal: AbortSignal | undefined): Promise<{ id: string; warm: boolean }> {
    if (this.usable(this.tool)) return { id: this.tool.id, warm: true };
    if (this.tool) await this.destroyTool(); // too close to its TTL: recycle
    const s = performance.now();
    try {
      const info = await this.sandboxes.create(
        {
          name: `${this.opts.namePrefix ?? "bp-ckpt"}-${randomBytes(4).toString("hex")}`,
          image: this.opts.image ?? DEFAULT_SANDBOX_IMAGE,
          timeoutMs: this.maxLifetimeMs,
          onTimeout: "delete",
          labels: { "buildparty-role": "checkpointer", ...(this.opts.labels ?? {}) },
        },
        signal ? { signal } : undefined,
      );
      this.tool = { id: info.id, createdAt: Date.now() };
      steps.push({ step: "sandbox.create", ms: Math.round(performance.now() - s), ok: true });
      return { id: info.id, warm: false };
    } catch (e) {
      steps.push({ step: "sandbox.create", ms: Math.round(performance.now() - s), ok: false });
      throw e;
    }
  }

  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.destroyTool(), this.keepWarmMs);
    this.idleTimer.unref?.();
  }

  private async createNow(disk: Disk, name: string, branch: string | undefined, signal?: AbortSignal): Promise<CheckpointTimings> {
    const t0 = performance.now();
    const steps: CheckpointTimings["steps"] = [];
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    let warm = false;
    let keep = this.keepWarmMs > 0;
    try {
      let tool = await this.acquire(steps, signal);
      warm = tool.warm;
      try {
        keep = (await this.runChain(tool.id, disk, name, branch, steps, signal, !tool.warm)) && keep;
      } catch (e) {
        // A warm sandbox may have been lost (TTL, idle reaping, platform restart). Retry once on a
        // fresh one, but ONLY when the old one is verifiably not running (so the chain cannot have
        // created the checkpoint).
        if (!tool.warm || !(await this.lost(tool.id))) throw e;
        steps.push({ step: "sandbox.lost", ms: 0, ok: false });
        await this.destroyTool();
        tool = await this.acquire(steps, signal);
        warm = false;
        keep = (await this.runChain(tool.id, disk, name, branch, steps, signal, true)) && this.keepWarmMs > 0;
      }
    } catch (e) {
      // A failed chain may leave the guest in an odd state: never reuse it.
      await this.destroyTool();
      throw e instanceof StorageError ? e : archilErrorMapper(this.opts.secretValues)(e);
    }
    if (keep) {
      this.armIdleTimer();
    } else {
      const s = performance.now();
      await this.destroyTool();
      steps.push({ step: "sandbox.destroy", ms: Math.round(performance.now() - s), ok: true });
    }
    return { totalMs: Math.round(performance.now() - t0), steps, warm };
  }

  private async lost(id: string): Promise<boolean> {
    try {
      return (await this.sandboxes.status(id)) !== "running";
    } catch {
      return false;
    }
  }

  /** Mint token, run the chain, revoke. Returns false when the sandbox must not be kept warm. */
  private async runChain(toolId: string, disk: Disk, name: string, branch: string | undefined, steps: CheckpointTimings["steps"], signal: AbortSignal | undefined, fresh: boolean): Promise<boolean> {
    const step = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      const s = performance.now();
      try {
        const out = await fn();
        steps.push({ step: label, ms: Math.round(performance.now() - s), ok: true });
        return out;
      } catch (e) {
        steps.push({ step: label, ms: Math.round(performance.now() - s), ok: false });
        throw e;
      }
    };
    const mnt = `/mnt/bp-ckpt-${randomBytes(4).toString("hex")}`;
    const user = await step("token.mint", () => disk.addUser({ type: "token", nickname: `bp-ckpt-${randomBytes(4).toString("hex")}`, ttl: "30m", oneUse: true }));
    if (!user.token || !user.identifier) throw new StorageError("Internal", "addUser did not return a one-use token", { provider: "archil" });
    const token = user.token;
    const tokenId = user.identifier;
    const secrets = [...(this.opts.secretValues ?? []), token];
    const exec = async (label: string, argv: string[], env?: Record<string, string>, idempotent = false) => {
      const r = await this.sandboxes.exec(toolId, argv, {
        timeoutMs: 120_000,
        maxOutputBytes: 64 * 1024,
        idempotent,
        label: `checkpoint.${label}`,
        ...(env ? { env } : {}),
        ...(signal ? { signal } : {}),
      });
      return r;
    };
    const failed = (what: string, r: { status: string; exitCode?: number; stderr: string }, code: "Unsupported" | "Internal" = "Internal") =>
      new StorageError(code, `archil ${what} failed in the checkpoint sandbox (${r.status}, exit ${r.exitCode ?? "-"}): ${scrubMessage(r.stderr.slice(-300), secrets)}`, { provider: "archil" });
    let keep = true;
    try {
      const target = `${disk.organization}/${disk.name}`;
      if (this.opts.fused !== false) {
        const r = await step("chain", () =>
          exec("chain", ["sh", "-c", CHECKPOINT_CHAIN_SCRIPT, "bp-ckpt", target, mnt, this.opts.region, name, ...(branch ? [branch] : [])], { ARCHIL_MOUNT_TOKEN: token }),
        );
        steps.push(...markerSteps(r.stdout));
        if (r.status !== "exited") throw failed("checkpoint chain", r);
        if (r.exitCode === 127) throw failed("CLI check", r, "Unsupported");
        if (r.exitCode === 14) keep = false; // checkpoint exists, but a mount may linger: do not reuse
        else if (r.exitCode !== 0) throw failed(CHAIN_FAILURES[r.exitCode ?? -1] ?? "checkpoint chain", r);
      } else {
        const must = async (label: string, what: string, argv: string[], env?: Record<string, string>, idempotent = false) => {
          const r = await step(label, () => exec(label, argv, env, idempotent));
          if (r.status !== "exited" || r.exitCode !== 0) throw failed(what, r, label === "cli.version" ? "Unsupported" : "Internal");
          return r;
        };
        if (fresh) await must("cli.version", "version", ["archil", "version"], undefined, true);
        await must("mkdir", "mkdir", ["mkdir", "-p", mnt], undefined, true);
        await must("mount", "mount", ["archil", "mount", target, mnt, "--region", this.opts.region, ...(branch ? ["--branch", branch] : [])], { ARCHIL_MOUNT_TOKEN: token });
        try {
          await must("sync", "sync", ["archil", "sync", mnt], undefined, true);
          await must("checkpoints.create", "checkpoints create", ["archil", "checkpoints", "create", mnt, name]);
        } finally {
          await must("unmount", "unmount", ["archil", "unmount", mnt], undefined, true).catch(() => {
            keep = false;
          });
        }
      }
    } finally {
      await step("token.revoke", () => disk.removeTokenUser(tokenId)).catch(() => undefined);
    }
    return keep;
  }

  private async destroyTool(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const id = this.tool?.id;
    this.tool = undefined;
    if (id) await this.sandboxes.destroy(id).catch(() => undefined);
  }

  /** Wait for queued checkpoints, then destroy the tool sandbox if one is alive. Safe to call repeatedly. */
  async dispose(): Promise<void> {
    await this.queue.catch(() => undefined);
    await this.destroyTool();
  }

  /** For diagnostics only. */
  get toolSandbox(): string | undefined {
    return this.tool ? sanitizeId(this.tool.id) : undefined;
  }

  /** Effective keep-warm time (ms). */
  get warmMs(): number {
    return this.keepWarmMs;
  }
}

/** Step timings from the chain's `@step <epoch-ms>` markers (differences between markers). */
export function markerSteps(stdout: string): CheckpointTimings["steps"] {
  const marks: { step: string; at: number }[] = [];
  for (const m of stdout.matchAll(/^@([a-z.]+) (\d{10,16})$/gm)) marks.push({ step: m[1]!, at: Number(m[2]) });
  const out: CheckpointTimings["steps"] = [];
  for (let i = 1; i < marks.length; i++) {
    const ms = marks[i]!.at - marks[i - 1]!.at;
    if (ms >= 0 && ms < 3_600_000) out.push({ step: `chain.${marks[i]!.step}`, ms, ok: true });
  }
  return out;
}

export function unsupportedCheckpoints(): UnsupportedError {
  return new UnsupportedError(
    "disk 1.20.0 has no SDK/REST call that creates a checkpoint; configure the ArchilCliCheckpointer (runs `archil checkpoints create` in a short-lived sandbox)",
    { provider: "archil" },
  );
}
