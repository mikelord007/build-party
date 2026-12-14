/**
 * Pure helpers for `pnpm share` (scripts/share.ts): argument parsing, public URL validation,
 * cloudflared output parsing, tunnel commands and the server environment. No I/O here, so every
 * rule is unit-tested (apps/server/test/share-lib.test.ts).
 */

export type TunnelKind = "ngrok" | "cloudflare" | "none";

export interface ShareArgs {
  tunnel: TunnelKind;
  /** Public https origin (required for ngrok and none; cloudflare quick tunnels print their own). */
  url: string | null;
  port: number;
  /** Optional front-door page (deploy/front-door) URL to print next to the game link. */
  frontDoor: string | null;
  /** Skip the web build check (use apps/web/dist as is). */
  noBuild: boolean;
  help: boolean;
}

export class ShareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShareError";
  }
}

export const DEFAULT_SHARE_GLOBAL_CAP_USD = "2";

export const SHARE_USAGE = `Usage: pnpm share [--tunnel ngrok|cloudflare|none] [--url https://host] [--port 2567] [--front-door https://door.example] [--no-build]

  --tunnel cloudflare            Cloudflare quick tunnel (default when no --url): random https://*.trycloudflare.com
  --tunnel ngrok --url https://<your-name>.ngrok-free.dev
                                 ngrok with your reserved/static domain (default when --url is given)
  --tunnel none --url https://your.host
                                 you run your own tunnel / reverse proxy to http://127.0.0.1:<port>
  --url  (or env SHARE_URL)      public https origin of the game
  --port (or env PORT)           local port (default 2567)
  --front-door (or env SHARE_FRONT_DOOR)
                                 URL of the static front door (deploy/front-door); only printed
  --no-build                     do not rebuild apps/web/dist even if it looks stale`;

/**
 * Validate a public game URL and return its origin. Must be https (the session cookie is Secure and
 * __Host-prefixed on https origins), with no credentials, query, fragment or path beyond "/".
 */
export function validatePublicUrl(raw: string, what = "--url"): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ShareError(`${what} is not a URL (expected e.g. https://<your-name>.ngrok-free.dev).`);
  }
  if (u.protocol !== "https:") throw new ShareError(`${what} must be https:// (got ${u.protocol}//). Tunnels give you an https URL; use that.`);
  if (u.username || u.password) throw new ShareError(`${what} must not contain a user name or password.`);
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) throw new ShareError(`${what} must be an origin only (no path, query or #fragment), e.g. https://${u.host}`);
  if (!u.hostname.includes(".") && u.hostname !== "localhost") throw new ShareError(`${what} host "${u.hostname}" does not look public (expected a domain such as <your-name>.ngrok-free.dev or .app).`);
  return u.origin;
}

function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new ShareError(`--port must be 1-65535 (got "${raw}").`);
  return n;
}

export function parseShareArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): ShareArgs {
  let tunnel: TunnelKind | null = null;
  let url: string | null = env["SHARE_URL"]?.trim() || null;
  let port = env["PORT"]?.trim() ? parsePort(env["PORT"].trim()) : 2567;
  let frontDoor: string | null = env["SHARE_FRONT_DOOR"]?.trim() || null;
  let noBuild = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    const value = (): string => {
      if (a.startsWith("--") && eq > 0) return a.slice(eq + 1);
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new ShareError(`${name} needs a value.`);
      i += 1;
      return v;
    };
    switch (name) {
      case "--tunnel": {
        const v = value().toLowerCase();
        if (v === "cloudflared") tunnel = "cloudflare";
        else if (v === "ngrok" || v === "cloudflare" || v === "none") tunnel = v;
        else throw new ShareError(`--tunnel must be ngrok, cloudflare or none (got "${v}").`);
        break;
      }
      case "--url":
        url = value();
        break;
      case "--port":
        port = parsePort(value());
        break;
      case "--front-door":
        frontDoor = value();
        break;
      case "--no-build":
        noBuild = true;
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      case "--":
        break;
      default:
        throw new ShareError(`Unknown option "${a}".\n\n${SHARE_USAGE}`);
    }
  }
  const kind: TunnelKind = tunnel ?? (url ? "ngrok" : "cloudflare");
  if (help) return { tunnel: kind, url: null, port, frontDoor: null, noBuild, help };
  let origin: string | null = null;
  if (kind === "cloudflare") {
    if (url) throw new ShareError("--tunnel cloudflare makes a new random https://*.trycloudflare.com URL; do not pass --url (use --tunnel none --url ... for a named Cloudflare tunnel you run yourself).");
  } else {
    if (!url) throw new ShareError(`--tunnel ${kind} needs --url https://... (or SHARE_URL in the environment).`);
    origin = validatePublicUrl(url);
  }
  return { tunnel: kind, url: origin, port, frontDoor: frontDoor ? validatePublicUrl(frontDoor, "--front-door") : null, noBuild, help };
}

/** First `https://<name>.trycloudflare.com` URL in cloudflared's output (it prints it in a banner on stderr). */
export function parseCloudflaredUrl(text: string): string | null {
  const re = /https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.trycloudflare\.com\b/gi;
  for (const m of text.matchAll(re)) {
    if (m[1]!.toLowerCase() === "api") continue; // the API endpoint cloudflared calls, not the tunnel
    return `https://${m[1]!.toLowerCase()}.trycloudflare.com`;
  }
  return null;
}

