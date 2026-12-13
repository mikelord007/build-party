import { z } from "zod";
import { Vec3 } from "./primitives.js";

const PosInt = z.number().int().min(1);

export const Limits = z.strictObject({
  maxEntitiesPerWorld: PosInt,
  maxTrianglesPerAsset: PosInt,
  maxTrianglesPerScene: PosInt,
  /** Max texture edge in pixels. */
  maxTextureSize: PosInt,
  maxInstancesPerBatch: PosInt,
  maxChangesPerProposal: PosInt,
  /** Max UTF-8 bytes of a proposal's canonical JSON. */
  maxProposalBytes: PosInt,
  /** Default max encoded bytes for room messages without a specific limit. */
  maxMessageBytes: PosInt,
  /** Max concurrently active (non-terminal) jobs per user. */
  maxJobsPerUser: PosInt,
  maxJobsPerWorld: PosInt,
  maxHierarchyDepth: PosInt,
  maxPromptChars: PosInt,
  /** World-space box every entity's world bounds must stay inside. */
  worldExtent: z.strictObject({ min: Vec3, max: Vec3 }),
});
export type Limits = z.infer<typeof Limits>;

export const DEFAULT_LIMITS: Limits = {
  maxEntitiesPerWorld: 5000,
  maxTrianglesPerAsset: 20_000,
  maxTrianglesPerScene: 1_500_000,
  maxTextureSize: 1024,
  maxInstancesPerBatch: 2048,
  maxChangesPerProposal: 256,
  maxProposalBytes: 256 * 1024,
  maxMessageBytes: 16 * 1024,
  maxJobsPerUser: 2,
  maxJobsPerWorld: 8,
  maxHierarchyDepth: 24,
  maxPromptChars: 2000,
  worldExtent: { min: [-1024, -256, -1024], max: [1024, 512, 1024] },
};

/** Deep-partial override accepted by {@link resolveLimits}. */
export const LimitsOverride = Limits.partial();
export type LimitsOverride = z.infer<typeof LimitsOverride>;

/** Merge validated overrides onto {@link DEFAULT_LIMITS} (or `base`). Throws a ZodError on bad input. */
export function resolveLimits(overrides: unknown, base: Limits = DEFAULT_LIMITS): Limits {
  const parsed = LimitsOverride.parse(overrides ?? {});
  return Limits.parse({ ...base, ...parsed });
}

/** `maxEntitiesPerWorld` -> `MAX_ENTITIES_PER_WORLD`. */
function envName(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

/**
 * Read limit overrides from an env-like map. Each numeric limit `fooBar` is read from
 * `${prefix}FOO_BAR` (default prefix `BUILDPARTY_LIMIT_`); `worldExtent` from
 * `${prefix}WORLD_EXTENT` as JSON. Unset keys keep defaults; malformed values throw.
 */
export function limitsFromEnv(env: Readonly<Record<string, string | undefined>>, prefix = "BUILDPARTY_LIMIT_"): Limits {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    const raw = env[prefix + envName(key)];
    if (raw === undefined || raw === "") continue;
    out[key] = key === "worldExtent" ? (JSON.parse(raw) as unknown) : Number(raw);
  }
  return resolveLimits(out);
}
