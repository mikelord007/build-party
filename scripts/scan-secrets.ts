/**
 * Repeatable secret scan for build artifacts (and optional extra paths such as log dirs).
 *
 *   pnpm run scan:secrets                      scan apps/web/dist (fails if it is missing)
 *   pnpm run scan:secrets -- --build           build the web app first, then scan
 *   pnpm run scan:secrets -- .data/logs out/   also scan these files / directories
 *   pnpm run scan:secrets -- --env other.env   take secret values from another env file
 *   pnpm run scan:secrets -- --no-web          scan only the given paths
 *
 * What counts as a hit:
 *  1. VALUE: the value of any secret-looking variable in the env file (name matches
 *     KEY|SECRET|TOKEN|PASSWORD|PASS|CREDENTIAL|PRIVATE|DSN|DATABASE_URL), at least 8 characters, in raw,
 *     JSON-escaped, URL-encoded, base64 and base64url form (all three byte alignments). The password
 *     part of a URL-with-credentials value is checked on its own as well.
 *  2. NAME: a control-plane secret variable name (ARCHIL_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY,
 *     MESHY_API_KEY, SESSION_SECRET, DATABASE_URL and every secret-looking name in the env file).
 *     A name alone leaks nothing, but in a client bundle it means server config code was bundled.
 *     Also the OAuth tokens in the Livepeer token file (LIVEPEER_TOKEN_FILE from the env file, default
 *     .data/secrets/livepeer.json) when it exists: access_token and refresh_token (no known shape).
 *  3. SHAPE: key-shaped tokens whatever their source (sk-ant-..., sk-proj-..., sk-..., msy_...,
 *     AKIA..., PEM private keys, postgres://user:password@...).
 *
 * The env file is parsed in-process with util.parseEnv into a local object (process.env is not
 * touched). Output is only `HIT <kind>:<NAME> in <file>`: never a value, never surrounding text.
 * Exit code: 0 clean, 1 any hit, 2 usage error / missing input.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIST = path.join(ROOT, "apps", "web", "dist");
const MIN_SECRET_LEN = 8;
/** Values that match the length guard but are not secrets (placeholders, common words). */
const TRIVIAL_VALUES = new Set(["password", "postgres", "changeme", "localhost", "undefined", "replace-me", "your-key-here"]);
const SECRET_NAME_RE = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|_PASS$|CREDENTIAL|PRIVATE|DSN|DATABASE_URL)/i;
/** Names that look secret but hold no secret (counts, booleans, ids). */
const NOT_SECRET_NAMES = new Set(["AI_FAST_MODEL", "SESSION_TTL_DAYS", "ROOM_TICKET_TTL_SEC"]);
const TELLTALE_NAMES = ["ARCHIL_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MESHY_API_KEY", "SESSION_SECRET", "DATABASE_URL"];
const SHAPES: Array<[string, RegExp]> = [
  ["anthropic-key", /sk-ant-[A-Za-z0-9_-]{16,}/],
  ["openai-project-key", /sk-proj-[A-Za-z0-9_-]{16,}/],
  ["openai-key", /\bsk-[A-Za-z0-9]{32,}/],
  ["meshy-key", /\bmsy_[A-Za-z0-9_-]{16,}/],
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["pem-private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // user:password@ with a non-trivial password (not placeholders like user:pass@ in docs).
  ["url-with-password", /\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s:/@'"`]+:[^\s@'"`$<>{}]{8,}@/],
];
const MAX_FILE_BYTES = 200 * 1024 * 1024;

interface Args {
  build: boolean;
  web: boolean;
  envFile: string;
  paths: string[];
}

function usage(msg: string): never {
  process.stderr.write(`scan-secrets: ${msg}\nusage: scan-secrets [--build] [--no-web] [--env FILE] [PATH...]\n`);
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const a: Args = { build: false, web: true, envFile: path.join(ROOT, ".env"), paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i]!;
    if (v === "--") continue;
    if (v === "--build") a.build = true;
    else if (v === "--no-web") a.web = false;
    else if (v === "--env") a.envFile = path.resolve(argv[++i] ?? usage("--env needs a file"));
    else if (v.startsWith("--")) usage(`unknown option ${v}`);
    else a.paths.push(path.resolve(v));
  }
  return a;
}

interface Needle {
  name: string;
  bytes: Buffer;
}

/** All encodings of one secret value that we look for. */
function encodings(value: string): string[] {
  const out = new Set<string>([value]);
  out.add(JSON.stringify(value).slice(1, -1));
  out.add(encodeURIComponent(value));
  const raw = Buffer.from(value, "utf8");
  // A value embedded in a longer base64 stream starts at one of three byte alignments; for each,
  // the characters that depend only on the value's own bytes are a fixed substring.
  for (let s = 0; s < 3 && raw.length - s >= 6; s++) {
    const part = raw.subarray(s);
    const full = Math.floor(part.length / 3) * 4;
    for (const enc of ["base64", "base64url"] as const) {
      const b = part.toString(enc).slice(0, full);
      if (b.length >= 12) out.add(b);
    }
  }
  return [...out].filter((x) => x.length >= MIN_SECRET_LEN);
}

function loadSecrets(envFile: string): { needles: Needle[]; secretNames: string[] } {
  if (!existsSync(envFile)) {
    process.stdout.write(`scan-secrets: no env file at ${path.relative(ROOT, envFile) || envFile}: value checks skipped (name/shape checks still run)\n`);
    return { needles: [], secretNames: [] };
  }
  const env = parseEnv(readFileSync(envFile, "utf8"));
  const needles: Needle[] = [];
  const secretNames: string[] = [];
  for (const [name, rawValue] of Object.entries(env)) {
    if (NOT_SECRET_NAMES.has(name) || !SECRET_NAME_RE.test(name)) continue;
    secretNames.push(name);
    const value = String(rawValue ?? "").trim();
    const candidates: Array<[string, string]> = [[name, value]];
    // URL with credentials: the password alone is a secret too.
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        const u = new URL(value);
        if (u.password) candidates.push([`${name}.password`, decodeURIComponent(u.password)]);
      }
    } catch {
      /* not a URL */
    }
    for (const [label, v] of candidates) {
      if (v.length < MIN_SECRET_LEN || TRIVIAL_VALUES.has(v.toLowerCase())) continue;
      for (const e of encodings(v)) needles.push({ name: label, bytes: Buffer.from(e, "utf8") });
    }
  }
  for (const [label, v] of livepeerTokens(env)) {
    if (v.length < MIN_SECRET_LEN) continue;
    for (const e of encodings(v)) needles.push({ name: label, bytes: Buffer.from(e, "utf8") });
  }
  return { needles, secretNames };
}

