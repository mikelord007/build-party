/**
 * Livepeer Agent OAuth for a backend (MCP authorization spec; @modelcontextprotocol/sdk does the
 * protocol work: RFC 9728 resource metadata -> RFC 8414 server metadata -> PKCE S256 -> code
 * exchange -> refresh, RFC 8707 `resource`).
 *
 * Verified against the live server on 2026-12-14 (no credentials):
 *   - POST https://agent.livepeer.org/api/mcp/creative -> 401, `WWW-Authenticate: Bearer
 *     resource_metadata=".../.well-known/oauth-protected-resource/api/mcp/creative", scope="storyboard:user storyboard:execute"`.
 *   - Authorization server https://agent.livepeer.org: authorize /api/oauth/authorize, token
 *     /api/oauth/token, PKCE S256, `token_endpoint_auth_methods_supported: ["none"]` (public clients),
 *     grant types authorization_code + refresh_token, `client_id_metadata_document_supported: true`.
 *   - NO dynamic client registration (no registration_endpoint; /api/oauth/register is 404). Clients
 *     identify with a Client ID Metadata Document (CIMD): the client_id IS an https URL serving a JSON
 *     document whose `client_id` equals that URL. An unknown client_id gets 400 invalid_client.
 *   - Loopback redirect URIs: a CIMD listing `http://127.0.0.1/callback` is accepted with ANY port
 *     (RFC 8252 7.3); a different path is rejected.
 * So Build Party needs its own CIMD at an https URL the owner controls (LIVEPEER_CLIENT_ID); see
 * `clientMetadataDocument` and docs/running.md.
 *
 * Tokens live in ONE git-ignored file (default <DATA_DIR>/secrets/livepeer.json, mode 0600, written
 * atomically). They never enter logs, AI context, sandboxes or the browser: nothing here logs, and
 * only the server process and the `livepeer:*` scripts read the file.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

export const LIVEPEER_MCP_URL = "https://agent.livepeer.org/api/mcp/creative";
export const LIVEPEER_SCOPES = "storyboard:user storyboard:execute";
/** Path of the loopback redirect URI (the port is chosen at sign-in; the CIMD lists it without one). */
export const LOOPBACK_CALLBACK_PATH = "/callback";

export interface StoredTokens extends OAuthTokens {
  /** ms epoch when the token response arrived (expires_in is relative to it). */
  obtainedAt?: number;
}

export interface TokenFile {
  version: 1;
  mcpUrl: string;
  clientId?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: StoredTokens;
  codeVerifier?: string;
  discoveryState?: unknown;
  updatedAt?: number;
}

export type SignInState = { state: "missing" } | { state: "connected"; expiresAt: number | null; refreshable: boolean } | { state: "expired"; refreshable: boolean };

export class LivepeerAuthRequired extends Error {
  constructor(message = "Livepeer is not signed in (run `pnpm livepeer:login`)") {
    super(message);
    this.name = "LivepeerAuthRequired";
  }
}

/** The Client ID Metadata Document Build Party's client_id URL must serve (public; no secrets). */
export function clientMetadataDocument(clientId: string): Record<string, unknown> {
  return {
    client_id: clientId,
    client_name: "Build Party (self-hosted)",
    redirect_uris: [`http://127.0.0.1${LOOPBACK_CALLBACK_PATH}`, `http://localhost${LOOPBACK_CALLBACK_PATH}`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: LIVEPEER_SCOPES,
  };
}

export function isValidClientIdUrl(v: string | null | undefined): v is string {
  if (!v) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && u.pathname !== "/" && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

/** One JSON file with the OAuth client state; atomic writes, owner-only permissions. */
export class TokenFileStore {
  constructor(readonly file: string) {}

  read(): TokenFile | null {
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8")) as TokenFile;
      return v && v.version === 1 ? v : null;
    } catch {
      return null;
    }
  }

  write(next: TokenFile): void {
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...next, updatedAt: Date.now() }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* best effort (Windows ACLs) */
    }
  }

  update(mcpUrl: string, fn: (cur: TokenFile) => TokenFile): void {
    const cur = this.read() ?? { version: 1 as const, mcpUrl };
    this.write(fn(cur.mcpUrl === mcpUrl ? cur : { version: 1, mcpUrl }));
  }

  /** Sign-in state WITHOUT touching the network (no refresh). */
  state(now = Date.now()): SignInState {
    const t = this.read()?.tokens;
    if (!t?.access_token) return { state: "missing" };
    const refreshable = typeof t.refresh_token === "string" && t.refresh_token.length > 0;
    const expiresAt = t.expires_in && t.obtainedAt ? t.obtainedAt + t.expires_in * 1000 : null;
    if (expiresAt !== null && expiresAt <= now) return { state: "expired", refreshable };
    return { state: "connected", expiresAt, refreshable };
  }

  clearTokens(): void {
    const cur = this.read();
    if (cur) this.write({ ...cur, tokens: undefined, codeVerifier: undefined } as TokenFile);
  }
}