/** The tunnel process to run, or null for `none`. Targets 127.0.0.1 explicitly (the server binds loopback). */
export function tunnelCommand(kind: TunnelKind, origin: string | null, port: number): { bin: string; args: string[] } | null {
  if (kind === "ngrok") {
    if (!origin) throw new ShareError("ngrok needs the public URL.");
    return { bin: "ngrok", args: ["http", `--url=${new URL(origin).host}`, "--log=stdout", "--log-format=logfmt", `127.0.0.1:${port}`] };
  }
  if (kind === "cloudflare") return { bin: "cloudflared", args: ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`] };
  return null;
}

/**
 * Locate a tunnel binary: PATH first (PATHEXT-aware on Windows), then well-known install locations
 * (a shell opened before `winget install ngrok.ngrok` does not see the updated PATH yet).
 * `isFile` is injected so the rule is testable without touching the disk.
 */
export function resolveBinary(bin: string, o: { env: Readonly<Record<string, string | undefined>>; platform: string; isFile: (p: string) => boolean }): string | null {
  const win = o.platform === "win32";
  const sep = win ? "\\" : "/";
  const join = (dir: string, name: string) => (dir.endsWith(sep) || dir.endsWith("/") ? dir + name : dir + sep + name);
  const exts = win ? (o.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean).map((e) => e.toLowerCase()) : [""];
  for (const dir of (o.env["PATH"] ?? o.env["Path"] ?? "").split(win ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = join(dir, bin + ext);
      if (o.isFile(f)) return f;
    }
  }
  if (win) {
    const local = o.env["LOCALAPPDATA"];
    const pf = o.env["ProgramFiles"] ?? o.env["PROGRAMFILES"];
    const known: Record<string, string[]> = {
      ngrok: [local ? join(join(join(local, "Programs"), "ngrok"), "ngrok.exe") : "", local ? join(join(join(local, "Microsoft"), "WinGet\\Links"), "ngrok.exe") : ""],
      cloudflared: [pf ? join(join(pf, "cloudflared"), "cloudflared.exe") : "", local ? join(join(join(local, "Microsoft"), "WinGet\\Links"), "cloudflared.exe") : ""],
    };
    for (const f of known[bin] ?? []) if (f && o.isFile(f)) return f;
  }
  return null;
}

export function installHint(bin: string): string {
  if (bin === "ngrok") {
    return [
      "ngrok is not on PATH. Install it, then sign in once:",
      "  winget install ngrok.ngrok        (or: choco install ngrok, or download https://ngrok.com/download)",
      "  ngrok config add-authtoken <your token from https://dashboard.ngrok.com>",
      "Claim your free static domain at https://dashboard.ngrok.com/domains and pass it with --url.",
    ].join("\n");
  }
  if (bin === "cloudflared") {
    return [
      "cloudflared is not on PATH. Install it (no account needed for quick tunnels):",
      "  winget install Cloudflare.cloudflared   (or: choco install cloudflared,",
      "  or download https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)",
      "Open a new terminal afterwards so PATH is refreshed.",
    ].join("\n");
  }
  return `${bin} is not on PATH.`;
}

/**
 * Environment for the single-process server (scripts/serve.ts) behind the tunnel. `base` is the
 * current environment AFTER the repo .env was loaded (env vars win over .env, as everywhere).
 * - production, loopback bind, one trusted proxy hop (the tunnel agent on this machine);
 * - non-hosted with the embedded PostgreSQL in .data (DATABASE_URL / HOSTED are blanked so the
 *   server's own .env load cannot bring them back);
 * - DAILY_SPEND_CAP_GLOBAL_USD defaults to 2 USD for this command when not set anywhere.
 */
export function buildServerEnv(base: Readonly<Record<string, string | undefined>>, o: { origin: string; port: number; sessionSecret: string }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  env["NODE_ENV"] = "production";
  env["HOSTED"] = "false";
  env["DATABASE_URL"] = "";
  env["HOST"] = "127.0.0.1";
  env["PORT"] = String(o.port);
  env["TRUST_PROXY"] = "1";
  env["APP_ORIGIN"] = o.origin;
  env["ALLOWED_ORIGINS"] = "";
  env["SESSION_SECRET"] = o.sessionSecret;
  if (!base["DAILY_SPEND_CAP_GLOBAL_USD"]?.trim()) env["DAILY_SPEND_CAP_GLOBAL_USD"] = DEFAULT_SHARE_GLOBAL_CAP_USD;
  // A clean stop on Windows (no SIGTERM for children): closing the server's stdin asks it to stop.
  env["BP_STOP_ON_STDIN_END"] = "1";
  return env;
}

/** True when the built web app is missing or older than any of its inputs. */
export function webDistIsStale(distIndexMtimeMs: number | null, newestSourceMtimeMs: number): boolean {
  return distIndexMtimeMs === null || newestSourceMtimeMs > distIndexMtimeMs;
}

/** deploy/front-door/config.js for a game URL (validated https origin; JSON-encoded, so no injection). */
export function frontDoorConfigJs(rawUrl: string): string {
  const origin = validatePublicUrl(rawUrl, "game URL");
  return `// Written by scripts/front-door-config.ts. The game this front door opens (https origin only).\nwindow.BP_GAME_URL = ${JSON.stringify(origin)};\n`;
}

/** Two-column table. */
export function formatRows(rows: ReadonlyArray<readonly [string, string]>): string {
  const w = Math.max(...rows.map(([k]) => k.length));
  return rows.map(([k, v]) => `  ${k.padEnd(w)}  ${v}`).join("\n");
}
