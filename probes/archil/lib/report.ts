/**
 * Operation recorder for the Archil smoke probe.
 *
 * Every provider call goes through `Recorder.op`, which times it and stores a
 * sanitized record. Secrets (API keys, disk tokens, S3 secrets) are never
 * passed to the recorder; IDs are shortened so a report can be shared.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Via = "sdk" | "rest" | "cli-in-sandbox" | "local";
export type StepStatus = "ok" | "failed" | "unsupported" | "skipped";

export interface OpRecord {
  step: string;
  op: string;
  via: Via;
  /** The exact SDK method / REST route / CLI command family that was called. */
  api: string;
  startedAt: string;
  ms: number;
  ok: boolean;
  detail?: unknown;
  error?: { name: string; message: string; status?: number; code?: string };
}

export interface StepRecord {
  step: string;
  title: string;
  status: StepStatus;
  reason?: string;
  ms: number;
  facts?: Record<string, unknown>;
}

/** Shorten provider IDs: keep the prefix and the last 4 characters. */
export function sanitizeId(id: string | undefined | null): string | undefined {
  if (!id) return undefined;
  const m = /^(dsk-|key-)?(.*)$/.exec(id);
  const prefix = m?.[1] ?? "";
  const rest = m?.[2] ?? id;
  if (rest.length <= 6) return `${prefix}${rest}`;
  return `${prefix}…${rest.slice(-4)}`;
}

const SECRET_PATTERNS: RegExp[] = [
  /key-[A-Za-z0-9_-]{8,}/g, // Archil API keys
  /(token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{12,}/gi,
  /(secret[A-Za-z]*["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{12,}/gi,
  /dsk-[0-9a-f]{16}/g,
  /\b(?:user|org)_[A-Za-z0-9]{10,}/g, // account / organization identifiers
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
];

const RUNTIME_SECRETS = new Set<string>();
/** Register an exact secret value (API key, minted token) so scrub() always removes it. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= 8) RUNTIME_SECRETS.add(value);
}

/** Redact secrets and long IDs from free text (stderr, error messages). */
export function scrub(text: string): string {
  let out = text;
  for (const s of RUNTIME_SECRETS) out = out.split(s).join("[redacted]");
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match: string, lead?: string) => {
      if (typeof lead === "string" && match.startsWith(lead)) return `${lead}[redacted]`;
      if (match.startsWith("dsk-")) return sanitizeId(match) ?? "dsk-…";
      if (match.startsWith("key-")) return "key-[redacted]";
      if (/^(user|org)_/.test(match)) return match.slice(0, match.indexOf("_") + 1) + "[redacted]";
      return `…${match.slice(-4)}`;
    });
  }
  return out;
}

/** Scrub every string inside a JSON-serialisable value. */
export function scrubDeep(value: unknown): unknown {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value, (_k, v: unknown) => (typeof v === "string" ? scrub(v) : v)));
}

function errorInfo(err: unknown): OpRecord["error"] {
  if (err instanceof Error) {
    const e = err as Error & { status?: number; code?: string };
    return {
      name: e.name || e.constructor.name,
      message: scrub(String(e.message)).slice(0, 2000),
      ...(typeof e.status === "number" ? { status: e.status } : {}),
      ...(typeof e.code === "string" ? { code: e.code } : {}),
    };
  }
  return { name: "NonError", message: scrub(String(err)).slice(0, 2000) };
}

export class Recorder {
  readonly ops: OpRecord[] = [];
  readonly steps: StepRecord[] = [];
  readonly startedAt = new Date();

  constructor(readonly runId: string, readonly meta: Record<string, unknown>) {}

  async op<T>(
    step: string,
    op: string,
    via: Via,
    api: string,
    fn: () => Promise<T>,
    describe?: (result: T) => unknown,
  ): Promise<T> {
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    try {
      const result = await fn();
      this.ops.push({
        step,
        op,
        via,
        api,
        startedAt,
        ms: Math.round(performance.now() - t0),
        ok: true,
        ...(describe ? { detail: scrubDeep(describe(result)) } : {}),
      });
      return result;
    } catch (err) {
      this.ops.push({ step, op, via, api, startedAt, ms: Math.round(performance.now() - t0), ok: false, error: errorInfo(err) });
      throw err;
    }
  }

  /** Record a fact-finding operation that must not throw (e.g. cleanup). */
  async tryOp<T>(step: string, op: string, via: Via, api: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await this.op(step, op, via, api, fn);
    } catch {
      return undefined;
    }
  }

  stepResult(rec: StepRecord): void {
    this.steps.push({
      ...rec,
      ...(rec.reason ? { reason: scrub(rec.reason) } : {}),
      ...(rec.facts ? { facts: scrubDeep(rec.facts) as Record<string, unknown> } : {}),
    });
  }

  toJSON() {
    return {
      runId: this.runId,
      startedAt: this.startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      meta: this.meta,
      steps: this.steps,
      operations: this.ops,
    };
  }

  write(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(this.toJSON(), null, 2) + "\n", "utf8");
  }
}

/** Raised inside a step to mark it `unsupported` rather than failed. */
export class Unsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Unsupported";
  }
}
