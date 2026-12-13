import pg from "pg";
import type { Logger } from "../log/logger.js";

/** Anything that can run a query: the pool or a client inside a transaction. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export interface Db extends Queryable {
  readonly pool: pg.Pool;
  /**
   * Run `fn` in a transaction (READ COMMITTED unless `isolation` is given). Commits when `fn`
   * resolves, rolls back when it throws. `fn` must only use the client it is given.
   */
  tx<T>(fn: (client: pg.PoolClient) => Promise<T>, options?: { isolation?: "serializable" | "repeatable read" }): Promise<T>;
  close(): Promise<void>;
}

const INT8_OID = 20;

/** int8 → number (throws past 2^53 rather than silently losing precision); everything else default. */
const types = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (oid === INT8_OID && format !== "binary") {
      return (value: string) => {
        const n = Number(value);
        if (!Number.isSafeInteger(n)) throw new Error(`int8 value out of safe integer range`);
        return n;
      };
    }
    return pg.types.getTypeParser(oid, format as "text");
  },
} as unknown as pg.CustomTypesConfig;

export function createDb(options: { connectionString: string; max?: number; logger?: Logger; applicationName?: string }): Db {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    application_name: options.applicationName ?? "buildparty-server",
    types,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on("error", (err) => options.logger?.error("postgres pool client error", { err }));

  return {
    pool,
    query: (text, values) => pool.query(text, values),
    async tx(fn, txOptions) {
      const client = await pool.connect();
      try {
        await client.query(txOptions?.isolation ? `BEGIN ISOLATION LEVEL ${txOptions.isolation.toUpperCase()}` : "BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** PostgreSQL error code helpers. */
export function pgCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : undefined;
}
export const isUniqueViolation = (err: unknown) => pgCode(err) === "23505";
export const isSerializationFailure = (err: unknown) => pgCode(err) === "40001" || pgCode(err) === "40P01";
