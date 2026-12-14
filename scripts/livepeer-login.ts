/**
 * Sign the server in to Livepeer Agent (ASSET_PROVIDER=livepeer): browser OAuth (authorization code +
 * PKCE, loopback redirect on 127.0.0.1). Tokens go to the git-ignored token file
 * (LIVEPEER_TOKEN_FILE, default .data/secrets/livepeer.json) and are refreshed by the server.
 * Prints only progress, "signed in" and the remaining credit (no tokens, no account identifiers).
 *
 *   pnpm livepeer:login                     sign in (opens the browser)
 *   pnpm livepeer:login -- --no-browser     print the sign-in URL only
 *   pnpm livepeer:login -- --client-metadata  print the Client ID Metadata Document to host at LIVEPEER_CLIENT_ID
 */
import { clientMetadataDocument } from "../apps/server/src/assets-provider/livepeer/auth.ts";
import { interactiveSignIn } from "../apps/server/src/assets-provider/livepeer/signin.ts";
import { livepeerSettings, say } from "./livepeer-lib.ts";

const args = process.argv.slice(2).filter((a) => a !== "--");
const s = livepeerSettings();
if (!s.clientId) {
  say("LIVEPEER_CLIENT_ID is not set (or not an https URL with a path). It must be the https URL of a Client ID");
  say("Metadata Document you host; `pnpm livepeer:login -- --client-metadata` prints one for a given URL. See docs/running.md.");
  if (!args.includes("--client-metadata")) process.exit(2);
}
if (args.includes("--client-metadata")) {
  const id = args[args.indexOf("--client-metadata") + 1] ?? s.clientId;
  if (!id || id.startsWith("--")) {
    say("usage: pnpm livepeer:login -- --client-metadata https://your.host/oauth/build-party-client.json");
    process.exit(2);
  }
  say(JSON.stringify(clientMetadataDocument(id), null, 2));
  process.exit(0);
}
try {
  await interactiveSignIn({ mcpUrl: s.mcpUrl, clientId: s.clientId!, tokenFile: s.tokenFile, say, openBrowser: !args.includes("--no-browser") });
  process.exit(0);
} catch (err) {
  say(`sign-in failed: ${err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "error"}`);
  process.exit(1);
}
