/**
 * Checkpoint creation for Archil. `disk` 1.20.0 has NO SDK/REST call that creates a checkpoint; the
 * only documented way is the Linux CLI `archil checkpoints create <MOUNTPOINT> <NAME>` on a disk
 * mounted by the Linux client. Verified live (docs/probes/archil.md §5): inside a `node:24-bookworm`
 * sandbox the CLI is preinstalled and `/dev/fuse` exists; the full chain takes ~2.4 s.
 *
 * Chain (every step is an argv exec; nothing user-supplied is ever interpolated into a shell):
 *   1. short-lived trusted sandbox (no mounts, TTL 10 min, onTimeout delete) — reused while warm
 *   2. `archil version`                         (refuses if the CLI is missing; never curl | sh)
 *   3. mint a one-use, 30-minute disk mount token (server side, SDK)
 *   4. `archil mount <org>/<disk> <mnt> --region R [--branch B]` with ARCHIL_MOUNT_TOKEN in the
 *      process env only (never argv, never the sandbox's persistent env)
 *   5. `archil sync <mnt>`  6. `archil checkpoints create <mnt> <name>`
 *   7. finally `archil unmount <mnt>`; finally revoke the token; destroy the sandbox unless kept warm.
 * The API key never enters the sandbox.
 */
import { randomBytes } from "node:crypto";
import type { Archil, Disk } from "disk";
import { StorageError, UnsupportedError } from "../core/errors.js";
import { sanitizeId, type OperationLog } from "../core/ops.js";
import type { CheckpointTimings } from "../core/types.js";
import { ArchilSandboxProvider, DEFAULT_SANDBOX_IMAGE } from "./archil-sandbox.js";
import { archilErrorMapper } from "./errors.js";

export interface ArchilCheckpointerOptions {
  client: Archil;
  region: string;
  log: OperationLog;
  image?: string;
  /** Keep the tool sandbox for this long after a checkpoint (ms). 0 = destroy after each. Default 0. */
  keepWarmMs?: number;
  /** Labels added to the tool sandbox. */
  labels?: Record<string, string>;
  /** Name prefix of the tool sandbox. Default `bp-ckpt`. */
  namePrefix?: string;
  secretValues?: string[];
}

export class ArchilCliCheckpointer {
  private readonly sandboxes: ArchilSandboxProvider;
  private toolId: string | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: ArchilCheckpointerOptions) {
    this.sandboxes = new ArchilSandboxProvider({ client: opts.client, log: opts.log, ...(opts.secretValues ? { secretValues: opts.secretValues } : {}) });
  }

  /** Serialised: one checkpoint at a time per checkpointer. */
  create(disk: Disk, name: string, branch: string | undefined, signal?: AbortSignal): Promise<CheckpointTimings> {
    const next = this.queue.then(() => this.createNow(disk, name, branch, signal));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async createNow(disk: Disk, name: string, branch: string | undefined, signal?: AbortSignal): Promise<CheckpointTimings> {
    const t0 = performance.now();
    const steps: CheckpointTimings["steps"] = [];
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
    const exec = async (label: string, argv: string[], env?: Record<string, string>, idempotent = false) => {
      const r = await this.sandboxes.exec(this.toolId!, argv, {
        timeoutMs: 120_000,
        maxOutputBytes: 64 * 1024,
        idempotent,
        label: `checkpoint.${label}`,
        ...(env ? { env } : {}),
        ...(signal ? { signal } : {}),
      });
      if (r.status !== "exited" || r.exitCode !== 0) {
        throw new StorageError(label === "cli" ? "Unsupported" : "Internal", `archil ${label} failed in the checkpoint sandbox (${r.status}, exit ${r.exitCode ?? "-"}): ${r.stderr.slice(-300)}`, { provider: "archil" });
      }
      return r;
    };

    if (this.idleTimer) clearTimeout(this.idleTimer);
    const mnt = `/mnt/bp-ckpt-${randomBytes(4).toString("hex")}`;
    try {
      if (!this.toolId) {
        const info = await step("sandbox.create", () =>
          this.sandboxes.create({
            name: `${this.opts.namePrefix ?? "bp-ckpt"}-${randomBytes(4).toString("hex")}`,
            image: this.opts.image ?? DEFAULT_SANDBOX_IMAGE,
            timeoutMs: 600_000,
            onTimeout: "delete",
            labels: { "buildparty-role": "checkpointer", ...(this.opts.labels ?? {}) },
          }),
        );
        this.toolId = info.id;
      }
      await step("cli.version", () => exec("cli", ["archil", "version"], undefined, true));
      await step("mkdir", () => exec("mkdir", ["mkdir", "-p", mnt], undefined, true));
      const user = await step("token.mint", () =>
        disk.addUser({ type: "token", nickname: `bp-ckpt-${randomBytes(4).toString("hex")}`, ttl: "30m", oneUse: true }),
      );
      if (!user.token || !user.identifier) throw new StorageError("Internal", "addUser did not return a one-use token", { provider: "archil" });
      const tokenId = user.identifier;
      try {
        await step("mount", () =>
          exec("mount", ["archil", "mount", `${disk.organization}/${disk.name}`, mnt, "--region", this.opts.region, ...(branch ? ["--branch", branch] : [])], {
            ARCHIL_MOUNT_TOKEN: user.token!,
          }),
        );
        try {
          await step("sync", () => exec("sync", ["archil", "sync", mnt], undefined, true));
          await step("checkpoints.create", () => exec("checkpoints-create", ["archil", "checkpoints", "create", mnt, name]));
        } finally {
          await step("unmount", () => exec("unmount", ["archil", "unmount", mnt], undefined, true)).catch(() => undefined);
        }
      } finally {
        await step("token.revoke", () => disk.removeTokenUser(tokenId)).catch(() => undefined);
      }
    } catch (e) {
      // A failed chain may leave the guest in an odd state: never reuse it.
      await this.dispose();
      throw e instanceof StorageError ? e : archilErrorMapper(this.opts.secretValues)(e);
    }
    if ((this.opts.keepWarmMs ?? 0) > 0) {
      this.idleTimer = setTimeout(() => void this.dispose(), this.opts.keepWarmMs);
      this.idleTimer.unref?.();
    } else {
      await step("sandbox.destroy", () => this.dispose());
    }
    return { totalMs: Math.round(performance.now() - t0), steps };
  }

  /** Destroy the tool sandbox if one is alive. Safe to call repeatedly. */
  async dispose(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const id = this.toolId;
    this.toolId = undefined;
    if (id) await this.sandboxes.destroy(id).catch(() => undefined);
  }

  /** For diagnostics only. */
  get toolSandbox(): string | undefined {
    return this.toolId ? sanitizeId(this.toolId) : undefined;
  }
}

export function unsupportedCheckpoints(): UnsupportedError {
  return new UnsupportedError(
    "disk 1.20.0 has no SDK/REST call that creates a checkpoint; configure the ArchilCliCheckpointer (runs `archil checkpoints create` in a short-lived sandbox)",
    { provider: "archil" },
  );
}
