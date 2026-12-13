/**
 * Minimal raw client for the parts of Archil's S3-compatible API that the `disk`
 * SDK (1.20.0) does not expose:
 *
 *  - addressing a BRANCH: bucket `{diskId}.{branch}`
 *  - reading an object AT A CHECKPOINT: `GET /{bucket}/{key}?versionId={checkpoint}`
 *
 * Source: https://docs.archil.com/protocols/s3-api ("To address a branch instead
 * of the disk's root, append the branch name to the disk ID with a `.` separator";
 * "GetObject and HeadObject accept a versionId query parameter that names a
 * checkpoint"; "The endpoint also accepts your Archil API key as
 * `Authorization: Bearer <api-key>` for disks your account owns").
 * Endpoints are the documented per-region S3 hosts (same as the SDK derives by
 * swapping `control.` for `s3.` in node_modules/disk/dist/node/index.mjs).
 *
 * Path-style addressing (`/{bucket}/{key}`) is what the SDK itself uses for
 * `/{diskId}/{key}` (see Disk._s3Request doc in archil-*.d.mts).
 *
 * The API key is held in memory only and never logged.
 */
export const S3_ENDPOINTS: Record<string, string> = {
  "aws-us-east-1": "https://s3.green.us-east-1.aws.prod.archil.com",
  "aws-us-west-2": "https://s3.green.us-west-2.aws.prod.archil.com",
  "aws-eu-west-1": "https://s3.green.eu-west-1.aws.prod.archil.com",
  "gcp-us-central1": "https://s3.blue.us-central1.gcp.prod.archil.com",
};

export class ArchilRawS3Error extends Error {
  constructor(
    readonly status: number,
    readonly op: string,
    readonly body: string,
  ) {
    super(`${op} failed with HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = "ArchilRawS3Error";
  }
}

export interface RawS3Options {
  apiKey: string;
  region: string;
  /** Override (e.g. ARCHIL_S3_BASE_URL); defaults to the documented regional endpoint. */
  baseUrl?: string;
}

export class ArchilRawS3 {
  private readonly base: string;
  private readonly apiKey: string;

  constructor(opts: RawS3Options) {
    const base = opts.baseUrl ?? S3_ENDPOINTS[opts.region];
    if (!base) throw new Error(`No documented S3 endpoint for region ${opts.region}`);
    this.base = base.replace(/\/$/, "");
    this.apiKey = opts.apiKey;
  }

  static bucket(diskId: string, branch?: string): string {
    return branch ? `${diskId}.${branch}` : diskId;
  }

  private url(bucket: string, key: string, query?: Record<string, string>): string {
    const path = key
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const u = new URL(`${this.base}/${encodeURIComponent(bucket)}/${path}`);
    for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
    return u.toString();
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}`, ...extra };
  }

  async getObject(bucket: string, key: string, opts?: { versionId?: string }): Promise<Uint8Array> {
    const res = await fetch(this.url(bucket, key, opts?.versionId ? { versionId: opts.versionId } : undefined), {
      method: "GET",
      headers: this.headers(),
    });
    const body = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) throw new ArchilRawS3Error(res.status, "GetObject", new TextDecoder().decode(body));
    return body;
  }

  async putObject(
    bucket: string,
    key: string,
    body: Uint8Array | string,
    opts?: { contentType?: string; ifNoneMatchStar?: boolean },
  ): Promise<{ etag?: string }> {
    const headers = this.headers({
      "Content-Type": opts?.contentType ?? "application/octet-stream",
      ...(opts?.ifNoneMatchStar ? { "If-None-Match": "*" } : {}),
    });
    const res = await fetch(this.url(bucket, key), {
      method: "PUT",
      headers,
      body: typeof body === "string" ? body : Buffer.from(body),
    });
    const text = await res.text();
    if (!res.ok) throw new ArchilRawS3Error(res.status, "PutObject", text);
    return { etag: res.headers.get("etag") ?? undefined };
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    const res = await fetch(this.url(bucket, key), { method: "DELETE", headers: this.headers() });
    if (!res.ok && res.status !== 404) throw new ArchilRawS3Error(res.status, "DeleteObject", await res.text());
  }

  /** ListObjectsV2, following continuation tokens. Minimal XML extraction (Key/Size/ETag/CommonPrefixes). */
  async listObjects(
    bucket: string,
    prefix: string,
    recursive: boolean,
  ): Promise<{ objects: { key: string; size: number; etag?: string }[]; prefixes: string[] }> {
    const objects: { key: string; size: number; etag?: string }[] = [];
    const prefixes: string[] = [];
    let token: string | undefined;
    const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    do {
      const u = new URL(`${this.base}/${encodeURIComponent(bucket)}`);
      u.searchParams.set("list-type", "2");
      if (prefix) u.searchParams.set("prefix", prefix);
      if (!recursive) u.searchParams.set("delimiter", "/");
      if (token) u.searchParams.set("continuation-token", token);
      const res = await fetch(u, { headers: this.headers() });
      const xml = await res.text();
      if (!res.ok) throw new ArchilRawS3Error(res.status, "ListObjectsV2", xml);
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const body = m[1] ?? "";
        const key = /<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1];
        if (key === undefined) continue;
        objects.push({
          key: unxml(key),
          size: Number(/<Size>(\d+)<\/Size>/.exec(body)?.[1] ?? 0),
          etag: /<ETag>([\s\S]*?)<\/ETag>/.exec(body)?.[1]?.replace(/&quot;/g, '"'),
        });
      }
      for (const m of xml.matchAll(/<CommonPrefixes>\s*<Prefix>([\s\S]*?)<\/Prefix>/g)) prefixes.push(unxml(m[1] ?? ""));
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      token = truncated ? /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
    } while (token);
    return { objects, prefixes };
  }

  async headObject(bucket: string, key: string, opts?: { versionId?: string }): Promise<{ size: number; etag?: string } | null> {
    const res = await fetch(this.url(bucket, key, opts?.versionId ? { versionId: opts.versionId } : undefined), {
      method: "HEAD",
      headers: this.headers(),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new ArchilRawS3Error(res.status, "HeadObject", "");
    return { size: Number(res.headers.get("content-length") ?? 0), etag: res.headers.get("etag") ?? undefined };
  }
}
