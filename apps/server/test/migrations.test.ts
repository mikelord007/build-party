import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrations, migrate } from "../src/db/migrate.js";
import { createTestDatabase } from "./helpers.js";

describe("migrations", () => {
  let t: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    t = await createTestDatabase({ migrate: false });
  });
  afterAll(async () => {
    await t.drop();
  });

  it("apply from scratch, concurrently, exactly once", async () => {
    const results = await Promise.all([migrate(t.db.pool), migrate(t.db.pool), migrate(t.db.pool)]);
    const applied = results.flatMap((r) => r.applied);
    expect(applied).toEqual(loadMigrations().map((m) => m.label));
    const tables = await t.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [["users", "sessions", "worlds", "world_branches", "memberships", "invites", "revisions", "operations", "outbox", "jobs", "usage_ledger", "audit_log", "releases", "lineage", "agent_memory", "chat_messages", "provider_tasks", "sandboxes", "checkpoints", "recovery_links", "user_credentials", "job_events", "entity_imports"]],
    );
    expect(tables.rows[0]!.n).toBe(23);
  });

  it("are idempotent", async () => {
    const r = await migrate(t.db.pool);
    expect(r.applied).toEqual([]);
    expect(r.skipped.length).toBe(loadMigrations().length);
  });

  it("refuse an edited migration (checksum)", async () => {
    const edited = loadMigrations().map((m) => ({ ...m, checksum: m.version === 1 ? "0".repeat(64) : m.checksum }));
    await expect(migrate(t.db.pool, { migrations: edited })).rejects.toThrow(/checksum mismatch/);
  });

  it("roll back a failing migration completely", async () => {
    const bad = [...loadMigrations(), { version: 9999, name: "bad", label: "9999_bad", sql: "CREATE TABLE half_done (id int); SELECT 1/0;", checksum: "x" }];
    await expect(migrate(t.db.pool, { migrations: bad })).rejects.toThrow(/9999_bad failed/);
    const r = await t.db.query(`SELECT to_regclass('public.half_done') AS t`);
    expect(r.rows[0]!.t).toBeNull();
    const v = await t.db.query(`SELECT 1 FROM schema_migrations WHERE version = 9999`);
    expect(v.rowCount).toBe(0);
  });
});
