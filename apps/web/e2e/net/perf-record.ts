/** Collects measured numbers from the e2e runs into test-results/net-perf.json (for docs/perf). */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FILE = fileURLToPath(new URL("../../test-results/net-perf.json", import.meta.url));

export function record(key: string, value: unknown): void {
  mkdirSync(path.dirname(FILE), { recursive: true });
  const cur = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as Record<string, unknown>) : {};
  cur[key] = value;
  writeFileSync(FILE, JSON.stringify(cur, null, 2));
  console.log(`[perf] ${key}: ${JSON.stringify(value)}`);
}

export function stats(xs: number[]): { n: number; mean: number; p50: number; p95: number; max: number } {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
  const r = (n: number) => Math.round(n * 10) / 10;
  return { n: s.length, mean: r(s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)), p50: r(q(0.5)), p95: r(q(0.95)), max: r(s[s.length - 1] ?? 0) };
}
