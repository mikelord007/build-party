import { ConfigError, loadConfig } from "../config/config.js";
import { loadDotEnv } from "../config/dotenv.js";
import type { Db } from "../db/db.js";
import { migrate, resetSchema } from "../db/migrate.js";
import { createServerLogger, openDatabase } from "../server.js";

/** Idempotent development seed: a demo owner, a builder and one world. */
export async function seed(db: Db): Promise<void> {
  await db.tx(async (c) => {
    await c.query(
      `INSERT INTO users (id, display_name, avatar_colour, avatar) VALUES
         ('usr_demo_owner', 'Demo Owner', '#F04C12', '{"body":"bean","hat":"partyHat","face":"dots"}'),
         ('usr_demo_builder', 'Demo Builder', '#2FB4F8', '{"body":"block","hat":"hardHat","face":"wide"}')
       ON CONFLICT (id) DO NOTHING`,
    );
    await c.query(
      `INSERT INTO worlds (id, title, description, owner_id, start_empty, storage_provider, storage_disk_id)
       VALUES ('wld_demo', 'Demo Island', 'Seeded development world', 'usr_demo_owner', true, 'local', 'wld_demo')
       ON CONFLICT (id) DO NOTHING`,
    );
    await c.query(`INSERT INTO world_branches (world_id, id, name, created_by) VALUES ('wld_demo', 'main', 'Main', 'usr_demo_owner') ON CONFLICT DO NOTHING`);
    await c.query(
      `INSERT INTO memberships (world_id, user_id, role, granted_by) VALUES
         ('wld_demo', 'usr_demo_owner', 'owner', 'usr_demo_owner'),
         ('wld_demo', 'usr_demo_builder', 'builder', 'usr_demo_owner')
       ON CONFLICT DO NOTHING`,
    );
  });
}

async function run(command: string | undefined): Promise<void> {
  loadDotEnv();
  const { config } = loadConfig(process.env);
  const logger = createServerLogger(config);
  if (command === "reset" && (config.hosted || config.production)) {
    throw new Error("db:reset is development-only and refuses to run in hosted or production mode");
  }
  const { db, embedded } = await openDatabase(config, logger);
  try {
    if (command === "migrate") {
      const r = await migrate(db.pool, { logger });
      process.stdout.write(`migrations applied: ${r.applied.join(", ") || "none"}; already applied: ${r.skipped.length}\n`);
    } else if (command === "seed") {
      await migrate(db.pool, { logger });
      await seed(db);
      process.stdout.write("seed data present (Demo Island)\n");
    } else if (command === "reset") {
      await resetSchema(db.pool);
      const r = await migrate(db.pool, { logger });
      process.stdout.write(`database reset; migrations applied: ${r.applied.join(", ")}\n`);
    } else {
      throw new Error(`unknown command '${command ?? ""}' (expected migrate | seed | reset)`);
    }
  } finally {
    await db.close();
    await embedded?.stop();
  }
}

run(process.argv[2]).catch((err) => {
  process.stderr.write(`${err instanceof ConfigError ? err.message : `db command failed: ${(err as Error).message}`}\n`);
  process.exit(1);
});
