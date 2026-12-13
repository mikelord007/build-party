import { z } from "zod";

/** Every persisted / top-level document carries this schema version. */
export const SCHEMA_VERSION = 1 as const;
export const SchemaVersion = z.literal(SCHEMA_VERSION);

/**
 * Id grammar: an opaque, URL- and filename-safe slug.
 * - 1..64 characters from `[A-Za-z0-9_-]`, starting with a letter or digit.
 * - Human-readable ids (`castle_01`, `island`, `main`) are valid.
 * - Ids minted by Build Party generators carry a typed prefix (see {@link ID_PREFIXES}),
 *   but the schemas never *require* a prefix: treat ids as opaque.
 */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const ID_MAX_LENGTH = 64;

export const Id = z
  .string()
  .max(ID_MAX_LENGTH)
  .regex(ID_PATTERN, "id must be 1-64 chars of [A-Za-z0-9_-], starting with a letter or digit");
export type Id = z.infer<typeof Id>;

/** Semantic aliases (same grammar; documents intent). */
export const EntityId = Id;
export type EntityId = Id;
export const OperationId = Id;
export type OperationId = Id;
export const JobId = Id;
export type JobId = Id;
export const UserId = Id;
export type UserId = Id;
export const WorldId = Id;
export type WorldId = Id;
export const BranchId = Id;
export type BranchId = Id;
export const RevisionId = Id;
export type RevisionId = Id;
export const ReleaseId = Id;
export type ReleaseId = Id;
export const InviteId = Id;
export type InviteId = Id;

/** Typed prefixes emitted by our id generators. */
export const ID_PREFIXES = {
  entity: "ent",
  operation: "op",
  job: "job",
  user: "usr",
  world: "wld",
  revision: "rev",
  release: "rel",
  invite: "inv",
} as const;
export type IdKind = keyof typeof ID_PREFIXES;
export type IdPrefix = (typeof ID_PREFIXES)[IdKind];

/** Short machine-readable names: lowercase-start camel/slug, e.g. anchor names, slot keys, tags. */
export const NAME_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export const NameKey = z.string().regex(NAME_KEY_PATTERN, "key must be 1-32 chars of [A-Za-z0-9_-], starting with a letter");
export type NameKey = z.infer<typeof NameKey>;

/** Content hash of an immutable blob: `sha256:<64 lowercase hex>`. */
export const ContentHash = z.string().regex(/^sha256:[0-9a-f]{64}$/, "content hash must be sha256:<64 lowercase hex>");
export type ContentHash = z.infer<typeof ContentHash>;

const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, lowercase

interface CryptoLike {
  getRandomValues<T extends Uint8Array>(array: T): T;
}

function randomBytes(n: number): Uint8Array {
  const c = (globalThis as { crypto?: CryptoLike }).crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new Error("globalThis.crypto.getRandomValues is unavailable");
  }
  return c.getRandomValues(new Uint8Array(n));
}

/**
 * Mint a new prefixed id, e.g. `createId("entity")` -> `ent_3k9w...` (prefix + `_` + 20 base32 chars, 100 bits).
 * Pass `randomSource` for deterministic tests / seeded generation.
 */
export function createId(kind: IdKind, randomSource?: (n: number) => Uint8Array): string {
  const bytes = (randomSource ?? randomBytes)(20);
  let out = `${ID_PREFIXES[kind]}_`;
  for (let i = 0; i < 20; i++) out += ID_ALPHABET[(bytes[i] ?? 0) & 31];
  return out;
}

export function isId(value: unknown): value is Id {
  return typeof value === "string" && ID_PATTERN.test(value);
}

/** True when `id` is a valid id carrying the prefix our generators use for `kind`. */
export function hasIdPrefix(id: string, kind: IdKind): boolean {
  return isId(id) && id.startsWith(`${ID_PREFIXES[kind]}_`);
}
