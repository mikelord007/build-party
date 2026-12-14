import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type EnvMap, type ParsedEnv, parseEnv, SECRET_ENV_VARS } from "./env.js";

export type StorageProvider = "local" | "archil";
export type AiProvider = "fixture" | "anthropic" | "openai";
export type AssetProvider = "procedural" | "meshy" | "livepeer";

export interface ServerConfig {
  nodeEnv: "development" | "test" | "production";
  /** Hosted deployment: strict credentials, no silent local/fixture fallbacks. */
  hosted: boolean;
  /** `NODE_ENV=production` or hosted. */
  production: boolean;
  host: string;
  port: number;
  appOrigin: string;
  allowedOrigins: string[];
  trustProxy: number;
  dataDir: string;
  logLevel: "debug" | "info" | "warn" | "error";
  database: { url: string | null; poolMax: number };
  session: {
    secret: string;
    secretSource: "env" | "persisted" | "generated" | "ephemeral";
    ttlDays: number;
    cookieName: string;
    cookieSecure: boolean;
    allowGuests: boolean;
  };
  roomTicketTtlSec: number;
  recoveryLinkTtlMin: number;
  storage: {
    provider: StorageProvider;
    explicit: boolean;
    archilApiKey: string | null;
    archilRegion: string | null;
  };
  ai: {
    provider: AiProvider;
    explicit: boolean;
    model: string | null;
    /** Agents: cheaper/faster model for simple edits, repairs and summaries (AI_FAST_MODEL). */
    fastModel: string | null;
    /** Agents: planning effort (AI_EFFORT); null = orchestrator default. */
    effort: "low" | "medium" | "high" | "xhigh" | "max" | null;
    /** AI_SEND_PREVIEWS: attach the latest preview image to repair turns (default on for anthropic). */
    sendPreviews: boolean;
    anthropicApiKey: string | null;
    openaiApiKey: string | null;
  };
  assets: {
    provider: AssetProvider;
    explicit: boolean;
    meshyApiKey: string | null;
    /** ASSET_PROVIDER=livepeer settings (always resolved; only used when selected). No secrets: tokens live in tokenFile. */
    livepeer: {
      mcpUrl: string;
      clientId: string | null;
      tokenFile: string;
      settings: {
        t3dModel: string;
        i3dModel: string;
        maxUsdPerBuild: number;
        dailyCapUsd: number;
        dailyGenerationsPerUser: number;
        timeoutMs: number;
        maxDownloadBytes: number;
        allowedAssetHosts: string[];
      };
    };
  };
  quotas: {
    generationsPerUserPerDay: number;
    generationsPerWorldPerDay: number;
    jobConcurrencyPerUser: number;
    jobConcurrencyPerWorld: number;
    jobConcurrencyGlobal: number;
    jobDeadlineSec: number;
    jobLeaseTtlSec: number;
    dailySpendCapPerUserUsd: number;
    dailySpendCapGlobalUsd: number;
    /** High-cost confirmation gate at submit (see orchestrator/submit.ts `estimateJobCost`). */
    highCostConfirmUsd: number;
    highCostConfirmGenerations: number;
    assetGenerationCostUsd: number;
  };
  /** Secret values (for the log redactor). Never serialise. */
  secretValues: string[];
}

export interface FeatureRow {
  variable: string;
  present: boolean;
  unlocks: string;
  active: boolean;
}