export interface FileOAuthProviderOptions {
  store: TokenFileStore;
  mcpUrl: string;
  /** CIMD URL (https). */
  clientId: string;
  /** Loopback redirect for the interactive sign-in; the server uses the portless form (never redirects). */
  redirectUrl?: string;
  /** Interactive sign-in: open the browser. Absent = non-interactive (throws LivepeerAuthRequired). */
  onRedirect?: (url: URL) => void | Promise<void>;
  state?: () => string;
}

/**
 * OAuthClientProvider over the token file. Without `onRedirect` (the server) it never starts a
 * browser flow: a missing / unrefreshable sign-in surfaces as LivepeerAuthRequired.
 */
export class FileOAuthProvider implements OAuthClientProvider {
  readonly clientMetadataUrl: string;
  constructor(private readonly o: FileOAuthProviderOptions) {
    this.clientMetadataUrl = o.clientId;
  }

  get redirectUrl(): string {
    return this.o.redirectUrl ?? `http://127.0.0.1${LOOPBACK_CALLBACK_PATH}`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return clientMetadataDocument(this.o.clientId) as unknown as OAuthClientMetadata;
  }

  state(): string {
    return this.o.state ? this.o.state() : "";
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const f = this.o.store.read();
    if (!f || f.mcpUrl !== this.o.mcpUrl || f.clientId !== this.o.clientId) return undefined;
    return f.clientInformation;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.o.store.update(this.o.mcpUrl, (cur) => ({ ...cur, clientId: this.o.clientId, clientInformation: info }));
  }

  tokens(): OAuthTokens | undefined {
    const f = this.o.store.read();
    if (!f || f.mcpUrl !== this.o.mcpUrl || (f.clientId && f.clientId !== this.o.clientId)) return undefined;
    if (!f.tokens) return undefined;
    const { obtainedAt: _o, ...t } = f.tokens;
    return t;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.o.store.update(this.o.mcpUrl, (cur) => ({
      ...cur,
      clientId: this.o.clientId,
      // A refresh response may omit refresh_token: keep the old one then.
      tokens: { ...tokens, ...(tokens.refresh_token ? {} : cur.tokens?.refresh_token ? { refresh_token: cur.tokens.refresh_token } : {}), obtainedAt: Date.now() },
    }));
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.o.onRedirect) throw new LivepeerAuthRequired("Livepeer sign-in is missing or expired (run `pnpm livepeer:login`)");
    await this.o.onRedirect(url);
  }

  saveCodeVerifier(v: string): void {
    this.o.store.update(this.o.mcpUrl, (cur) => ({ ...cur, codeVerifier: v }));
  }

  codeVerifier(): string {
    const v = this.o.store.read()?.codeVerifier;
    if (!v) throw new LivepeerAuthRequired("no PKCE verifier saved (start the sign-in again)");
    return v;
  }

  saveDiscoveryState(s: unknown): void {
    this.o.store.update(this.o.mcpUrl, (cur) => ({ ...cur, discoveryState: s }));
  }

  discoveryState(): never | undefined {
    const f = this.o.store.read();
    return (f && f.mcpUrl === this.o.mcpUrl ? f.discoveryState : undefined) as never | undefined;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    this.o.store.update(this.o.mcpUrl, (cur) => {
      const next: TokenFile = { ...cur };
      if (scope === "all" || scope === "client") delete next.clientInformation;
      if (scope === "all" || scope === "tokens") delete next.tokens;
      if (scope === "all" || scope === "verifier") delete next.codeVerifier;
      if (scope === "all" || scope === "discovery") delete next.discoveryState;
      return next;
    });
  }
}
