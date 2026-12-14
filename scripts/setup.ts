/**
 * Last step of `pnpm run setup` (after install + build): start the server once against DATA_DIR,
 * which creates the embedded database and runs migrations, then seed the example world "Dragon Keep"
 * (src/world/seed-example.ts): built through the real agent job + commit path with the FIXTURE
 * planner (deterministic rules, not an AI model) and curated prefabs, saved under a name and
 * published as a public release so the Home gallery is not empty. Prints a one-time owner recovery
 * link to claim the world in your browser.
 *
 * The seeding server always runs with AI_PROVIDER=fixture and ASSET_PROVIDER=procedural (no model or
 * asset-generation calls, no spend), whatever `.env` says. Storage follows your configuration.
 *
 * Idempotent: the database is authoritative (an `example.seeded` audit entry / the labelled world),
 * so a lost <DATA_DIR>/example-world.json marker never duplicates the world, save or release. The
 * marker is still written for humans and tools. (`pnpm setup` is a pnpm builtin; use `pnpm run setup`.)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { loadConfig } from "../apps/server/src/config/config.ts";
import { loadDotEnv } from "../apps/server/src/config/dotenv.ts";
import { startServer } from "../apps/server/src/server.ts";
import { EXAMPLE_SEED_ID, EXAMPLE_TITLE, seedExampleWorld } from "../apps/server/src/world/seed-example.ts";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });
}

async function main(): Promise<void> {
  loadDotEnv();
  const port = await freePort();
  // Local fixture planner + procedural prefabs for the seed, regardless of .env provider settings.
  // Request logs of the seeding jobs are noise here: warnings and errors only unless LOG_LEVEL is set.
  const { config, diagnostics } = loadConfig({ ...process.env, PORT: String(port), HOST: "127.0.0.1", AI_PROVIDER: "fixture", ASSET_PROVIDER: "procedural", LOG_LEVEL: process.env.LOG_LEVEL ?? "warn" });
  const marker = path.join(config.dataDir, "example-world.json");
  const running = await startServer(config, diagnostics, { agents: {} });
  try {
    if (!running.services) throw new Error("world storage is not available, cannot seed the example world");
    const prev = existsSync(marker) ? (JSON.parse(readFileSync(marker, "utf8")) as { seed?: string; worldId?: string }) : null;
    process.stdout.write(`\nDatabase ready. Example world "${EXAMPLE_TITLE}" (seeded with the fixture planner and curated prefabs, not by AI; ${config.storage.provider} storage)...\n`);
    const r = await seedExampleWorld({
      baseUrl: `http://127.0.0.1:${running.port}`,
      origin: config.appOrigin,
      config,
      db: running.db,
      services: running.services,
      log: (line) => process.stdout.write(`  ${line}\n`),
    });
    if (r.status === "alreadySeeded") {
      process.stdout.write(`Example world already seeded (${r.worldId}${r.releaseId ? `, release ${r.releaseId}` : ""}). Nothing to do.\n`);
      if (!prev || prev.worldId !== r.worldId) writeMarker(marker, r);
      process.stdout.write(`Then run: pnpm dev\n`);
      return;
    }
    writeMarker(marker, r);
    process.stdout.write(`Seeded "${EXAMPLE_TITLE}" (${r.worldId}): named save ${r.saveId}, public release ${r.releaseId}.\n`);
    if (r.recoveryLink) process.stdout.write(`Claim it as its owner (one-time link, expires ${r.recoveryLink.expiresAt}):\n  ${r.recoveryLink.url}\n`);
    process.stdout.write(`Then run: pnpm dev\n`);
  } finally {
    await running.close();
  }
}

function writeMarker(file: string, r: { worldId: string; saveId: string | null; releaseId: string | null }): void {
  writeFileSync(file, JSON.stringify({ seed: EXAMPLE_SEED_ID, worldId: r.worldId, saveId: r.saveId, releaseId: r.releaseId, writtenAt: new Date().toISOString() }, null, 2));
}

main().catch((err) => {
  process.stderr.write(`setup failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
