/**
 * Livepeer sign-in state and today's spend (ASSET_PROVIDER=livepeer).
 *
 *   pnpm livepeer:status            connected / expired / missing, today's spend (external DATABASE_URL), credit
 *   pnpm livepeer:status -- --offline   token file only (no network)
 *
 * Prints no tokens and no account identifiers.
 */
import { TokenFileStore } from "../apps/server/src/assets-provider/livepeer/auth.ts";
import { printCredit } from "../apps/server/src/assets-provider/livepeer/signin.ts";
import { PgLivepeerStore } from "../apps/server/src/assets-provider/livepeer/store.ts";
import { createDb } from "../apps/server/src/db/db.ts";
import { livepeerSettings, say } from "./livepeer-lib.ts";

const offline = process.argv.includes("--offline");
const s = livepeerSettings();
const st = new TokenFileStore(s.tokenFile).state();
if (st.state === "missing") say("sign-in: missing (run `pnpm livepeer:login`)");
else if (st.state === "expired") say(`sign-in: expired${st.refreshable ? " (the server refreshes it on the next use)" : " (run `pnpm livepeer:login`)"}`);
else say(`sign-in: connected${st.expiresAt ? `, access token valid for ${Math.max(0, Math.round((st.expiresAt - Date.now()) / 60_000))} min` : ""}${st.refreshable ? ", refreshable" : ""}`);
say(`client id: ${s.clientId ? "set" : "NOT SET (LIVEPEER_CLIENT_ID)"}`);

const dbUrl = process.env["DATABASE_URL"];
if (dbUrl) {
  const db = createDb({ connectionString: dbUrl, max: 1, applicationName: "livepeer-status" });
  try {
    const u = await new PgLivepeerStore(db).usage(null);
    const cap = Number(process.env["LIVEPEER_DAILY_CAP_USD"] ?? 5);
    say(`today (UTC): ${u.runs} generation(s), spent $${u.spentUsd.toFixed(2)}, reserved in flight $${u.reservedUsd.toFixed(2)}, daily cap $${cap.toFixed(2)}`);
  } catch (err) {
    say(`today: unavailable (${err instanceof Error ? err.message.split("\n")[0]!.slice(0, 120) : "error"})`);
  } finally {
    await db.close().catch(() => undefined);
  }
} else {
  say("today: unavailable here (embedded database: the running server's Settings switch shows when the daily budget is reached)");
}
if (!offline && st.state !== "missing" && s.clientId) await printCredit({ mcpUrl: s.mcpUrl, clientId: s.clientId, tokenFile: s.tokenFile, say });
process.exit(0);
