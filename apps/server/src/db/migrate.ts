import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import type { Logger } from "../log/logger.js";

/** `apps/server/migrations` (works from `src/` under tsx and from `dist/` after build). */
export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

/** Arbitrary constant key for pg_advisory_lock (serialises concurrent migrators). */
const MIGRATION_LOCK_KEY = 72_706_301;

export interface Migration {
  version: number;
  name: string;
  /** `0001_init` */
  label: string;
  sql: string;
  checksum: string;
}

export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const seen = new Set<number>();
  return files.map((file) => {
    const version = Number(file.slice(0, 4));
    if (seen.has(version)) throw new Error(`duplicate migration version ${version}`);
    seen.add(version);
    // Normalise line endings so a Windows checkout and a Linux checkout agree on the checksum.
    const sql = readFileSync(path.join(dir, file), "utf8").replace(/\r\n/g, "\n");
    return { version, name: file.slice(5, -4), label: file.slice(0, -4), sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

/**
 * Apply pending migrations. Each migration runs in its own transaction together with its row in
 * `schema_migrations`; a session advisory lock serialises concurrent runners; already-applied
 * migrations are verified against their checksum (an edited migration is an error, never re-run).
 */
export async function migrate(pool: pg.Pool, options: { logger?: Logger; migrations?: Migration[] } = {}): Promise<MigrateResult> {
  const migrations = options.migrations ?? loadMigrations();
  const client = await pool.connect();
  const result: MigrateResult = { applied: [], skipped: [] };
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ version: number; name: string; checksum: string }>("SELECT version, name, checksum FROM schema_migrations");
    const applied = new Map(rows.map((r) => [r.version, r]));
    for (const m of migrations) {
      const prior = applied.get(m.version);
      if (prior) {
        if (prior.checksum !== m.checksum) {
          throw new Error(`migration ${m.label} was modified after being applied (checksum mismatch); add a new migration instead`);
        }
        result.skipped.push(m.label);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(m.sql);
        await client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [m.version, m.name, m.checksum]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`migration ${m.label} failed: ${(err as Error).message}`, { cause: err });
      }
      result.applied.push(m.label);
      options.logger?.info("migration applied", { migration: m.label });
    }
    for (const version of applied.keys()) {
      if (!migrations.some((m) => m.version === version)) {
        options.logger?.warn("database has a migration this build does not know", { version });
      }
    }
    return result;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
    client.release();
  }
}

/** Drop everything (development only; callers must refuse in hosted mode). */
export async function resetSchema(pool: pg.Pool): Promise<void> {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
}
