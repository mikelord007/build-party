/**
 * Bounded read-through cache for hot blobs. Entries are keyed by content hash and only ever filled
 * with bytes whose sha256 has been verified, so a cache hit is as trustworthy as a fresh read.
 * LRU by total bytes; single entries above `maxEntryBytes` are never cached.
 */
export interface BlobCacheOptions {
  /** Total budget (default 32 MiB). */
  maxBytes?: number;
  /** Largest cacheable entry (default 4 MiB). */
  maxEntryBytes?: number;
}

export class BlobCache {
  private readonly map = new Map<string, Uint8Array>();
  private bytes = 0;
  readonly maxBytes: number;
  readonly maxEntryBytes: number;
  hits = 0;
  misses = 0;

  constructor(opts: BlobCacheOptions = {}) {
    this.maxBytes = opts.maxBytes ?? 32 * 1024 * 1024;
    this.maxEntryBytes = Math.min(opts.maxEntryBytes ?? 4 * 1024 * 1024, this.maxBytes);
  }

  get(hex: string): Uint8Array | undefined {
    const v = this.map.get(hex);
    if (v) {
      this.map.delete(hex);
      this.map.set(hex, v);
      this.hits++;
      return v;
    }
    this.misses++;
    return undefined;
  }

  /** Caller guarantees `bytes` hash to `hex`. */
  set(hex: string, bytes: Uint8Array): void {
    if (bytes.byteLength > this.maxEntryBytes) return;
    const old = this.map.get(hex);
    if (old) {
      this.bytes -= old.byteLength;
      this.map.delete(hex);
    }
    this.map.set(hex, bytes);
    this.bytes += bytes.byteLength;
    for (const [k, v] of this.map) {
      if (this.bytes <= this.maxBytes) break;
      this.map.delete(k);
      this.bytes -= v.byteLength;
    }
  }

  delete(hex: string): void {
    const v = this.map.get(hex);
    if (v) {
      this.bytes -= v.byteLength;
      this.map.delete(hex);
    }
  }

  get size(): { entries: number; bytes: number } {
    return { entries: this.map.size, bytes: this.bytes };
  }
}
