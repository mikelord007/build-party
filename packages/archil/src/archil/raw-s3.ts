/**
 * Raw client for the parts of Archil's S3-compatible API that `disk` 1.20.0 does not expose
 * (verified live in docs/probes/archil.md §5):
 *  - branches: bucket `{diskId}.{branch}`
 *  - read at a checkpoint: `GET /{bucket}/{key}?versionId={checkpoint}`
 *  - create-only PUT: `If-None-Match: *` (documented; exercised by the live contract suite)
 * Auth: `Authorization: Bearer <api key>` (documented for disks the account owns).
 * The key is held in memory only and is never logged or put into an error message.
 */
import { StorageError } from "../core/errors.js";
import { mapHttpStatus } from "./errors.js";

export const S3_ENDPOINTS: Record<string, string> = {
  "aws-us-east-1": "https://s3.green.us-east-1.aws.prod.archil.com",
  "aws-us-west-2": "https://s3.green.us-west-2.aws.prod.archil.com",
  "aws-eu-west-1": "https://s3.green.eu-west-1.aws.prod.archil.com",
  "gcp-us-central1": "https://s3.blue.us-central1.gcp.prod.archil.com",
};

export interface RawS3Options {
  apiKey: string;
  region: string;
  baseUrl?: string;
}

function s3Code(body: string): string | undefined {
  return /<Code>([^<]{1,80})<\/Code>/.exec(body)?.[1];
}

export class ArchilRawS3 {
  private readonly base: string;
  readonly #apiKey: string;

  constructor(opts: RawS3Options) {
    const base = opts.baseUrl ?? S3_ENDPOINTS[opts.region];
    if (!base) throw new StorageError("Invalid", `no documented S3 endpoint for region ${opts.region}`, { provider: "archil" });
    this.base = base.replace(/\/$/, "");
    this.#apiKey = opts.apiKey;
  }

  static bucket(diskId: string, branch?: string): string {
    return branch ? `${diskId}.${branch}` : diskId;
  }

  private url(bucket: string, key: string, query?: Record<string, string>): URL {
    const path = key
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const u = new URL(`${this.base}/${encodeURIComponent(bucket)}/${path}`);
    for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
    return u;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return { Authorization: `Bearer ${this.#apiKey}`, ...extra };
  }

  private fail(op: string, status: number, body: string): StorageError {
    const code = s3Code(body);
    return mapHttpStatus(status, `${op} failed with HTTP ${status}${code ? ` (${code})` : ""}`, code);
  }

  async getObject(bucket: string, key: string, opts: { versionId?: string; signal?: AbortSignal; maxBytes?: number } = {}): Promise<Uint8Array> {
    const res = await fetch(this.url(bucket, key, opts.versionId ? { versionId: opts.versionId } : undefined), {
      method: "GET",
      headers: this.headers(),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) throw this.fail("GetObject", res.status, await res.text());
    const len = Number(res.headers.get("content-length") ?? "NaN");
    if (opts.maxBytes !== undefined && Number.isFinite(len) && len > opts.maxBytes) {
      await res.body?.cancel();
      throw new StorageError("LimitExceeded", `object is ${len} bytes (limit ${opts.maxBytes})`, { provider: "archil" });
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async putObject(bucket: string, key: string, body: Uint8Array, opts: { contentType?: string; ifNoneMatchStar?: boolean; signal?: AbortSignal } = {}): Promise<{ etag?: string }> {
    const res = await fetch(this.url(bucket, key), {
      method: "PUT",
      headers: this.headers({
        "Content-Type": opts.contentType ?? "application/octet-stream",
        ...(opts.ifNoneMatchStar ? { "If-None-Match": "*" } : {}),
      }),
      body: Buffer.from(body.buffer, body.byteOffset, body.byteLength),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 412 && opts.ifNoneMatchStar) throw new StorageError("AlreadyExists", `object ${key} already exists`, { provider: "archil", status: 412 });
      throw this.fail("PutObject", res.status, text);
    }
    const etag = res.headers.get("etag");
    return etag ? { etag } : {};
  }

  async deleteObject(bucket: string, key: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
    const res = await fetch(this.url(bucket, key), { method: "DELETE", headers: this.headers(), ...(opts.signal ? { signal: opts.signal } : {}) });
    if (!res.ok && res.status !== 404) throw this.fail("DeleteObject", res.status, await res.text());
  }

  async headObject(bucket: string, key: string, opts: { versionId?: string; signal?: AbortSignal } = {}): Promise<{ size: number; etag?: string; lastModified?: string } | null> {
    const res = await fetch(this.url(bucket, key, opts.versionId ? { versionId: opts.versionId } : undefined), {
      method: "HEAD",
      headers: this.headers(),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw this.fail("HeadObject", res.status, "");
    const etag = res.headers.get("etag");
    const lm = res.headers.get("last-modified");
    return { size: Number(res.headers.get("content-length") ?? 0), ...(etag ? { etag } : {}), ...(lm ? { lastModified: new Date(lm).toISOString() } : {}) };
  }

  /** ListObjectsV2 with continuation. Minimal XML extraction (Key/Size/ETag/CommonPrefixes). */
  async listObjects(bucket: string, prefix: string, recursive: boolean, opts: { signal?: AbortSignal } = {}): Promise<{ objects: { key: string; size: number; etag?: string }[]; prefixes: string[] }> {
    const objects: { key: string; size: number; etag?: string }[] = [];
    const prefixes: string[] = [];
    const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    let token: string | undefined;
    do {
      const u = new URL(`${this.base}/${encodeURIComponent(bucket)}`);
      u.searchParams.set("list-type", "2");
      if (prefix) u.searchParams.set("prefix", prefix);
      if (!recursive) u.searchParams.set("delimiter", "/");
      if (token) u.searchParams.set("continuation-token", token);
      const res = await fetch(u, { headers: this.headers(), ...(opts.signal ? { signal: opts.signal } : {}) });
      const xml = await res.text();
      if (!res.ok) throw this.fail("ListObjectsV2", res.status, xml);
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const body = m[1] ?? "";
        const key = /<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1];
        if (key === undefined) continue;
        const etag = /<ETag>([\s\S]*?)<\/ETag>/.exec(body)?.[1]?.replace(/&quot;/g, '"');
        objects.push({ key: unxml(key), size: Number(/<Size>(\d+)<\/Size>/.exec(body)?.[1] ?? 0), ...(etag ? { etag } : {}) });
      }
      for (const m of xml.matchAll(/<CommonPrefixes>\s*<Prefix>([\s\S]*?)<\/Prefix>/g)) prefixes.push(unxml(m[1] ?? ""));
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
    } while (token);
    return { objects, prefixes };
  }
}
