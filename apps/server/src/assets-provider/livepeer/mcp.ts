/**
 * MCP client for Livepeer Agent (Streamable HTTP + OAuth via @modelcontextprotocol/sdk). Livepeer has
 * no REST API and no API keys: every call is an MCP `tools/call` whose result carries JSON (in
 * `structuredContent`, or as text content). `LivepeerTools` is the seam the adapter uses; tests
 * substitute a fake.
 */
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FileOAuthProvider, LivepeerAuthRequired, type TokenFileStore } from "./auth.js";

export type LivepeerErrorKind = "auth" | "tool" | "network" | "timeout" | "aborted" | "invalid_response";

export class LivepeerError extends Error {
  constructor(
    readonly kind: LivepeerErrorKind,
    message: string,
    readonly tool?: string,
  ) {
    super(message);
    this.name = "LivepeerError";
  }
  get retryable(): boolean {
    return this.kind === "network" || this.kind === "timeout";
  }
}

export interface LivepeerTools {
  /** Call one MCP tool and return its parsed JSON result. Throws LivepeerError. */
  call(name: string, args: Record<string, unknown>, o?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  close(): Promise<void>;
}

/** JSON of a CallToolResult: structuredContent, else the first text block parsed as JSON. */
export function resultJson(name: string, res: { content?: unknown; structuredContent?: unknown; isError?: unknown }): unknown {
  const texts = Array.isArray(res.content) ? (res.content as Array<{ type?: unknown; text?: unknown }>).filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text as string) : [];
  if (res.isError === true) throw new LivepeerError("tool", `${name}: ${(texts.join(" ") || "tool error").slice(0, 300)}`, name);
  if (res.structuredContent && typeof res.structuredContent === "object") return res.structuredContent;
  for (const t of texts) {
    try {
      return JSON.parse(t) as unknown;
    } catch {
      /* try the next block */
    }
  }
  throw new LivepeerError("invalid_response", `${name}: result has no JSON content`, name);
}

export interface SdkToolsOptions {
  url: string;
  clientId: string;
  store: TokenFileStore;
  fetch?: typeof fetch;
  version?: string;
}

/** Real client: one MCP session, (re)connected lazily; OAuth refresh handled by the SDK on 401. */
export class SdkLivepeerTools implements LivepeerTools {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private readonly provider: FileOAuthProvider;

  constructor(private readonly o: SdkToolsOptions) {
    this.provider = new FileOAuthProvider({ store: o.store, mcpUrl: o.url, clientId: o.clientId });
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      // Refresh ahead of expiry (the SDK otherwise refreshes only after a 401).
      const st = this.o.store.state(Date.now() + 60_000);
      if (st.state === "missing") throw new LivepeerAuthRequired();
      if (st.state === "expired") {
        if (!st.refreshable) throw new LivepeerAuthRequired("Livepeer sign-in expired (run `pnpm livepeer:login`)");
        await auth(this.provider, { serverUrl: this.o.url, ...(this.o.fetch ? { fetchFn: this.o.fetch } : {}) });
      }
      const transport = new StreamableHTTPClientTransport(new URL(this.o.url), { authProvider: this.provider, ...(this.o.fetch ? { fetch: this.o.fetch } : {}) });
      const client = new Client({ name: "build-party", version: this.o.version ?? "0.1.0" });
      await client.connect(transport);
      this.client = client;
      return client;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async call(name: string, args: Record<string, unknown>, o: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    let client: Client;
    try {
      client = await this.connect();
    } catch (err) {
      throw this.classify(err, name);
    }
    try {
      const res = await client.callTool({ name, arguments: args }, undefined, { ...(o.signal ? { signal: o.signal } : {}), timeout: o.timeoutMs ?? 60_000 });
      return resultJson(name, res as never);
    } catch (err) {
      const e = this.classify(err, name);
      // A broken session is rebuilt on the next call.
      if (e.kind !== "tool" && e.kind !== "invalid_response") await this.close().catch(() => undefined);
      throw e;
    }
  }

  private classify(err: unknown, name: string): LivepeerError {
    if (err instanceof LivepeerError) return err;
    if (err instanceof LivepeerAuthRequired || err instanceof UnauthorizedError) return new LivepeerError("auth", err instanceof LivepeerAuthRequired ? err.message : "Livepeer rejected the sign-in (run `pnpm livepeer:login`)", name);
    const msg = err instanceof Error ? err.message : String(err);
    // Never echo headers or bodies: only the first line of the message, bounded.
    const line = msg.split("\n")[0]!.slice(0, 200);
    if (err instanceof Error && err.name === "AbortError") return new LivepeerError("aborted", `${name}: aborted`, name);
    if (/timed? ?out|RequestTimeout/i.test(msg)) return new LivepeerError("timeout", `${name}: ${line}`, name);
    if (/invalid_grant|invalid_client|unauthori[sz]ed|401/i.test(msg)) return new LivepeerError("auth", `${name}: Livepeer sign-in rejected (${line})`, name);
    return new LivepeerError("network", `${name}: ${line}`, name);
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    await c?.close().catch(() => undefined);
  }
}
