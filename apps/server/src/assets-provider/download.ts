/**
 * Guarded download of a provider's signed asset URL (shared by providers; Meshy keeps its own copy
 * inside MeshyClient). The SSRF guard is Meshy's `checkAssetUrl`: https only, no credentials, port
 * 443, host on an explicit allow-list. Redirects are followed manually and every hop is re-checked
 * against the same allow-list, so a redirect can never reach a private or loopback address. The body
 * is streamed with a hard size cap (Content-Length is checked first), no credentials or API tokens
 * are ever sent, and the bytes must start with the expected magic.
 */
import { MeshyError, checkAssetUrl } from "./meshy.js";

export class DownloadError extends Error {
  constructor(
    readonly kind: "host" | "expired" | "size" | "type" | "network" | "timeout" | "aborted" | "status",
    message: string,
  ) {
    super(message);
    this.name = "DownloadError";
  }
}

export interface GuardedDownloadOptions {
  allowedHosts: string[];
  maxBytes: number;
  /** First bytes the body must start with (e.g. "glTF"). */
  magic?: Uint8Array;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

const GLB_MAGIC = new Uint8Array([0x67, 0x6c, 0x54, 0x46]);
export { GLB_MAGIC };

function check(url: string, hosts: string[]): URL {
  try {
    return checkAssetUrl(url, hosts);
  } catch (e) {
    throw new DownloadError("host", e instanceof MeshyError ? e.message : "bad asset URL");
  }
}

export async function guardedDownload(url: string, o: GuardedDownloadOptions): Promise<Uint8Array> {
  const f = o.fetch ?? fetch;
  const hosts = o.allowedHosts.map((h) => h.toLowerCase());
  let current = check(url, hosts);
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 180_000);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  for (let hop = 0; hop <= 3; hop++) {
    let res: Response;
    try {
      res = await f(current.href, { redirect: "manual", signal, headers: { Accept: "model/gltf-binary, application/octet-stream;q=0.9, */*;q=0.1" } });
    } catch (err) {
      throw new DownloadError(o.signal?.aborted ? "aborted" : timeout.aborted ? "timeout" : "network", `download failed: ${(err as Error).message.slice(0, 120)}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!loc) throw new DownloadError("status", `redirect ${res.status} without Location`);
      current = check(new URL(loc, current).href, hosts);
      continue;
    }
    if (res.status === 400 || res.status === 403 || res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => undefined);
      throw new DownloadError("expired", `asset URL returned ${res.status} (signed URL expired?)`);
    }
    if (!res.ok || !res.body) throw new DownloadError("status", `asset GET -> ${res.status}`);
    const ct = res.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase() ?? "";
    if (ct.startsWith("text/") || ct === "application/json") {
      await res.body.cancel().catch(() => undefined);
      throw new DownloadError("type", `unexpected content-type ${ct}`);
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > o.maxBytes) {
      await res.body.cancel().catch(() => undefined);
      throw new DownloadError("size", `content-length ${declared} > max ${o.maxBytes}`);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > o.maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new DownloadError("size", `body exceeded max ${o.maxBytes} bytes while streaming`);
        }
        chunks.push(value);
      }
    } catch (err) {
      if (err instanceof DownloadError) throw err;
      throw new DownloadError(o.signal?.aborted ? "aborted" : timeout.aborted ? "timeout" : "network", `download interrupted: ${(err as Error).message.slice(0, 120)}`);
    }
    const bytes = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) bytes.set(c, off), (off += c.byteLength);
    if (o.magic && (bytes.byteLength < o.magic.byteLength || o.magic.some((b, i) => bytes[i] !== b))) throw new DownloadError("type", "downloaded file does not start with the expected magic bytes");
    return bytes;
  }
  throw new DownloadError("status", "too many redirects");
}
