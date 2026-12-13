import { z } from "zod";
import { EditStamp, Entity } from "../entity.js";
import { DEFAULT_ENVIRONMENT, DEFAULT_RULES, Environment, GameRules } from "../environment.js";
import { BranchId, SchemaVersion, WorldId } from "../ids.js";
import { RevisionNumber } from "../primitives.js";
import { DEFAULT_TERRAIN, TerrainDescriptor, TerrainEditRecord } from "../terrain.js";

/** Last writer of each environment / rules path (keyed by the dotted path that was set). */
export const DocStamps = z.record(z.string(), EditStamp);
export type DocStamps = z.infer<typeof DocStamps>;

/**
 * Authoritative world state for one branch. Treat as immutable: every engine function returns a new
 * state and shares unchanged entity objects with its input.
 */
export const WorldState = z.strictObject({
  schemaVersion: SchemaVersion,
  worldId: WorldId,
  branchId: BranchId,
  revision: RevisionNumber,
  entities: z.record(z.string(), Entity),
  environment: Environment,
  rules: GameRules,
  terrain: z.strictObject({
    descriptor: TerrainDescriptor,
    /** Ordered (by seq) region edits replayed on top of the generator output. */
    edits: z.array(TerrainEditRecord),
  }),
  stamps: z.strictObject({ environment: DocStamps, rules: DocStamps }),
});
export type WorldState = z.infer<typeof WorldState>;

export interface CreateWorldStateOptions {
  worldId: string;
  branchId?: string;
  revision?: number;
  environment?: Environment;
  rules?: GameRules;
  terrain?: TerrainDescriptor;
  entities?: readonly Entity[];
}

export function createWorldState(opts: CreateWorldStateOptions): WorldState {
  const entities: Record<string, Entity> = {};
  for (const e of opts.entities ?? []) entities[e.id] = e;
  return {
    schemaVersion: 1,
    worldId: opts.worldId,
    branchId: opts.branchId ?? "main",
    revision: opts.revision ?? 0,
    entities,
    environment: opts.environment ?? DEFAULT_ENVIRONMENT,
    rules: opts.rules ?? DEFAULT_RULES,
    terrain: { descriptor: opts.terrain ?? DEFAULT_TERRAIN, edits: [] },
    stamps: { environment: {}, rules: {} },
  };
}

export function getEntity(state: WorldState, id: string): Entity | undefined {
  return Object.prototype.hasOwnProperty.call(state.entities, id) ? state.entities[id] : undefined;
}
