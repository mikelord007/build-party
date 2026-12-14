/**
 * Point the static front door (deploy/front-door) at a game URL:
 *
 *   pnpm run front-door:config https://name.ngrok-free.app
 *
 * Writes deploy/front-door/config.js (`window.BP_GAME_URL = "https://..."`). The URL must be an https
 * origin (no path). Redeploy the folder afterwards (e.g. `vercel deploy --prod` inside it).
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { frontDoorConfigJs, ShareError } from "./share-lib.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const url = process.argv.slice(2).find((a) => a !== "--");
if (!url) {
  process.stderr.write("usage: pnpm run front-door:config https://your-game.example\n");
  process.exit(2);
}
try {
  const file = path.join(ROOT, "deploy", "front-door", "config.js");
  writeFileSync(file, frontDoorConfigJs(url));
  process.stdout.write(`wrote ${path.relative(ROOT, file)} -> ${new URL(url).origin}\n`);
} catch (e) {
  process.stderr.write(`front-door:config: ${e instanceof ShareError ? e.message : String(e)}\n`);
  process.exit(1);
}
