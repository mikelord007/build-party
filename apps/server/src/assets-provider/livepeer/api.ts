/**
 * Typed Livepeer Agent tool calls. Argument shapes marked VERIFIED are the ones that succeeded in the
 * 2026-12-14 test run (one $0.22 tripo-t3d generation); the others are best-effort and fail safe.
 * Results are parsed loosely (extra fields tolerated; money arrives as decimal strings).
 */
import { z } from "zod";
import { LivepeerError, type LivepeerTools } from "./mcp.js";

const Money = z.union([z.string(), z.number()]).transform((v) => Number(v)).pipe(z.number().finite().min(0));

const SubmitPlanResult = z.looseObject({
  run_id: z.string().min(1),
  data: z.looseObject({
    total_usd: Money,
    plan_hash: z.string().regex(/^[0-9a-f]{16,128}$/i),
    steps: z.array(z.looseObject({ eta_seconds: z.number().nullable().optional(), cost_usd: Money.optional() })).optional(),
  }),
});

const Slot = z.looseObject({
  id: z.string().optional(),
  state: z.string(),
  asset_id: z.string().nullable().optional(),
  error: z.unknown().optional(),
  eta_seconds: z.number().nullable().optional(),
  started_at: z.string().nullable().optional(),
});
const GetRunResult = z.looseObject({
  run: z.looseObject({ phase: z.string() }),
  data: z.looseObject({
    failed: z.number().optional(),
    spent_usd: Money.optional(),
    slots: z.array(Slot).default([]),
    final_asset_id: z.string().nullable().optional(),
  }),
});
const StartRunResult = z.looseObject({ run: z.looseObject({ phase: z.string() }).optional() });
const GetAssetResult = z.looseObject({
  data: z.looseObject({
    asset: z.looseObject({
      id: z.string().optional(),
      output: z.string().url(),
      cost_usd: Money.optional(),
      status: z.string().optional(),
      expires_at: z.string().nullable().optional(),
    }),
  }),
});

function parse<T>(schema: z.ZodType<T>, name: string, v: unknown): T {
  const r = schema.safeParse(v);
  if (!r.success) throw new LivepeerError("invalid_response", `${name}: unexpected result shape (${r.error.issues.slice(0, 2).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")})`, name);
  return r.data;
}

export interface PlannedRun {
  runId: string;
  totalUsd: number;
  planHash: string;
  etaSeconds: number | null;
}

export interface RunStatus {
  phase: string;
  /** done | failed | running | waiting | ... of the single slot. */
  slotState: string | null;
  assetId: string | null;
  failed: boolean;
  error: string | null;
  etaSeconds: number | null;
  spentUsd: number | null;
}

const FAILED_PHASES = new Set(["failed", "cancelled", "canceled", "error", "aborted"]);

export class LivepeerApi {
  constructor(private readonly tools: LivepeerTools) {}

  /** VERIFIED shape (text-to-3D). Image-to-3D adds `inputs.image_urls` (UNVERIFIED with data: URIs). */
  async submitPlan(a: { requestKey: string; request: string; label: string; model: string; prompt: string; imageUrl?: string }, signal?: AbortSignal): Promise<PlannedRun> {
    const input: Record<string, unknown> = { action: "generate", model_override: a.model, prompt: a.prompt };
    if (a.imageUrl) input["inputs"] = { image_urls: [a.imageUrl] };
    const v = await this.tools.call("submit_plan", { request_key: a.requestKey, request: a.request, plan: { steps: [{ id: "s1", label: a.label, tool: "create_media", input }] } }, signal ? { signal } : {});
    const r = parse(SubmitPlanResult, "submit_plan", v);
    const eta = r.data.steps?.map((s) => s.eta_seconds ?? 0).reduce((x, y) => Math.max(x, y), 0) ?? 0;
    return { runId: r.run_id, totalUsd: r.data.total_usd, planHash: r.data.plan_hash, etaSeconds: eta > 0 ? eta : null };
  }

  /** VERIFIED shape: cap_usd is a decimal string. */
  async startRun(runId: string, capUsd: number, planHash: string, signal?: AbortSignal): Promise<string | null> {
    const v = await this.tools.call("start_run", { run_id: runId, cap_usd: capUsd.toFixed(2), plan_hash: planHash }, signal ? { signal } : {});
    return parse(StartRunResult, "start_run", v).run?.phase ?? null;
  }

  /** VERIFIED shape. */
  async getRun(runId: string, signal?: AbortSignal): Promise<RunStatus> {
    const r = parse(GetRunResult, "get_run", await this.tools.call("get_run", { run_id: runId }, signal ? { signal } : {}));
    const slot = r.data.slots[0] ?? null;
    const err = slot?.error;
    const slotFailed = slot ? /^(failed|error|cancel)/i.test(slot.state) : false;
    return {
      phase: r.run.phase,
      slotState: slot?.state ?? null,
      assetId: slot?.asset_id ?? r.data.final_asset_id ?? null,
      failed: FAILED_PHASES.has(r.run.phase.toLowerCase()) || (r.data.failed ?? 0) > 0 || slotFailed,
      error: err == null ? null : typeof err === "string" ? err.slice(0, 200) : JSON.stringify(err).slice(0, 200),
      etaSeconds: slot?.eta_seconds ?? null,
      spentUsd: r.data.spent_usd ?? null,
    };
  }

  /** Result shape VERIFIED; the argument name `asset_id` is inferred (UNVERIFIED). */
  async getAsset(assetId: string, signal?: AbortSignal): Promise<{ url: string; costUsd: number | null }> {
    const r = parse(GetAssetResult, "get_asset", await this.tools.call("get_asset", { asset_id: assetId }, signal ? { signal } : {}));
    return { url: r.data.asset.output, costUsd: r.data.asset.cost_usd ?? null };
  }

  /** VERIFIED shape (closes a finished run). */
  async finishRun(runId: string, outcome: "succeeded" | "failed", assetIds: string[], reason: string): Promise<void> {
    await this.tools.call("run", { run_id: runId, action: "finish", outcome, asset_ids: assetIds, reason: reason.slice(0, 200) });
  }

  /** Argument shape `{run_id}` is inferred (UNVERIFIED). */
  async cancelRun(runId: string): Promise<void> {
    await this.tools.call("cancel_run", { run_id: runId });
  }

  /** Read-only: spending tiles (UNVERIFIED arguments; `{}`). */
  async spending(): Promise<unknown> {
    return this.tools.call("get_spending", {});
  }
}

/**
 * Money figures from a spending / whoami result WITHOUT account identifiers: only numeric values under
 * keys that look like balances / credit / spend are kept (handles, ids, emails, URLs are never read).
 */
export function creditSummary(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (x: unknown, pathKey: string, depth: number) => {
    if (depth > 6 || x == null) return;
    if (typeof x === "object") {
      for (const [k, val] of Object.entries(x as Record<string, unknown>)) walk(val, pathKey ? `${pathKey}.${k}` : k, depth + 1);
      return;
    }
    if (!/(available|balance|remaining|credit|held|spent|net|settled|pending)/i.test(pathKey)) return;
    if (/(id|handle|email|name|url|user|account|owner|card)(\.|$)/i.test(pathKey)) return;
    const n = typeof x === "number" ? x : typeof x === "string" && /^-?\d+(\.\d+)?$/.test(x) ? Number(x) : NaN;
    if (Number.isFinite(n) && Object.keys(out).length < 24) out[pathKey.slice(0, 80)] = n;
  };
  walk(v, "", 0);
  return out;
}
