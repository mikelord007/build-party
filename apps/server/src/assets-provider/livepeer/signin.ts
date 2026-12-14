/**
 * Owner sign-in for ASSET_PROVIDER=livepeer (used by `pnpm livepeer:login` / `pnpm livepeer:status`).
 *
 * Authorization code + PKCE (S256) with a loopback redirect (RFC 8252): a one-shot HTTP listener on
 * 127.0.0.1 with an OS-chosen port and path /callback, `state` checked, `iss` checked when the
 * server sends it (RFC 9207; Livepeer advertises it). The browser is opened with a fixed command
 * (`windowsHide: true`); the URL is also printed (it holds no secret: client id, PKCE challenge,
 * state). Tokens go only to the token file; nothing here prints them, account ids or e-mail.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { LivepeerApi, creditSummary } from "./api.js";
import { FileOAuthProvider, LIVEPEER_SCOPES, LOOPBACK_CALLBACK_PATH, TokenFileStore } from "./auth.js";
import { SdkLivepeerTools } from "./mcp.js";

export interface SignInOptions {
  mcpUrl: string;
  clientId: string;
  tokenFile: string;
  /** Print a line for the owner (never pass secrets). */
  say: (line: string) => void;
  openBrowser?: boolean;
  timeoutMs?: number;
}

/** Open a URL in the default browser with a fixed command line (no shell). */
export function openInBrowser(url: string): void {
  const [cmd, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* the URL is printed as well */
  }
}

interface Callback {
  code: string;
  iss: string | null;
}

function listen(state: () => string): Promise<{ server: Server; port: number; callback: Promise<Callback> }> {
  return new Promise((resolve, reject) => {
    let done!: (c: Callback) => void;
    let fail!: (e: Error) => void;
    const callback = new Promise<Callback>((res, rej) => {
      done = res;
      fail = rej;
    });
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname !== LOOPBACK_CALLBACK_PATH) {
        res.writeHead(404).end();
        return;
      }
      const page = (msg: string) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(`<!doctype html><meta charset="utf-8"><title>Build Party</title><p style="font:16px system-ui;margin:3em">${msg}</p>`);
      };
      if (u.searchParams.get("state") !== state()) {
        page("This sign-in link is not the one Build Party started. Run the sign-in again.");
        fail(new Error("state mismatch on the sign-in callback"));
        return;
      }
      const err = u.searchParams.get("error");
      if (err) {
        page("Sign-in was not completed. You can close this tab.");
        fail(new Error(`sign-in refused (${err.replace(/[^a-z_]/gi, "").slice(0, 40)})`));
        return;
      }
      const code = u.searchParams.get("code");
      if (!code) {
        page("No authorization code arrived. Run the sign-in again.");
        fail(new Error("no authorization code on the callback"));
        return;
      }
      page("Signed in. You can close this tab and return to the terminal.");
      done({ code, iss: u.searchParams.get("iss") });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("no loopback port"));
      resolve({ server, port: addr.port, callback });
    });
  });
}

/** Interactive sign-in; resolves when tokens are stored. Prints only progress + "signed in" + credit. */
export async function interactiveSignIn(o: SignInOptions): Promise<void> {
  const store = new TokenFileStore(o.tokenFile);
  const stateValue = randomBytes(24).toString("base64url");
  const { server, port, callback } = await listen(() => stateValue);
  let authorizeOrigin: string | null = null;
  try {
    const provider = new FileOAuthProvider({
      store,
      mcpUrl: o.mcpUrl,
      clientId: o.clientId,
      redirectUrl: `http://127.0.0.1:${port}${LOOPBACK_CALLBACK_PATH}`,
      state: () => stateValue,
      onRedirect: (url) => {
        authorizeOrigin = url.origin;
        o.say("Opening your browser to sign in. If it does not open, visit:");
        o.say(url.toString());
        if (o.openBrowser !== false) openInBrowser(url.toString());
      },
    });
    // Start fresh: an old session must not short-circuit the browser step.
    provider.invalidateCredentials("tokens");
    provider.invalidateCredentials("verifier");
    const first = await auth(provider, { serverUrl: o.mcpUrl, scope: LIVEPEER_SCOPES });
    if (first !== "REDIRECT") throw new Error("the authorization server did not ask for a browser sign-in");
    const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out waiting for the browser sign-in")), o.timeoutMs ?? 5 * 60_000).unref());
    const cb = await Promise.race([callback, timeout]);
    // RFC 9207: the issuer must be the authorization server we were sent to.
    if (cb.iss && authorizeOrigin && new URL(cb.iss).origin !== authorizeOrigin) throw new Error("the sign-in answer came from an unexpected issuer");
    const second = await auth(provider, { serverUrl: o.mcpUrl, scope: LIVEPEER_SCOPES, authorizationCode: cb.code });
    if (second !== "AUTHORIZED") throw new Error("the code exchange did not complete");
    provider.invalidateCredentials("verifier");
  } finally {
    server.close();
  }
  o.say("signed in");
  await printCredit(o);
}

/** Remaining credit / spend tiles (money values only; no ids, names or e-mail). Never throws. */
export async function printCredit(o: Pick<SignInOptions, "mcpUrl" | "clientId" | "tokenFile" | "say">): Promise<void> {
  const tools = new SdkLivepeerTools({ url: o.mcpUrl, clientId: o.clientId, store: new TokenFileStore(o.tokenFile) });
  try {
    const summary = creditSummary(await new LivepeerApi(tools).spending());
    const entries = Object.entries(summary);
    o.say(entries.length ? `credit: ${entries.map(([k, v]) => `${k} ${v}`).join(", ")}` : "credit: (no balance figures returned)");
  } catch (err) {
    o.say(`credit: unavailable (${err instanceof Error ? err.message.split("\n")[0]!.slice(0, 120) : "error"})`);
  } finally {
    await tools.close();
  }
}
