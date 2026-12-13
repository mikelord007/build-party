/**
 * Load ONLY the provider keys this probe needs from the repo-root .env (never the whole file,
 * never printed). Existing process env wins. Node >= 21.7 `util.parseEnv`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const WANTED = ["ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "OPENAI_API_KEY", "OPENAI_MODEL", "MESHY_API_KEY"] as const;

export function loadProbeEnv(): void {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".env");
  if (!existsSync(file)) return;
  const parsed = parseEnv(readFileSync(file, "utf8"));
  for (const k of WANTED) {
    const v = parsed[k];
    if (v && !process.env[k]) process.env[k] = v;
  }
}

/** Belt and braces: scrub any loaded secret from text before it is written to disk. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MESHY_API_KEY"]) {
    const v = process.env[k];
    if (v && v.length > 8) out = out.split(v).join(`[${k}]`);
  }
  return out;
}
