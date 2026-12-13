/**
 * @buildparty/archil — server-side storage and sandbox layer. NODE ONLY.
 * The package exports only a `node` condition (no `browser`/`default`), so browser bundles fail to
 * resolve it; this runtime guard catches anything that slips through (credentials live here).
 */
const g = globalThis as { window?: unknown; document?: unknown; process?: { versions?: { node?: string } } };
if (typeof g.window !== "undefined" || typeof g.document !== "undefined" || !g.process?.versions?.node) {
  throw new Error("@buildparty/archil is server-only and must never be imported by a browser bundle");
}

export * from "./core/errors.js";
export * from "./core/types.js";
export { createOperationLog, recordOperations, sanitizeId, DEFAULT_RETRY, type RetryPolicy } from "./core/ops.js";
export { normalizeKey, normalizeGuestPath, assertName, NAME_RE } from "./core/paths.js";
export { quoteArg, quoteArgv, validateEnv, assertNoSecrets, SECRET_ENV_RE } from "./core/shell.js";
export { contentHash, sha256Hex, hashHex, type ContentHash } from "./core/hash.js";

export { LocalStorageProvider, type LocalStorageOptions } from "./local/local-storage.js";
export { LocalSandboxProvider, type LocalSandboxOptions } from "./local/local-sandbox.js";

export { ArchilStorageProvider, archilOptionsFromEnv, ARCHIL_AWS_REGIONS, type ArchilStorageOptions } from "./archil/archil-storage.js";
export { ArchilSandboxProvider, DEFAULT_SANDBOX_IMAGE, classifyDownloadError, type ArchilSandboxOptions } from "./archil/archil-sandbox.js";
export { ArchilCliCheckpointer, CHECKPOINT_CHAIN_SCRIPT, defaultKeepWarmMs, markerSteps, type ArchilCheckpointerOptions } from "./archil/checkpointer.js";

export * from "./world-disk/blob-kinds.js";
export { BlobCache, type BlobCacheOptions } from "./world-disk/cache.js";
export * from "./world-disk/world-disk.js";

export * from "./handoff/job-output.js";
