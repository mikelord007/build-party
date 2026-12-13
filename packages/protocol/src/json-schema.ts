import { z } from "zod";
import { CreateWorldRequest, JobSubmitRequest } from "./api.js";
import { AttributedProposal, Change, ClientProposal, Proposal } from "./change.js";
import { Entity, EntityContent } from "./entity.js";
import { Environment, GameRules } from "./environment.js";
import { SelectionContext } from "./jobs.js";
import { AppliedOperation, ConflictReport } from "./operation.js";
import { TerrainDescriptor, TerrainEdit } from "./terrain.js";

/**
 * JSON Schema (draft 2020-12) for any protocol schema, via Zod's native exporter. `io: "input"`
 * describes what a producer may send (defaults optional), which is what agent tool definitions need.
 * Refinements (unit quaternions, whitelisted paths, ...) are not expressible in JSON Schema and are
 * enforced only by the Zod schemas.
 */
export function toJsonSchema(schema: z.ZodType, io: "input" | "output" = "input"): Record<string, unknown> {
  return z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;
}

/** Schemas most often needed as JSON Schema (agent tools, docs, non-TS consumers). */
export const JSON_SCHEMA_SOURCES = {
  Proposal,
  ClientProposal,
  AttributedProposal,
  Change,
  Entity,
  EntityContent,
  Environment,
  GameRules,
  TerrainDescriptor,
  TerrainEdit,
  SelectionContext,
  AppliedOperation,
  ConflictReport,
  CreateWorldRequest,
  JobSubmitRequest,
} as const;

/** Generate JSON Schemas for {@link JSON_SCHEMA_SOURCES}. */
export function protocolJsonSchemas(): Record<keyof typeof JSON_SCHEMA_SOURCES, Record<string, unknown>> {
  const out = {} as Record<keyof typeof JSON_SCHEMA_SOURCES, Record<string, unknown>>;
  for (const [name, schema] of Object.entries(JSON_SCHEMA_SOURCES)) {
    out[name as keyof typeof JSON_SCHEMA_SOURCES] = toJsonSchema(schema);
  }
  return out;
}
