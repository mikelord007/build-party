import { z } from "zod";
import {
  Anchor,
  type BehaviourInstance,
  Anchors,
  Assets,
  COLOUR_SLOTS,
  Collision,
  CollisionShape,
  ENTITY_FIELD_GROUP,
  Emissive,
  EntityName,
  EntityType,
  FIELD_GROUPS,
  type FieldGroup,
  InstancingRef,
  Material,
  ParamValue,
  Params,
  PrefabRef,
  Tag,
} from "./entity.js";
import { Environment, GameRules } from "./environment.js";
import { ContentHash, Id, NAME_KEY_PATTERN } from "./ids.js";
import { AABB, Colour, Quat, Scale, Transform, Unit, Vec3 } from "./primitives.js";

/** Dotted field path grammar: up to 5 segments of `[A-Za-z][A-Za-z0-9_-]*`, max 128 chars. */
export const FIELD_PATH_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z][A-Za-z0-9_-]*){0,4}$/;
export const FieldPath = z.string().max(128).regex(FIELD_PATH_PATTERN, "field must be a dotted path");
export type FieldPath = z.infer<typeof FieldPath>;

export interface SettablePath {
  /** Field group the path belongs to (entity paths only). */
  readonly group: FieldGroup;
  /** Schema the new value must satisfy (null handled via `removable`). */
  readonly schema: z.ZodType;
  /** `null` is accepted as "remove this optional member". */
  readonly removable: boolean;
}

const UniqueTags = z
  .array(Tag)
  .max(16)
  .refine((t) => new Set(t).size === t.length, { message: "duplicate tag" });

const ENTITY_PATHS: Readonly<Record<string, SettablePath>> = {
  name: { group: "meta", schema: EntityName, removable: false },
  type: { group: "meta", schema: EntityType, removable: false },
  group: { group: "meta", schema: Id.nullable(), removable: false },
  tags: { group: "meta", schema: UniqueTags, removable: false },
  pending: { group: "meta", schema: z.boolean(), removable: true },
  transform: { group: "transform", schema: Transform, removable: false },
  "transform.position": { group: "transform", schema: Vec3, removable: false },
  "transform.rotation": { group: "transform", schema: Quat, removable: false },
  "transform.scale": { group: "transform", schema: Scale, removable: false },
  bounds: { group: "geometry", schema: AABB, removable: false },
  assets: { group: "geometry", schema: Assets, removable: false },
  "assets.model": { group: "geometry", schema: ContentHash, removable: true },
  "assets.recipe": { group: "geometry", schema: ContentHash, removable: true },
  "assets.prefab": { group: "geometry", schema: PrefabRef, removable: true },
  "assets.instancing": { group: "geometry", schema: InstancingRef, removable: true },
  material: { group: "material", schema: Material, removable: false },
  "material.baseColour": { group: "material", schema: Colour, removable: false },
  "material.roughness": { group: "material", schema: Unit, removable: false },
  "material.metalness": { group: "material", schema: Unit, removable: false },
  "material.opacity": { group: "material", schema: Unit, removable: false },
  "material.emissive": { group: "material", schema: Emissive, removable: true },
  ...Object.fromEntries(COLOUR_SLOTS.map((s) => [`material.${s}`, { group: "material", schema: Colour, removable: true }])),
  collision: { group: "collision", schema: Collision, removable: false },
  "collision.shape": { group: "collision", schema: CollisionShape, removable: false },
  "collision.mode": { group: "collision", schema: Collision.shape.mode, removable: false },
  "collision.friction": { group: "collision", schema: Collision.shape.friction, removable: false },
  "collision.kinematic": { group: "collision", schema: z.boolean(), removable: true },
  anchors: { group: "anchors", schema: Anchors, removable: false },
};

/**
 * Dynamic entity path families: `anchors.<name>`, `assets.prefab.params.<key>` and, for behaviour
 * instances (addressed by instance key, not array index), `behaviours.<key>.enabled`,
 * `behaviours.<key>.params` and `behaviours.<key>.params.<param>`.
 */
const ANCHOR_PATH = /^anchors\.([A-Za-z][A-Za-z0-9_-]{0,31})$/;
const PREFAB_PARAM_PATH = /^assets\.prefab\.params\.([A-Za-z][A-Za-z0-9_-]{0,31})$/;
const BEHAVIOUR_PATH = /^behaviours\.([A-Za-z][A-Za-z0-9_-]{0,31})\.(enabled|params)(?:\.([A-Za-z][A-Za-z0-9_-]{0,31}))?$/;

