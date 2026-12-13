/**
 * Last step of `pnpm run setup` (after install + build): start the server once against DATA_DIR,
 * which creates the embedded database and runs migrations, then seed one example world owned by a
 * guest and print a one-time owner recovery link to claim it in your browser. Idempotent: the example
 * world id is remembered in <DATA_DIR>/example-world.json and not created twice.
 * (`pnpm setup` is a pnpm builtin; use `pnpm run setup`.)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { loadConfig } from "../apps/server/src/config/config.ts";
import { loadDotEnv } from "../apps/server/src/config/dotenv.ts";
import { startServer } from "../apps/server/src/server.ts";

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
  const { config, diagnostics } = loadConfig({ ...process.env, PORT: String(port), HOST: "127.0.0.1" });
  const marker = path.join(config.dataDir, "example-world.json");
  const running = await startServer(config, diagnostics, { agents: false });
  try {
    if (existsSync(marker)) {
      const prev = JSON.parse(readFileSync(marker, "utf8")) as { worldId: string };
      process.stdout.write(`\nDatabase ready. Example world already seeded (${prev.worldId}).\n`);
      return;
    }
    const base = `http://127.0.0.1:${running.port}/api`;
    const origin = config.appOrigin;
    const g = await fetch(`${base}/session/guest`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ displayName: "Example Owner" }) });
    if (!g.ok) throw new Error(`guest session failed (${g.status})`);
    const cookie = (g.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    const headers = { "Content-Type": "application/json", Origin: origin, Cookie: cookie };
    const w = await fetch(`${base}/worlds`, { method: "POST", headers, body: JSON.stringify({ title: "Example Island", description: "Seeded by pnpm run setup" }) });
    if (!w.ok) throw new Error(`creating the example world failed (${w.status})`);
    const world = (await w.json()) as { worldId: string };
    const rl = await fetch(`${base}/me/recovery-links`, { method: "POST", headers, body: "{}" });
    const link = rl.ok ? ((await rl.json()) as { url: string; expiresAt: string }) : null;
    writeFileSync(marker, JSON.stringify({ worldId: world.worldId, createdAt: new Date().toISOString() }, null, 2));
    process.stdout.write(`\nDatabase ready. Seeded "Example Island" (${world.worldId}).\n`);
    if (link) process.stdout.write(`Claim it as its owner (one-time link, expires ${link.expiresAt}):\n  ${link.url}\n`);
    process.stdout.write(`Then run: pnpm dev\n`);
  } finally {
    await running.close();
  }
}

main().catch((err) => {
  process.stderr.write(`setup failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