/** OAuth tokens from the Livepeer token file (ASSET_PROVIDER=livepeer), if present. */
function livepeerTokens(env: Record<string, string | undefined>): Array<[string, string]> {
  const dataDir = env["DATA_DIR"] ? path.resolve(ROOT, env["DATA_DIR"]) : path.join(ROOT, ".data");
  const file = env["LIVEPEER_TOKEN_FILE"] ? path.resolve(ROOT, env["LIVEPEER_TOKEN_FILE"]) : path.join(dataDir, "secrets", "livepeer.json");
  if (!existsSync(file)) return [];
  try {
    const t = (JSON.parse(readFileSync(file, "utf8")) as { tokens?: { access_token?: unknown; refresh_token?: unknown } }).tokens ?? {};
    const out: Array<[string, string]> = [];
    if (typeof t.access_token === "string") out.push(["livepeer.access_token", t.access_token]);
    if (typeof t.refresh_token === "string") out.push(["livepeer.refresh_token", t.refresh_token]);
    return out;
  } catch {
    return [];
  }
}

function* walk(p: string): Generator<string> {
  const st = statSync(p);
  if (st.isFile()) {
    yield p;
    return;
  }
  if (!st.isDirectory()) return;
  for (const e of readdirSync(p, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    yield* walk(path.join(p, e.name));
  }
}

function buildWeb(): void {
  process.stdout.write("scan-secrets: building @buildparty/web ...\n");
  // Fixed command line, no user input.
  const r = spawnSync("npx pnpm@10.34.10 --filter @buildparty/web build", { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"], shell: true, windowsHide: true });
  if (r.status !== 0) usage(`web build failed (exit ${r.status})`);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.build) buildWeb();
  const targets: string[] = [];
  if (args.web) {
    if (!existsSync(WEB_DIST) || readdirSync(WEB_DIST).length === 0) usage("apps/web/dist is missing or empty: build the web app first or pass --build");
    targets.push(WEB_DIST);
  }
  for (const p of args.paths) {
    if (!existsSync(p)) usage(`path does not exist: ${p}`);
    targets.push(p);
  }
  if (targets.length === 0) usage("nothing to scan");

  const { needles, secretNames } = loadSecrets(args.envFile);
  const names = [...new Set([...TELLTALE_NAMES, ...secretNames])].filter((n) => n.length >= 6);
  const nameRes = names.map((n) => [n, new RegExp(`(?<![A-Za-z0-9_])${n}(?![A-Za-z0-9_])`)] as const);

  const hits = new Set<string>();
  let files = 0;
  let bytes = 0;
  for (const t of targets) {
    for (const f of walk(t)) {
      const st = statSync(f);
      if (st.size > MAX_FILE_BYTES) {
        process.stdout.write(`SKIP (larger than ${MAX_FILE_BYTES} bytes) ${path.relative(ROOT, f)}\n`);
        continue;
      }
      const buf = readFileSync(f);
      files++;
      bytes += buf.length;
      const rel = path.relative(ROOT, f);
      const shown = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : f;
      for (const n of needles) if (buf.includes(n.bytes)) hits.add(`HIT value:${n.name} in ${shown}`);
      const text = buf.toString("latin1");
      for (const [n, re] of nameRes) if (re.test(text)) hits.add(`HIT name:${n} in ${shown}`);
      for (const [kind, re] of SHAPES) if (re.test(text)) hits.add(`HIT shape:${kind} in ${shown}`);
    }
  }
  for (const h of [...hits].sort()) process.stdout.write(`${h}\n`);
  const secretCount = new Set(needles.map((n) => n.name)).size;
  process.stdout.write(
    `scan-secrets: ${files} files (${(bytes / 1024 / 1024).toFixed(1)} MiB) in ${targets.map((t) => path.relative(ROOT, t) || t).join(", ")}; ` +
      `${secretCount} secret values (${needles.length} encodings), ${names.length} names, ${SHAPES.length} shapes; ${hits.size} hit(s)\n`,
  );
  process.exit(hits.size > 0 ? 1 : 0);
}

main();