/** Parse a behaviour-instance path (`behaviours.<key>.enabled|params[.<param>]`); null otherwise. */
export function parseBehaviourPath(path: string): { key: string; member: "enabled" | "params"; param: string | null } | null {
  const m = BEHAVIOUR_PATH.exec(path);
  if (!m) return null;
  const member = m[2] as "enabled" | "params";
  if (member === "enabled" && m[3] !== undefined) return null;
  return { key: m[1] as string, member, param: m[3] ?? null };
}

/**
 * Whitelist lookup for entity `set` paths. Returns null when the path is not settable
 * (e.g. `id`, `parent` (use `move`), `behaviours` (use attach/detach), bookkeeping fields).
 */
export function resolveEntityPath(path: string): SettablePath | null {
  // Own keys only: `toString`, `constructor`, `hasOwnProperty`... are inherited, not settable paths.
  const fixed = Object.prototype.hasOwnProperty.call(ENTITY_PATHS, path) ? ENTITY_PATHS[path] : undefined;
  if (fixed) return fixed;
  if (ANCHOR_PATH.test(path)) return { group: "anchors", schema: Anchor, removable: true };
  if (PREFAB_PARAM_PATH.test(path)) return { group: "geometry", schema: ParamValue, removable: true };
  const b = parseBehaviourPath(path);
  if (b) {
    if (b.member === "enabled") return { group: "behaviours", schema: z.boolean(), removable: false };
    if (b.param === null) return { group: "behaviours", schema: Params, removable: false };
    return { group: "behaviours", schema: ParamValue, removable: true };
  }
  return null;
}

/**
 * Read an entity field by settable path. Like {@link getPath}, but behaviour paths address the
 * instance by key (`behaviours.spin.params.speed`).
 */
export function getEntityPath(entity: unknown, path: string): unknown {
  const b = parseBehaviourPath(path);
  if (!b) return getPath(entity, path);
  const list = (entity as { behaviours?: unknown } | null)?.behaviours;
  if (!Array.isArray(list)) return undefined;
  const inst = (list as BehaviourInstance[]).find((x) => x.key === b.key);
  if (!inst) return undefined;
  if (b.member === "enabled") return inst.enabled;
  return b.param === null ? inst.params : getPath(inst.params, b.param);
}

/**
 * Immutable write of an entity field by settable path ({@link setPath} semantics; `undefined`
 * deletes). Behaviour paths address the instance by key; a missing instance throws.
 */
export function setEntityPath<T>(entity: T, path: string, value: unknown): T {
  const b = parseBehaviourPath(path);
  if (!b) return setPath(entity, path, value);
  const list = (entity as { behaviours?: unknown }).behaviours;
  if (!Array.isArray(list)) throw new Error(`cannot write ${path}: entity has no behaviours`);
  const idx = (list as BehaviourInstance[]).findIndex((x) => x.key === b.key);
  if (idx < 0) throw new Error(`cannot write ${path}: no behaviour instance "${b.key}"`);
  const inst = list[idx] as BehaviourInstance;
  let next: BehaviourInstance;
  if (b.member === "enabled") next = { ...inst, enabled: value as boolean };
  else if (b.param === null) next = { ...inst, params: value as BehaviourInstance["params"] };
  else {
    const params = { ...inst.params } as Record<string, unknown>;
    if (value === undefined) delete params[b.param];
    else params[b.param] = value;
    if (Object.keys(params).length > 32) throw new Error(`cannot write ${path}: at most 32 parameters`);
    next = { ...inst, params: params as BehaviourInstance["params"] };
  }
  const copy = [...(list as BehaviourInstance[])];
  copy[idx] = next;
  return { ...(entity as object), behaviours: copy } as T;
}

/** All fixed entity paths (dynamic families documented in {@link resolveEntityPath}). */
export const SETTABLE_ENTITY_PATHS: readonly string[] = Object.freeze(Object.keys(ENTITY_PATHS));

/**
 * Field group a `reads[].field` refers to. Accepts a field-group name (`material`), any entity path
 * (`material.wallColour`, `transform.position`, `parent`) or, as shorthand, a bare anchor name
 * (`entrance` == `anchors.entrance`). Returns null for bookkeeping fields such as `id`.
 */
