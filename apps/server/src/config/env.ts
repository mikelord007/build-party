import { z } from "zod";

/** Raw environment map (process.env or a test fixture). */
export type EnvMap = Readonly<Record<string, string | undefined>>;

const bool = z
  .string()
  .trim()
  .toLowerCase()
  .refine((v) => ["true", "false", "1", "0", "yes", "no"].includes(v), { message: "expected true|false" })
  .transform((v) => v === "true" || v === "1" || v === "yes");

const port = z.coerce.number().int().min(0).max(65535);
const posInt = z.coerce.number().int().min(1);
const nonNegNum = z.coerce.number().min(0);

/**
 * Every environment variable the server reads. Empty strings are treated as unset (see {@link parseEnv}).
 * Keep `.env.example` at the repo root in sync with this list.
 */
export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOSTED: bool.default(false),
  /** Bind address. Unset = 127.0.0.1 (loopback only), or 0.0.0.0 in hosted mode; see config.ts. */
  HOST: z.string().min(1).optional(),
  PORT: port.default(2567),
  APP_ORIGIN: z.url().optional(),
  ALLOWED_ORIGINS: z.string().optional(),
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  DATA_DIR: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  DATABASE_URL: z.string().min(1).optional(),
  DATABASE_POOL_MAX: posInt.default(10),

  SESSION_SECRET: z.string().optional(),
  SESSION_TTL_DAYS: posInt.max(365).default(30),
  ROOM_TICKET_TTL_SEC: posInt.max(600).default(60),
  RECOVERY_LINK_TTL_MIN: posInt.max(7 * 24 * 60).default(30),
  ALLOW_GUESTS: bool.default(true),

  STORAGE_PROVIDER: z.enum(["local", "archil"]).optional(),
  ARCHIL_API_KEY: z.string().optional(),
  ARCHIL_REGION: z.string().optional(),
  // STORAGE_GATEWAY_URL and WORKER_IMAGE were removed: nothing read them (the asset gateway runs
  // in-process at /api/assets; tool workers run in-process / Archil sandboxes, not a container image).

  AI_PROVIDER: z.enum(["fixture", "anthropic", "openai"]).optional(),
  AI_MODEL: z.string().optional(),
  // --- agents (src/ai, src/orchestrator): cheaper/faster model for simple edits, repairs and summaries.
  AI_FAST_MODEL: z.string().optional(),
  AI_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  /** Send the latest renderPreview PNG to the model in repair turns (default: on for anthropic). */
  AI_SEND_PREVIEWS: bool.optional(),
  // --- end agents
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),

  ASSET_PROVIDER: z.enum(["procedural", "meshy", "livepeer"]).optional(),
  MESHY_API_KEY: z.string().optional(),
  // --- Livepeer Agent (ASSET_PROVIDER=livepeer; MCP + OAuth, sign in with `pnpm livepeer:login`)
  LIVEPEER_MCP_URL: z.url().default("https://agent.livepeer.org/api/mcp/creative"),
  /** https URL of Build Party's OAuth Client ID Metadata Document (Livepeer has no client registration). */
  LIVEPEER_CLIENT_ID: z.url().optional(),
  /** Token file (default <DATA_DIR>/secrets/livepeer.json). */
  LIVEPEER_TOKEN_FILE: z.string().min(1).optional(),
  LIVEPEER_MAX_USD_PER_BUILD: nonNegNum.default(0.5),
  LIVEPEER_DAILY_CAP_USD: nonNegNum.default(5),
  LIVEPEER_DAILY_GENERATIONS_PER_USER: z.coerce.number().int().min(0).default(10),
  LIVEPEER_T3D_MODEL: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/).default("tripo-t3d"),
  LIVEPEER_I3D_MODEL: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/).default("tripo-i3d"),
  LIVEPEER_TIMEOUT_SEC: posInt.max(3600).default(600),
  /** Comma-separated hosts the signed model URL may use (https only). */
  LIVEPEER_ASSET_HOSTS: z.string().default("storage.googleapis.com"),
  // --- end Livepeer

  QUOTA_GENERATIONS_PER_USER_PER_DAY: posInt.default(60),
  QUOTA_GENERATIONS_PER_WORLD_PER_DAY: posInt.default(300),
  JOB_CONCURRENCY_PER_USER: posInt.default(2),
  JOB_CONCURRENCY_PER_WORLD: posInt.default(8),
  JOB_CONCURRENCY_GLOBAL: posInt.default(32),
  JOB_DEADLINE_SEC: posInt.default(600),
  JOB_LEASE_TTL_SEC: posInt.default(30),
  DAILY_SPEND_CAP_PER_USER_USD: nonNegNum.default(5),
  DAILY_SPEND_CAP_GLOBAL_USD: nonNegNum.default(100),
  /** Submits estimated above this many USD, or above this many expensive generations, need `confirmHighCost`. */
  HIGH_COST_CONFIRM_USD: nonNegNum.default(1),
  HIGH_COST_CONFIRM_GENERATIONS: z.coerce.number().int().min(0).default(2),
  /** Estimated cost of one expensive asset generation (text-to-3D model), for estimates and the spend ledger. */
  ASSET_GENERATION_COST_USD: nonNegNum.default(0.25),
});
export type ParsedEnv = z.infer<typeof EnvSchema>;

/** Variable names that hold secrets: their values are never printed and are registered with the redactor. */
export const SECRET_ENV_VARS = [
  "SESSION_SECRET",
  "DATABASE_URL",
  "ARCHIL_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "MESHY_API_KEY",
] as const;

export function parseEnv(env: EnvMap): { ok: true; value: ParsedEnv } | { ok: false; problems: string[] } {
  const cleaned: Record<string, string> = {};
  for (const key of Object.keys(EnvSchema.shape)) {
    const v = env[key];
    if (v !== undefined && v.trim() !== "") cleaned[key] = v.trim();
  }
  const result = EnvSchema.safeParse(cleaned);
  if (result.success) return { ok: true, value: result.data };
  // Never echo the offending value: it may be a secret.
  return { ok: false, problems: result.error.issues.map((i) => `${i.path.join(".") || "(env)"}: ${i.message}`) };
}
