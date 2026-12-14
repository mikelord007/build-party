/** Shared settings for the `livepeer:*` scripts: read from the env / repo .env (values never printed). */
import path from "node:path";
import { DEFAULT_DATA_DIR } from "../apps/server/src/config/config.ts";
import { loadDotEnv } from "../apps/server/src/config/dotenv.ts";
import { isValidClientIdUrl, LIVEPEER_MCP_URL } from "../apps/server/src/assets-provider/livepeer/auth.ts";

export interface LivepeerScriptSettings {
  mcpUrl: string;
  clientId: string | null;
  tokenFile: string;
}

export function livepeerSettings(): LivepeerScriptSettings {
  loadDotEnv();
  const env = process.env;
  const dataDir = env["DATA_DIR"] ? path.resolve(env["DATA_DIR"]) : DEFAULT_DATA_DIR;
  const clientId = env["LIVEPEER_CLIENT_ID"]?.trim() || null;
  return {
    mcpUrl: env["LIVEPEER_MCP_URL"]?.trim() || LIVEPEER_MCP_URL,
    clientId: isValidClientIdUrl(clientId) ? clientId : null,
    tokenFile: env["LIVEPEER_TOKEN_FILE"] ? path.resolve(env["LIVEPEER_TOKEN_FILE"]) : path.join(dataDir, "secrets", "livepeer.json"),
  };
}

export const say = (line: string) => process.stdout.write(`${line}\n`);