export function fieldGroupOf(field: string): FieldGroup | null {
  const head = field.split(".")[0] ?? "";
  if ((FIELD_GROUPS as readonly string[]).includes(head)) return head as FieldGroup;
  const mapped = Object.prototype.hasOwnProperty.call(ENTITY_FIELD_GROUP, head) ? (ENTITY_FIELD_GROUP as Record<string, FieldGroup | undefined>)[head] : undefined;
  if (mapped) return mapped;
  if (["id", "author", "createdAt", "updatedAt", "version", "fieldVersions", "lastEdits"].includes(head)) return null;
  if (!field.includes(".") && NAME_KEY_PATTERN.test(field)) return "anchors";
  return null;
}

/** Normalise a read field to the path it denotes (`entrance` -> `anchors.entrance`). */
export function normaliseReadField(field: string): string {
  const head = field.split(".")[0] ?? "";
  const known =
    (FIELD_GROUPS as readonly string[]).includes(head) || Object.prototype.hasOwnProperty.call(ENTITY_FIELD_GROUP, head);
  return known ? field : `anchors.${field}`;
}

export interface DocPath {
  readonly schema: z.ZodType;
}

function docPaths(shape: Record<string, z.ZodType>, depth: number, prefix = ""): Record<string, DocPath> {
  const out: Record<string, DocPath> = {};
  for (const [key, schema] of Object.entries(shape)) {
    if (key === "schemaVersion") continue;
    const path = prefix ? `${prefix}.${key}` : key;
    out[path] = { schema };
    if (depth > 1 && schema instanceof z.ZodObject) {
      Object.assign(out, docPaths(schema.shape as Record<string, z.ZodType>, depth - 1, path));
    }
  }
  return out;
}

/** Settable `env.set` paths: every environment member and its direct sub-members (e.g. `fog`, `fog.colour`). */
export const ENVIRONMENT_PATHS: Readonly<Record<string, DocPath>> = Object.freeze(
  docPaths(Environment.shape as unknown as Record<string, z.ZodType>, 2),
);
/**
 * Settable `rules.set` paths: every rules member and its direct sub-members (e.g. `scoring.perCollectible`).
 * Additionally `flightGrants.<userId>` (boolean, or null to remove) grants/revokes flight for one player.
 */
export const RULES_PATHS: Readonly<Record<string, DocPath>> = Object.freeze(
  docPaths(GameRules.shape as unknown as Record<string, z.ZodType>, 2),
);

/** `rules.set` path that grants / revokes flight for one player: `flightGrants.<userId>`. */
export const FLIGHT_GRANT_PATH = /^flightGrants\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;

/**
 * Settable `env.set` / `rules.set` path lookup: the fixed paths plus the dynamic
 * `flightGrants.<userId>` rules family (boolean, `null` removes). Null when not settable.
 */
export function resolveDocPath(doc: "environment" | "rules", field: string): DocPath | null {
  const paths = doc === "environment" ? ENVIRONMENT_PATHS : RULES_PATHS;
  const p = Object.prototype.hasOwnProperty.call(paths, field) ? paths[field] : undefined;
  if (p) return p;
  if (doc === "rules" && FLIGHT_GRANT_PATH.test(field)) return { schema: z.boolean().nullable() };
  return null;
}

/** Read the value at a dotted path; `undefined` when any segment is missing. */
export function getPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const seg of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * Immutable write at a dotted path (structural sharing: only objects on the path are copied).
 * `value === undefined` deletes the member. Throws if an intermediate segment is missing or not an object.
 */
export function setPath<T>(root: T, path: string, value: unknown): T {
  const segs = path.split(".");
  const write = (node: unknown, i: number): unknown => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      throw new Error(`cannot write ${path}: segment ${segs.slice(0, i).join(".") || "<root>"} is not an object`);
    }
    const seg = segs[i] as string;
    const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) };
    if (i === segs.length - 1) {
      if (value === undefined) delete copy[seg];
      else copy[seg] = value;
    } else {
      if (!Object.prototype.hasOwnProperty.call(copy, seg)) {
        throw new Error(`cannot write ${path}: missing ${segs.slice(0, i + 1).join(".")}`);
      }
      copy[seg] = write(copy[seg], i + 1);
    }
    return copy;
  };
  return write(root, 0) as T;
}
