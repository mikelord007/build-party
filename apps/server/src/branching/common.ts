import { randomBytes } from "node:crypto";
import type { Request } from "express";
import type { BranchHost } from "../commit/registry.js";
import { LeaseUnavailableError } from "../commit/lease.js";
import type { AppContext } from "../context.js";
import type { Queryable } from "../db/db.js";
import { getBranch, type BranchRow, type WorldRow } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import type { WorldServices } from "../services.js";
import { parseDiskLocator } from "../storage/disk-storage.js";
import type { Workspaces } from "../orchestrator/workspace.js";

/** Limits shaped by Archil (see docs/perf/branching.md). */
export interface BranchingLimits {
  /** Forks + remixes per user per rolling day. */
  forksPerDay: number;
  /** Alternatives sets per user per rolling day. */
  alternativesPerDay: number;
  /** Parallel variants per set (Archil free plan: 5 sandboxes per account). */
  maxFanout: number;
  /** Named saves per user per rolling day (each one is a provider checkpoint that cannot be deleted). */
  savesPerDay: number;
  /** Publications per user per rolling day. */
  publishesPerDay: number;
  /** Import budgets. */
  importMaxEntities: number;
  importMaxBytes: number;
}

export const DEFAULT_LIMITS: BranchingLimits = {
  forksPerDay: 10,
  alternativesPerDay: 6,
  maxFanout: 4,
  savesPerDay: 50,
  publishesPerDay: 20,
  importMaxEntities: 400,
  importMaxBytes: 24 * 1024 * 1024,
};

export interface BranchingDeps {
  ctx: AppContext;
  services: WorldServices;
  /** Agent workspaces (worker tool runs); null when agents are off. */
  workspaces: () => Workspaces | null;
  /** Worker bundle + local scratch for alternatives fan-out. */
  worker: { bundlePath: string; scratchRoot: string; sandboxNamePrefix: string };
  limits: BranchingLimits;
  /** Keyed pseudonyms for release scrubbing. */
  scrubKey: Buffer;
}

export function newId(prefix: string): string {
  return `${prefix}-${randomBytes(10).toString("hex")}`;
}

export function servicesOf(ctx: AppContext): WorldServices {
  if (!ctx.services) throw new ApiError(404, "notFound", "This server keeps no world content (API-only mode).");
  return ctx.services;
}

export async function branchOf(q: Queryable, worldId: string, branchId: string): Promise<BranchRow> {
  const b = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(branchId) ? await getBranch(q, worldId, branchId) : null;
  if (!b) throw new ApiError(404, "notFound", "This branch does not exist.");
  return b;
}

export async function acquireHost(s: WorldServices, worldId: string, branchId: string): Promise<BranchHost> {
  try {
    return await s.registry.acquire(worldId, branchId);
  } catch (err) {
    if (err instanceof LeaseUnavailableError) throw new ApiError(503, "worldBusy", "This world is open on another server right now. Try again in a few seconds.");
    throw err;
  }
}

/** Run `fn` with the branch writer open (drained first), then release it. */
export async function withHost<T>(s: WorldServices, worldId: string, branchId: string, fn: (h: BranchHost) => Promise<T>): Promise<T> {
  const host = await acquireHost(s, worldId, branchId);
  try {
    await host.service.drain();
    return await fn(host);
  } finally {
    await s.registry.release(host);
  }
}

export function storageOf(world: Pick<WorldRow, "storageDiskId" | "storageProvider">): { provider: "local" | "archil"; diskId: string; branch: string | null } {
  const loc = parseDiskLocator(world.storageDiskId);
  return { provider: world.storageProvider === "archil" ? "archil" : "local", diskId: loc.diskId, branch: loc.branch };
}

/** Count of rows in the last 24 h (per-user daily caps). */
export async function countToday(q: Queryable, sql: string, params: unknown[]): Promise<number> {
  const r = await q.query<{ n: number }>(sql, params);
  return r.rows[0]?.n ?? 0;
}

export function capExceeded(what: string, limit: number): ApiError {
  return new ApiError(429, "rateLimited", `Daily limit reached: at most ${limit} ${what} per day.`, { reason: `${what}PerDay`, limit });
}

export function displayNameOf(q: Queryable, userId: string | null): Promise<string | null> {
  if (!userId) return Promise.resolve(null);
  return q.query<{ n: string }>(`SELECT display_name AS n FROM users WHERE id = $1`, [userId]).then((r) => r.rows[0]?.n ?? null);
}

export function thumbnailUrl(worldId: string, branchId: string, revision: number): string {
  return `/api/worlds/${worldId}/branches/${branchId}/revisions/${revision}/thumbnail`;
}

export type AuditFn = (req: Request, entry: { action: string; worldId?: string | null; targetType?: string; targetId?: string; details?: Record<string, unknown> }) => Promise<void>;

export function auditor(ctx: AppContext): AuditFn {
  return async (req, e) => {
    await ctx.audit(ctx.db, req, { action: e.action, worldId: e.worldId ?? null, targetType: e.targetType ?? null, targetId: e.targetId ?? null, details: e.details ?? {} } as never).catch((err: unknown) => ctx.logger.warn("audit write failed", { err, action: e.action }));
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
