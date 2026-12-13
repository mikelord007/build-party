import { ConfigError, loadConfig } from "./config/config.js";
import { loadDotEnv } from "./config/dotenv.js";
import { SECRET_ENV_VARS } from "./config/env.js";
import { createRedactor } from "./log/redact.js";
import { startServer } from "./server.js";

async function main(): Promise<void> {
  loadDotEnv();
  let loaded;
  try {
    loaded = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n\nSee .env.example at the repository root.\n`);
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }
  const running = await startServer(loaded.config, loaded.diagnostics);
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    running.logger.info("shutting down", { signal });
    running.close().then(
      () => process.exit(0),
      (err) => {
        running.logger.error("shutdown failed", { err });
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGBREAK", () => stop("SIGBREAK"));
}

main().catch((err) => {
  const redactor = createRedactor({ secrets: SECRET_ENV_VARS.map((k) => process.env[k] ?? "") });
  process.stderr.write(`startup failed: ${redactor.redactString(err instanceof Error ? err.message : String(err))}\n`);
  process.exit(1);
});