export interface ConfigDiagnostics {
  warnings: string[];
  features: FeatureRow[];
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid server configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/** What each credential / variable unlocks (printed at startup, values never shown). */
export const FEATURE_UNLOCKS: Record<string, string> = {
  DATABASE_URL: "External PostgreSQL (otherwise embedded local PostgreSQL under .data/postgres, development only)",
  SESSION_SECRET: "Stable session, recovery and room-ticket signing across restarts and machines",
  ARCHIL_API_KEY: "Archil managed world disks, sandboxes, checkpoints and branches (STORAGE_PROVIDER=archil)",
  ARCHIL_REGION: "Region for Archil disks (STORAGE_PROVIDER=archil)",
  ANTHROPIC_API_KEY: "Personal agents planning with Claude (AI_PROVIDER=anthropic)",
  OPENAI_API_KEY: "Personal agents planning with OpenAI models (AI_PROVIDER=openai)",
  MESHY_API_KEY: "Text/image to 3D models via Meshy (ASSET_PROVIDER=meshy)",
  LIVEPEER_CLIENT_ID: "Text/image to 3D models via Livepeer Agent (ASSET_PROVIDER=livepeer; sign in with pnpm livepeer:login)",
};

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Repo-root `.data/` (apps/server/../../.data). */
export const DEFAULT_DATA_DIR = path.resolve(APP_DIR, "..", "..", ".data");

export interface LoadConfigOptions {
  /** Override the data dir (tests). */
  dataDir?: string;
  /**
   * Persist a generated development session secret to `<dataDir>/session-secret` (default true).
   * When false, a random in-memory secret is used.
   */
  persistDevSecret?: boolean;
}

/**
 * Parse and validate the environment. Throws {@link ConfigError} with precise, value-free messages.
 * Pure apart from reading/writing the development session secret file.
 */
export function loadConfig(env: EnvMap, options: LoadConfigOptions = {}): { config: ServerConfig; diagnostics: ConfigDiagnostics } {
  const parsed = parseEnv(env);
  if (!parsed.ok) throw new ConfigError(parsed.problems);
  const e = parsed.value;
  const problems: string[] = [];
  const warnings: string[] = [];
  const hosted = e.HOSTED;
  const production = hosted || e.NODE_ENV === "production";
  const need = (name: string, why: string) => problems.push(`Missing ${name}: ${why}. Unlocks: ${FEATURE_UNLOCKS[name] ?? name}.`);

  // --- origins -------------------------------------------------------------------------------
  let appOrigin = e.APP_ORIGIN ? new URL(e.APP_ORIGIN).origin : null;
  if (!appOrigin) {
    if (hosted) problems.push("Missing APP_ORIGIN: required in hosted mode (public https origin of the web app; used for CORS, CSRF and invite links).");
    appOrigin = "http://localhost:5173";
  } else if (hosted && !appOrigin.startsWith("https://")) {
    problems.push("APP_ORIGIN must be an https:// origin in hosted mode (session cookies are Secure).");
  }
  const allowedOrigins = new Set<string>([appOrigin]);
  const originEntries = (e.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  originEntries.forEach((raw, index) => {
    try {
      const o = new URL(raw).origin;
      if (o === "null") throw new Error("opaque");
      allowedOrigins.add(o);
    } catch {
      problems.push(`ALLOWED_ORIGINS entry #${index + 1} is not an http(s) origin (expected e.g. https://play.example.com).`);
    }
  });
  if (!hosted && e.NODE_ENV !== "production" && !e.ALLOWED_ORIGINS) {
    // Vite dev server on either hostname.
    allowedOrigins.add("http://localhost:5173");
    allowedOrigins.add("http://127.0.0.1:5173");
  }

  // --- database ------------------------------------------------------------------------------
  if (!e.DATABASE_URL && hosted) need("DATABASE_URL", "hosted mode never falls back to the embedded local PostgreSQL");

  // --- session secret ------------------------------------------------------------------------
  const dataDir = options.dataDir ?? (e.DATA_DIR ? path.resolve(e.DATA_DIR) : DEFAULT_DATA_DIR);
  let secret = e.SESSION_SECRET ?? null;
  let secretSource: ServerConfig["session"]["secretSource"] = "env";
  if (secret !== null && secret.length < 32) {
    problems.push("SESSION_SECRET is too short: use at least 32 random characters (e.g. `openssl rand -base64 48`).");
  }
  if (secret === null) {
    if (production) {
      need("SESSION_SECRET", hosted ? "required in hosted mode" : "required when NODE_ENV=production");
      secret = "";
    } else if (options.persistDevSecret === false) {
      secret = randomBytes(48).toString("base64url");
      secretSource = "ephemeral";
    } else {
      const r = readOrCreateDevSecret(dataDir);
      secret = r.secret;
      secretSource = r.created ? "generated" : "persisted";
      warnings.push(
        `SESSION_SECRET is not set: using a development secret ${r.created ? "generated and saved" : "loaded"} from ${path.join(dataDir, "session-secret")}. Set SESSION_SECRET in production.`,
      );
    }
  }

  // --- providers -----------------------------------------------------------------------------
  const explicitProvider = (name: "STORAGE_PROVIDER" | "AI_PROVIDER" | "ASSET_PROVIDER", localValue: string, feature: string) => {
    if (hosted && e[name] === undefined) {
      problems.push(
        `Missing ${name}: hosted mode requires an explicit choice and never silently falls back to '${localValue}' (${feature}).`,
      );
    }
  };
  explicitProvider("STORAGE_PROVIDER", "local", "world storage");
  explicitProvider("AI_PROVIDER", "fixture", "personal agents");
  explicitProvider("ASSET_PROVIDER", "procedural", "3D asset generation");

  const storageProvider = e.STORAGE_PROVIDER ?? "local";
  if (storageProvider === "archil") {
    if (!e.ARCHIL_API_KEY) need("ARCHIL_API_KEY", "STORAGE_PROVIDER=archil");
    if (!e.ARCHIL_REGION) need("ARCHIL_REGION", "STORAGE_PROVIDER=archil");
  }
  const aiProvider = e.AI_PROVIDER ?? "fixture";
  if (aiProvider === "anthropic" && !e.ANTHROPIC_API_KEY) need("ANTHROPIC_API_KEY", "AI_PROVIDER=anthropic");
  if (aiProvider === "openai" && !e.OPENAI_API_KEY) need("OPENAI_API_KEY", "AI_PROVIDER=openai");
  if (aiProvider !== "fixture" && !e.AI_MODEL && hosted) {
    problems.push(`Missing AI_MODEL: hosted mode requires the model id for AI_PROVIDER=${aiProvider} to be pinned explicitly.`);
  }
  const assetProvider = e.ASSET_PROVIDER ?? "procedural";
  if (assetProvider === "meshy" && !e.MESHY_API_KEY) need("MESHY_API_KEY", "ASSET_PROVIDER=meshy");
  if (assetProvider === "livepeer" && !e.LIVEPEER_CLIENT_ID) need("LIVEPEER_CLIENT_ID", "ASSET_PROVIDER=livepeer");
  if (e.LIVEPEER_CLIENT_ID) {
    const u = new URL(e.LIVEPEER_CLIENT_ID);
    if (u.protocol !== "https:" || u.pathname === "/") problems.push("LIVEPEER_CLIENT_ID must be an https URL with a path (the client metadata document Livepeer fetches).");
  }
  const livepeerHosts = e.LIVEPEER_ASSET_HOSTS.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (livepeerHosts.some((h) => !/^[a-z0-9.-]+$/.test(h))) problems.push("LIVEPEER_ASSET_HOSTS must be a comma-separated list of host names.");

  if (hosted) {
    if (storageProvider === "local") warnings.push("Hosted mode with STORAGE_PROVIDER=local: world disks live on this machine and are labelled 'local'.");
    if (aiProvider === "fixture") warnings.push("Hosted mode with AI_PROVIDER=fixture: agents return scripted results labelled 'fixture'.");
  }

  if (problems.length > 0) throw new ConfigError(problems);

  const features: FeatureRow[] = [
    { variable: "DATABASE_URL", present: !!e.DATABASE_URL, unlocks: FEATURE_UNLOCKS.DATABASE_URL!, active: !!e.DATABASE_URL },
    { variable: "SESSION_SECRET", present: !!e.SESSION_SECRET, unlocks: FEATURE_UNLOCKS.SESSION_SECRET!, active: !!e.SESSION_SECRET },
    { variable: "ARCHIL_API_KEY", present: !!e.ARCHIL_API_KEY, unlocks: FEATURE_UNLOCKS.ARCHIL_API_KEY!, active: storageProvider === "archil" },
    { variable: "ARCHIL_REGION", present: !!e.ARCHIL_REGION, unlocks: FEATURE_UNLOCKS.ARCHIL_REGION!, active: storageProvider === "archil" },
    { variable: "ANTHROPIC_API_KEY", present: !!e.ANTHROPIC_API_KEY, unlocks: FEATURE_UNLOCKS.ANTHROPIC_API_KEY!, active: aiProvider === "anthropic" },
    { variable: "OPENAI_API_KEY", present: !!e.OPENAI_API_KEY, unlocks: FEATURE_UNLOCKS.OPENAI_API_KEY!, active: aiProvider === "openai" },
    { variable: "MESHY_API_KEY", present: !!e.MESHY_API_KEY, unlocks: FEATURE_UNLOCKS.MESHY_API_KEY!, active: assetProvider === "meshy" },
    { variable: "LIVEPEER_CLIENT_ID", present: !!e.LIVEPEER_CLIENT_ID, unlocks: FEATURE_UNLOCKS.LIVEPEER_CLIENT_ID!, active: assetProvider === "livepeer" },
  ];
  for (const f of features) {
    if (f.present && !f.active && ["ARCHIL_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MESHY_API_KEY"].includes(f.variable)) {
      const selector = f.variable === "ARCHIL_API_KEY" ? "STORAGE_PROVIDER=archil" : f.variable === "MESHY_API_KEY" ? "ASSET_PROVIDER=meshy" : `AI_PROVIDER=${f.variable.startsWith("ANTHROPIC") ? "anthropic" : "openai"}`;
      warnings.push(`${f.variable} is set but unused: set ${selector} to enable it.`);
    }
  }

  const secretValues = SECRET_ENV_VARS.map((k) => e[k as keyof ParsedEnv]).filter((v): v is string => typeof v === "string" && v.length >= 8);
  if (secretSource !== "env" && secret) secretValues.push(secret);
  // The database password on its own (driver errors and pool logs can carry it without the full URL).
  if (e.DATABASE_URL) {
    try {
      const pw = decodeURIComponent(new URL(e.DATABASE_URL).password);
      if (pw.length >= 8) secretValues.push(pw);
    } catch {
      /* not a URL (e.g. a key=value DSN): the full value is registered above */
    }
  }

  const config: ServerConfig = {
    nodeEnv: e.NODE_ENV,
    hosted,
    production,
    // Loopback unless the operator opts in: an explicit HOST, or hosted mode (behind a proxy / in a
    // container where the platform routes traffic in). Development never exposes the LAN by default.
    host: e.HOST ?? (hosted ? "0.0.0.0" : "127.0.0.1"),
    port: e.PORT,
    appOrigin,
    allowedOrigins: [...allowedOrigins],
    trustProxy: e.TRUST_PROXY,
    dataDir,
    logLevel: e.LOG_LEVEL,
    database: { url: e.DATABASE_URL ?? null, poolMax: e.DATABASE_POOL_MAX },
    session: {
      secret: secret!,
      secretSource,
      ttlDays: e.SESSION_TTL_DAYS,
      cookieName: appOrigin.startsWith("https://") ? "__Host-bp_session" : "bp_session",
      cookieSecure: appOrigin.startsWith("https://"),
      allowGuests: e.ALLOW_GUESTS,
    },
    roomTicketTtlSec: e.ROOM_TICKET_TTL_SEC,
    recoveryLinkTtlMin: e.RECOVERY_LINK_TTL_MIN,
    storage: {
      provider: storageProvider,
      explicit: e.STORAGE_PROVIDER !== undefined,
      archilApiKey: e.ARCHIL_API_KEY ?? null,
      archilRegion: e.ARCHIL_REGION ?? null,
    },
    ai: {
      provider: aiProvider,
      explicit: e.AI_PROVIDER !== undefined,
      model: e.AI_MODEL ?? null,
      fastModel: e.AI_FAST_MODEL ?? null,
      effort: e.AI_EFFORT ?? null,
      sendPreviews: e.AI_SEND_PREVIEWS ?? aiProvider === "anthropic",
      anthropicApiKey: e.ANTHROPIC_API_KEY ?? null,
      openaiApiKey: e.OPENAI_API_KEY ?? null,
    },
    assets: {
      provider: assetProvider,
      explicit: e.ASSET_PROVIDER !== undefined,
      meshyApiKey: e.MESHY_API_KEY ?? null,
      livepeer: {
        mcpUrl: e.LIVEPEER_MCP_URL,
        clientId: e.LIVEPEER_CLIENT_ID ?? null,
        tokenFile: e.LIVEPEER_TOKEN_FILE ? path.resolve(e.LIVEPEER_TOKEN_FILE) : path.join(dataDir, "secrets", "livepeer.json"),
        settings: {
          t3dModel: e.LIVEPEER_T3D_MODEL,
          i3dModel: e.LIVEPEER_I3D_MODEL,
          maxUsdPerBuild: e.LIVEPEER_MAX_USD_PER_BUILD,
          dailyCapUsd: e.LIVEPEER_DAILY_CAP_USD,
          dailyGenerationsPerUser: e.LIVEPEER_DAILY_GENERATIONS_PER_USER,
          timeoutMs: e.LIVEPEER_TIMEOUT_SEC * 1000,
          maxDownloadBytes: 64 * 1024 * 1024,
          allowedAssetHosts: livepeerHosts,
        },
      },
    },
    quotas: {
      generationsPerUserPerDay: e.QUOTA_GENERATIONS_PER_USER_PER_DAY,
      generationsPerWorldPerDay: e.QUOTA_GENERATIONS_PER_WORLD_PER_DAY,
      jobConcurrencyPerUser: e.JOB_CONCURRENCY_PER_USER,
      jobConcurrencyPerWorld: e.JOB_CONCURRENCY_PER_WORLD,
      jobConcurrencyGlobal: e.JOB_CONCURRENCY_GLOBAL,
      jobDeadlineSec: e.JOB_DEADLINE_SEC,
      jobLeaseTtlSec: e.JOB_LEASE_TTL_SEC,
      dailySpendCapPerUserUsd: e.DAILY_SPEND_CAP_PER_USER_USD,
      dailySpendCapGlobalUsd: e.DAILY_SPEND_CAP_GLOBAL_USD,
      highCostConfirmUsd: e.HIGH_COST_CONFIRM_USD,
      highCostConfirmGenerations: e.HIGH_COST_CONFIRM_GENERATIONS,
      assetGenerationCostUsd: e.ASSET_GENERATION_COST_USD,
    },
    secretValues,
  };
  // Never let the secret list be serialised by accident.
  Object.defineProperty(config, "secretValues", { enumerable: false });
  Object.defineProperty(config.session, "secret", { enumerable: false });
  for (const k of ["archilApiKey"] as const) Object.defineProperty(config.storage, k, { enumerable: false });
  for (const k of ["anthropicApiKey", "openaiApiKey"] as const) Object.defineProperty(config.ai, k, { enumerable: false });
  Object.defineProperty(config.assets, "meshyApiKey", { enumerable: false });
  Object.defineProperty(config.database, "url", { enumerable: false });

  return { config, diagnostics: { warnings, features } };
}

function readOrCreateDevSecret(dataDir: string): { secret: string; created: boolean } {
  const file = path.join(dataDir, "session-secret");
  try {
    const s = readFileSync(file, "utf8").trim();
    if (s.length >= 32) return { secret: s, created: false };
  } catch {
    // fall through and create
  }
  mkdirSync(dataDir, { recursive: true });
  const secret = randomBytes(48).toString("base64url");
  writeFileSync(file, `${secret}\n`, { mode: 0o600 });
  return { secret, created: true };
}

/** Human-readable startup table: which credentials are present and what they unlock. Never prints values. */
export function formatFeatureTable(config: ServerConfig, diagnostics: ConfigDiagnostics): string {
  const rows = diagnostics.features.map((f) => [f.variable, f.present ? "set" : "missing", f.active ? "active" : "-", f.unlocks]);
  const head = ["variable", "value", "in use", "unlocks"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cols: string[]) => cols.map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]!))).join("  ");
  const modes = `mode: ${config.hosted ? "hosted" : config.nodeEnv} | storage: ${config.storage.provider} | ai: ${config.ai.provider}${
    config.ai.model ? ` (${config.ai.model})` : ""
  } | assets: ${config.assets.provider} | database: ${config.database.url ? "external" : "embedded"}`;
  return [modes, line(head), ...rows.map(line)].join("\n");
}
