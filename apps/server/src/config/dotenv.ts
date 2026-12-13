import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repo-root `.env` path (apps/server/{src,dist}/config → ../../../../.env). */
export const REPO_ENV_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", ".env");

/**
 * Load the repo-root `.env` into process.env (values already set in the environment win). Values are
 * never printed. Only entry points call this – never a library module.
 */
export function loadDotEnv(file = REPO_ENV_FILE): boolean {
  if (!existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}
