import { CanonicalJsonError, canonicalJson, jsonEqual, utf8ByteLength } from "../canonical.js";
import {
  type Actor,
  type AddEntityChange,
  type AddPrefabChange,
  type AttributedProposal,
  type Change,
  type Proposal,
  isAddEntityChange,
  isSpatialRead,
} from "../change.js";
import {
  type Anchors,
  type Assets,
  type BehaviourInstance,
  type Collision,
  type EditStamp,
  type Entity,
  EntityContent,
  type EntityType,
  FIELD_GROUPS,
  type FieldGroup,
  type FieldStamps,
  type FieldVersions,
  type Material,
  type Params,
  DEFAULT_COLLISION,
  DEFAULT_MATERIAL,
} from "../entity.js";
import { type Limits, DEFAULT_LIMITS } from "../limits.js";
import {
  type TransformLike,
  QUAT_IDENTITY,
  TRANSFORM_IDENTITY,
  aabbContainsAABB,
  aabbIntersects,
  composeTransforms,
  inverseTransformPoint,
  quatConjugate,
  quatMultiply,
  quatNormalize,
} from "../math.js";
import type { AppliedOperation, ChangeAssessment, ChangeRecord, ConflictReport, ReadAssessment, ValidationError } from "../operation.js";
import { ENVIRONMENT_PATHS, FLIGHT_GRANT_PATH, RULES_PATHS, fieldGroupOf, getEntityPath, getPath, resolveEntityPath, setEntityPath, setPath } from "../paths.js";
import type { AABB, Transform } from "../primitives.js";
import { type TerrainEditRecord, terrainRegionBounds } from "../terrain.js";
import { ancestorsOf, worldBounds, worldTransform } from "./query.js";
import type { WorldState } from "./state.js";

// ---------------------------------------------------------------------------------------------
// Prefabs
// ---------------------------------------------------------------------------------------------

/** Content of one prefab part (everything but identity, parent and placement). */
export interface PrefabPartTemplate {
  type: EntityType;
  name: string;
  bounds: AABB;
  material: Material;
  assets: Assets;
  collision: Collision;
  anchors: Anchors;
  tags: string[];
  behaviours: BehaviourInstance[];
  /** Ghost preview part (see `Entity.pending`). */
  pending?: boolean;
}

/**
 * A child part of a prefab tree. Its entity id is deterministic: {@link prefabChildId}(rootId, key).
 * `transform` is local to the parent part (the root when `parentKey` is null).
 */
export interface PrefabChildTemplate extends PrefabPartTemplate {
  /** Part key, unique within the prefab: 1-48 chars of [A-Za-z0-9_-]. */
  key: string;
  /** Parent part key; null = the prefab root. Parents must be listed before their children. */
  parentKey: string | null;
  transform: Transform;
}

/**
 * What a prefab expands to: the root part plus an optional tree of child parts. `applyProposal`
 * adds the whole tree atomically (every entity gets its own `add` record, root first, parents before
 * children), so undo removes all of it and conflicts see every part.
 */
export interface PrefabTemplate extends PrefabPartTemplate {
  children?: PrefabChildTemplate[];
}

/** Context passed to a {@link PrefabResolver}: the id the root entity will get. */
export interface PrefabResolveContext {
  rootId: string;
}

/** Server-provided prefab registry lookup. Return null for unknown prefabs. */
export type PrefabResolver = (prefab: string, params: Params, context?: PrefabResolveContext) => PrefabTemplate | null;

const PART_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Deterministic entity id of a prefab child part: `<rootId>-<key>`, or, when that exceeds 64 chars,
 * a truncated root id plus a 6-hex hash of the full root id (`<root…>-<hash>-<key>`).
 */
export function prefabChildId(rootId: string, key: string): string {
  const s = `${rootId}-${key}`;
  if (s.length <= 64) return s;
  const h = fnv1a(rootId).toString(16).padStart(8, "0").slice(0, 6);
  const keep = Math.max(1, 64 - key.length - 8);
  return `${rootId.slice(0, keep)}-${h}-${key}`.slice(0, 64);
}

/** Fallback used when no resolver is supplied: a 1 m marker prop referencing the prefab id. */
export function defaultPrefabTemplate(prefab: string, params: Params): PrefabTemplate {
  return {
    type: "prop",
    name: prefab,
    bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
    material: DEFAULT_MATERIAL,
    assets: { prefab: { id: prefab, params } },
    collision: DEFAULT_COLLISION,
    anchors: {},
    tags: [],
    behaviours: [],
  };
}

export interface EngineOptions {
  limits?: Limits;
  prefabs?: PrefabResolver;
  /**
   * Look up an entity that no longer exists (e.g. from the operation log) so conflict reports can
   * offer retarget candidates of the same name/type near its last position.
   */
  lookupDeleted?: (id: string) => Entity | undefined;
  /** Timestamp to record on the applied operation (the engine itself is clock-free). */
  timestamp?: number;
}

// ---------------------------------------------------------------------------------------------
// Execution core (shared by validate / detect / apply)
// ---------------------------------------------------------------------------------------------

interface Ctx {
  readonly base: WorldState;
  readonly proposal: Proposal;
  readonly actor: Actor;
  readonly stamp: EditStamp;
  readonly revision: number;
  readonly compensating: boolean;
  readonly prefabs: PrefabResolver;
  entities: Record<string, Entity>;
  environment: WorldState["environment"];
  rules: WorldState["rules"];
  edits: TerrainEditRecord[];
  envStamps: Record<string, EditStamp>;
  rulesStamps: Record<string, EditStamp>;
  /** id -> groups already bumped in this operation. */
  touched: Map<string, Set<FieldGroup>>;
  created: Set<string>;
  moved: Set<string>;
  records: ChangeRecord[];
  errors: ValidationError[];
}

type Hook = (index: number, change: Change, ctx: Ctx) => void;

const VALIDATOR_ACTOR: Actor = { userId: "validator", role: "owner", via: "manual" };

function has<T extends object>(rec: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(rec, key);
}

function draftView(ctx: Ctx): WorldState {
  return { ...ctx.base, entities: ctx.entities };
}

function makeStamp(actor: Actor, operationId: string, revision: number): EditStamp {
  return actor.jobId !== undefined
    ? { revision, operationId, userId: actor.userId, via: actor.via, jobId: actor.jobId }
    : { revision, operationId, userId: actor.userId, via: actor.via };
}

function allGroups<T>(value: T): { [K in FieldGroup]: T } {
  return Object.fromEntries(FIELD_GROUPS.map((g) => [g, value])) as { [K in FieldGroup]: T };
}

/** Bump version bookkeeping the first time an operation touches (entity, group). */
function touch(ctx: Ctx, id: string, group: FieldGroup): void {
  if (ctx.created.has(id)) return;
  const e = ctx.entities[id];
  if (!e) return;
  let groups = ctx.touched.get(id);
  const firstTouch = !groups;
  if (!groups) {
    groups = new Set();
    ctx.touched.set(id, groups);
  }
  if (groups.has(group)) return;
  groups.add(group);
  const fieldVersions: FieldVersions = { ...e.fieldVersions, [group]: e.fieldVersions[group] + 1 };
  const lastEdits: FieldStamps = { ...e.lastEdits, [group]: ctx.stamp };
  ctx.entities[id] = {
    ...e,
    version: firstTouch ? e.version + 1 : e.version,
    updatedAt: ctx.revision,
    fieldVersions,
    lastEdits,
  };
}

function entityContentOf(e: Entity): EntityContent {
  return {
    id: e.id,
    parent: e.parent,
    group: e.group,
    type: e.type,
    name: e.name,
    transform: e.transform,
    bounds: e.bounds,
    tags: e.tags,
    material: e.material,
    assets: e.assets,
    collision: e.collision,
    behaviours: e.behaviours,
    anchors: e.anchors,
    ...(e.pending !== undefined ? { pending: e.pending } : {}),
  };
}
export { entityContentOf };

function createEntity(ctx: Ctx, content: EntityContent, restore: AddEntityChange["restore"]): Entity {
  const useRestore = ctx.compensating && restore !== undefined;
  const version = useRestore ? restore.version + 1 : 1;
  const author =
    useRestore
      ? restore.author
      : ctx.actor.jobId !== undefined
        ? { userId: ctx.actor.userId, via: ctx.actor.via, jobId: ctx.actor.jobId }
        : { userId: ctx.actor.userId, via: ctx.actor.via };
  return {
    ...content,
    author,
    createdAt: useRestore ? restore.createdAt : ctx.revision,
    updatedAt: ctx.revision,
    version,
    fieldVersions: allGroups(version),
    lastEdits: allGroups(ctx.stamp),
  };
}

function wouldCycle(ctx: Ctx, id: string, newParent: string): boolean {
  let cur: string | null = newParent;
  const seen = new Set<string>();
  while (cur !== null) {
    if (cur === id) return true;
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = ctx.entities[cur]?.parent ?? null;
  }
  return false;
}

function directChildren(ctx: Ctx, id: string): string[] {
  return Object.keys(ctx.entities)
    .filter((k) => ctx.entities[k]?.parent === id)
    .sort();
}

function subtree(ctx: Ctx, id: string): string[] {
  const out = [id];
  for (let i = 0; i < out.length; i++) out.push(...directChildren(ctx, out[i] as string));
  return out;
}

function addEntity(ctx: Ctx, i: number, content: EntityContent, restore: AddEntityChange["restore"]): void {
  if (has(ctx.entities, content.id)) {
    ctx.errors.push({ code: "duplicateId", changeIndex: i, id: content.id });
    return;
  }
  if (content.parent !== null && !has(ctx.entities, content.parent)) {
    ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "parent", ref: content.parent });
    return;
  }
  const entity = createEntity(ctx, content, restore);
  ctx.entities[entity.id] = entity;
  ctx.created.add(entity.id);
  ctx.records.push({ op: "add", entity });
}

function expandPrefab(ctx: Ctx, i: number, c: AddPrefabChange): EntityContent[] | null {
  const parent = c.parent === null ? undefined : ctx.entities[c.parent];
  if (c.parent !== null && !parent) {
    ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "parent", ref: c.parent });
    return null;
  }
  let base: TransformLike = TRANSFORM_IDENTITY;
  if (c.anchor !== undefined) {
    const a = parent && has(parent.anchors, c.anchor) ? parent.anchors[c.anchor] : undefined;
    if (!a) {
      ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "anchor", ref: `${c.parent ?? ""}#${c.anchor}` });
      return null;
    }
    base = { position: a.position, rotation: a.rotation ?? QUAT_IDENTITY, scale: [1, 1, 1] };
  }
  const t = c.offset ? composeTransforms(base, c.offset) : base;
  const params = c.params ?? {};
  const tpl = ctx.prefabs(c.prefab, params, { rootId: c.id });
  if (!tpl) {
    ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "prefab", ref: c.prefab });
    return null;
  }
  const group = parent?.group ?? null;
  const invalid = (message: string): null => {
    ctx.errors.push({ code: "typeMismatch", changeIndex: i, field: "prefab", message });
    return null;
  };
  const root = EntityContent.safeParse({
    id: c.id,
    parent: c.parent,
    group,
    type: tpl.type,
    name: c.name ?? tpl.name,
    transform: { position: [...t.position], rotation: [...t.rotation], scale: [...t.scale] },
    bounds: tpl.bounds,
    tags: c.tags ?? tpl.tags,
    material: tpl.material,
    assets: { ...tpl.assets, prefab: { id: c.prefab, params } },
    collision: tpl.collision,
    behaviours: tpl.behaviours,
    anchors: tpl.anchors,
    ...(tpl.pending !== undefined ? { pending: tpl.pending } : {}),
  });
  if (!root.success) return invalid(root.error.issues[0]?.message ?? "invalid prefab expansion");
  const out: EntityContent[] = [root.data];
  const keyToId = new Map<string, string>();
  for (const child of tpl.children ?? []) {
    if (!PART_KEY.test(child.key) || keyToId.has(child.key)) return invalid(`invalid or duplicate prefab part key "${child.key}"`);
    const parentId = child.parentKey === null ? c.id : keyToId.get(child.parentKey);
    if (parentId === undefined) return invalid(`prefab part "${child.key}" lists unknown parent part "${child.parentKey}" (parents must come first)`);
    const id = prefabChildId(c.id, child.key);
    keyToId.set(child.key, id);
    const parsed = EntityContent.safeParse({
      id,
      parent: parentId,
      group,
      type: child.type,
      name: child.name,
      transform: child.transform,
      bounds: child.bounds,
      tags: child.tags,
      material: child.material,
      assets: child.assets,
      collision: child.collision,
      behaviours: child.behaviours,
      anchors: child.anchors,
      ...(child.pending !== undefined ? { pending: child.pending } : {}),
    });
    if (!parsed.success) return invalid(`prefab part "${child.key}": ${parsed.error.issues[0]?.message ?? "invalid"}`);
    out.push(parsed.data);
  }
  return out;
}

function setDocPath(
  ctx: Ctx,
  i: number,
  which: "environment" | "rules",
  field: string,
  value: unknown,
): void {
  if (which === "rules") {
    const grant = FLIGHT_GRANT_PATH.exec(field);
    if (grant) {
      if (value !== null && typeof value !== "boolean") {
        ctx.errors.push({ code: "typeMismatch", changeIndex: i, field, message: "flight grant must be a boolean (or null to remove)" });
        return;
      }
      const userId = grant[1] as string;
      const grants: Record<string, boolean> = { ...(ctx.rules.flightGrants ?? {}) };
      const before = has(grants, userId) ? grants[userId] : null;
      if (value === null) delete grants[userId];
      else grants[userId] = value;
      if (Object.keys(grants).length > 256) {
        ctx.errors.push({ code: "typeMismatch", changeIndex: i, field, message: "at most 256 flight grants" });
        return;
      }
      const rules: WorldState["rules"] = { ...ctx.rules, flightGrants: grants };
      if (Object.keys(grants).length === 0) delete rules.flightGrants;
      ctx.rules = rules;
      ctx.rulesStamps = { ...ctx.rulesStamps, [field]: ctx.stamp };
      ctx.records.push({ op: "rules.set", field, before: json(before), after: json(value) });
      return;
    }
  }
  const paths = which === "environment" ? ENVIRONMENT_PATHS : RULES_PATHS;
  const p = Object.prototype.hasOwnProperty.call(paths, field) ? paths[field] : undefined;
  if (!p) {
    ctx.errors.push({ code: "pathNotSettable", changeIndex: i, field });
    return;
  }
  const parsed = p.schema.safeParse(value);
  if (!parsed.success) {
    ctx.errors.push({ code: "typeMismatch", changeIndex: i, field, message: parsed.error.issues[0]?.message ?? "type mismatch" });
    return;
  }
  const doc = which === "environment" ? ctx.environment : ctx.rules;
  const before = getPath(doc, field) ?? null;
  const next = setPath(doc, field, parsed.data);
  if (which === "environment") {
    ctx.environment = next as WorldState["environment"];
    ctx.envStamps = { ...ctx.envStamps, [field]: ctx.stamp };
    ctx.records.push({ op: "env.set", field, before: json(before), after: json(parsed.data) });
  } else {
    ctx.rules = next as WorldState["rules"];
    ctx.rulesStamps = { ...ctx.rulesStamps, [field]: ctx.stamp };
    ctx.records.push({ op: "rules.set", field, before: json(before), after: json(parsed.data) });
  }
}

function runChange(ctx: Ctx, i: number, c: Change): void {
  switch (c.op) {
    case "add": {
      if (isAddEntityChange(c)) addEntity(ctx, i, c.entity, c.restore);
      else {
        const contents = expandPrefab(ctx, i, c);
        for (const content of contents ?? []) addEntity(ctx, i, content, undefined);
      }
      return;
    }
    case "set": {
      const e = ctx.entities[c.id];
      if (!e) {
        ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "entity", ref: c.id });
        return;
      }
      const p = resolveEntityPath(c.field);
      if (!p) {
        ctx.errors.push({ code: "pathNotSettable", changeIndex: i, field: c.field });
        return;
      }
      let next: unknown;
      if (c.value === null && p.removable) next = undefined;
      else {
        const parsed = p.schema.safeParse(c.value);
        if (!parsed.success) {
          ctx.errors.push({ code: "typeMismatch", changeIndex: i, field: c.field, message: parsed.error.issues[0]?.message ?? "type mismatch" });
          return;
        }
        next = parsed.data;
      }
      const before = getEntityPath(e, c.field);
      let updated: Entity;
      try {
        updated = setEntityPath(e, c.field, next);
      } catch (err) {
        ctx.errors.push({ code: "typeMismatch", changeIndex: i, field: c.field, message: (err as Error).message });
        return;
      }
      ctx.entities[c.id] = updated;
      touch(ctx, c.id, p.group);
      ctx.records.push({
        op: "set",
        id: c.id,
        field: c.field,
        group: p.group,
        before: json(before),
        after: json(next),
      });
      return;
    }
    case "delete": {
      if (!ctx.entities[c.id]) {
        ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "entity", ref: c.id });
        return;
      }
      const children = directChildren(ctx, c.id);
      if (children.length > 0 && c.cascade !== true) {
        ctx.errors.push({ code: "hasChildren", changeIndex: i, id: c.id, children });
        return;
      }
      const ids = subtree(ctx, c.id);
      const removed = ids.map((id) => ctx.entities[id] as Entity);
      for (const id of ids) {
        delete ctx.entities[id];
        ctx.created.delete(id);
      }
      ctx.records.push({ op: "delete", entities: removed });
      return;
    }
    case "move": {
      const e = ctx.entities[c.id];
      if (!e) {
        ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "entity", ref: c.id });
        return;
      }
      const parent = c.parent === undefined ? e.parent : c.parent;
      if (parent !== null) {
        if (!ctx.entities[parent]) {
          ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "parent", ref: parent });
          return;
        }
        if (wouldCycle(ctx, c.id, parent)) {
          ctx.errors.push({ code: "parentCycle", changeIndex: i, id: c.id, parent });
          return;
        }
      }
      let transform: Transform = c.transform ?? e.transform;
      if (!c.transform && c.keepWorldTransform === true && parent !== e.parent) {
        transform = rebaseLocal(draftView(ctx), c.id, parent);
      }
      const before = { parent: e.parent, transform: e.transform };
      ctx.entities[c.id] = { ...e, parent, transform };
      ctx.moved.add(c.id);
      touch(ctx, c.id, "transform");
      ctx.records.push({ op: "move", id: c.id, before, after: { parent, transform } });
      return;
    }
    case "env.set":
      setDocPath(ctx, i, "environment", c.field, c.value);
      return;
    case "rules.set":
      setDocPath(ctx, i, "rules", c.field, c.value);
      return;
    case "terrain.edit": {
      const restore = ctx.compensating ? c.restore : undefined;
      const editId = restore?.editId ?? `${ctx.proposal.operationId.slice(0, 56)}-t${i}`;
      if (ctx.edits.some((r) => r.editId === editId)) {
        ctx.errors.push({ code: "duplicateId", changeIndex: i, id: editId });
        return;
      }
      const seq = restore?.seq ?? ctx.edits.reduce((m, r) => Math.max(m, r.seq + 1), 0);
      const record: TerrainEditRecord = {
        editId,
        seq,
        revision: ctx.revision,
        operationId: ctx.proposal.operationId,
        author: ctx.actor.jobId !== undefined ? { userId: ctx.actor.userId, via: ctx.actor.via, jobId: ctx.actor.jobId } : { userId: ctx.actor.userId, via: ctx.actor.via },
        edit: c.edit,
      };
      ctx.edits = [...ctx.edits, record].sort((a, b) => a.seq - b.seq);
      ctx.records.push({ op: "terrain.edit", record });
      return;
    }
    case "terrain.revert": {
      const record = ctx.edits.find((r) => r.editId === c.editId);
      if (!record) {
        ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "terrainEdit", ref: c.editId });
        return;
      }
      ctx.edits = ctx.edits.filter((r) => r.editId !== c.editId);
      ctx.records.push({ op: "terrain.revert", record });
      return;
    }
    case "behaviour.attach": {
      const e = ctx.entities[c.id];
      if (!e) {
        ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "entity", ref: c.id });
        return;
      }
      if (e.behaviours.some((b) => b.key === c.behaviour.key)) {
        ctx.errors.push({ code: "duplicateId", changeIndex: i, id: `${c.id}#${c.behaviour.key}` });
        return;
      }
      if (e.behaviours.length >= 16) {
        ctx.errors.push({ code: "budgetExceeded", budget: "behaviours", limit: 16, actual: e.behaviours.length + 1, ref: c.id });
        return;
      }
      const index = Math.min(c.index ?? e.behaviours.length, e.behaviours.length);
      const behaviours = [...e.behaviours.slice(0, index), c.behaviour, ...e.behaviours.slice(index)];
      ctx.entities[c.id] = { ...e, behaviours };
      touch(ctx, c.id, "behaviours");
      ctx.records.push({ op: "behaviour.attach", id: c.id, behaviour: c.behaviour, index });
      return;
    }
    case "behaviour.detach": {
      const e = ctx.entities[c.id];
      if (!e) {
        ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "entity", ref: c.id });
        return;
      }
      const index = e.behaviours.findIndex((b) => b.key === c.key);
      const behaviour = e.behaviours[index];
      if (index < 0 || !behaviour) {
        ctx.errors.push({ code: "missingReference", changeIndex: i, kind: "behaviour", ref: `${c.id}#${c.key}` });
        return;
      }
      ctx.entities[c.id] = { ...e, behaviours: e.behaviours.filter((_, k) => k !== index) };
      touch(ctx, c.id, "behaviours");
      ctx.records.push({ op: "behaviour.detach", id: c.id, behaviour, index });
      return;
    }
  }
}

/** Local transform under `newParent` that keeps `id`'s current world pose (lossy scale). */
function rebaseLocal(view: WorldState, id: string, newParent: string | null): Transform {
  const world = worldTransform(view, id);
  if (newParent === null) {
    return { position: [...world.position], rotation: [...world.rotation], scale: [...world.scale] };
  }
  const pw = worldTransform(view, newParent);
  const position = inverseTransformPoint(pw, world.position);
  const rotation = quatNormalize(quatMultiply(quatConjugate(pw.rotation), world.rotation));
  const scale: [number, number, number] = [world.scale[0] / pw.scale[0], world.scale[1] / pw.scale[1], world.scale[2] / pw.scale[2]];
  return { position, rotation: [...rotation], scale };
}

interface ExecResult {
  ctx: Ctx;
  state: WorldState;
}

function execute(base: WorldState, proposal: Proposal, actor: Actor, options: EngineOptions, hook?: Hook): ExecResult {
  const revision = base.revision + 1;
  const ctx: Ctx = {
    base,
    proposal,
    actor,
    stamp: makeStamp(actor, proposal.operationId, revision),
    revision,
    compensating: proposal.compensates !== undefined,
    prefabs: options.prefabs ?? defaultPrefabTemplate,
    entities: { ...base.entities },
    environment: base.environment,
    rules: base.rules,
    edits: base.terrain.edits,
    envStamps: base.stamps.environment,
    rulesStamps: base.stamps.rules,
    touched: new Map(),
    created: new Set(),
    moved: new Set(),
    records: [],
    errors: [],
  };
  proposal.changes.forEach((c, i) => {
    hook?.(i, c, ctx);
    runChange(ctx, i, c);
  });
  const state: WorldState = {
    ...base,
    revision,
    entities: ctx.entities,
    environment: ctx.environment,
    rules: ctx.rules,
    terrain: ctx.edits === base.terrain.edits ? base.terrain : { ...base.terrain, edits: ctx.edits },
    stamps:
      ctx.envStamps === base.stamps.environment && ctx.rulesStamps === base.stamps.rules
        ? base.stamps
        : { environment: ctx.envStamps, rules: ctx.rulesStamps },
  };
  return { ctx, state };
}

// ---------------------------------------------------------------------------------------------
// validateProposal
// ---------------------------------------------------------------------------------------------

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
}

function staticChecks(state: WorldState, proposal: Proposal, limits: Limits): ValidationError[] {
  const errors: ValidationError[] = [];
  if (proposal.worldId !== state.worldId) errors.push({ code: "wrongWorld", expected: state.worldId, actual: proposal.worldId });
  if (proposal.branchId !== state.branchId) errors.push({ code: "wrongWorld", expected: `${state.worldId}/${state.branchId}`, actual: `${proposal.worldId}/${proposal.branchId}` });
  if (proposal.baseRevision > state.revision) {
    errors.push({ code: "futureBaseRevision", baseRevision: proposal.baseRevision, revision: state.revision });
  }
  if (proposal.changes.length > limits.maxChangesPerProposal) {
    errors.push({ code: "budgetExceeded", budget: "changes", limit: limits.maxChangesPerProposal, actual: proposal.changes.length });
  }
  let bytes: number;
  try {
    bytes = utf8ByteLength(canonicalJson(proposal));
  } catch (err) {
    // NaN / ±Infinity (or a non-JSON value) reached the engine without passing the schema (trusted
    // seams build proposals in code): a typed refusal, never a thrown commit.
    if (!(err instanceof CanonicalJsonError)) throw err;
    errors.push({ code: "schema", message: err.message, path: [] });
    return errors;
  }
  if (bytes > limits.maxProposalBytes) {
    errors.push({ code: "budgetExceeded", budget: "payloadBytes", limit: limits.maxProposalBytes, actual: bytes });
  }
  return errors;
}

/** Static checks found a proposal that is not canonical JSON: nothing else may look at it. */
const unexecutable = (errors: readonly ValidationError[]) => errors.some((e) => e.code === "schema");

function postChecks(exec: ExecResult, limits: Limits): ValidationError[] {
  const { ctx, state } = exec;
  const errors: ValidationError[] = [];
  const ids = Object.keys(state.entities);
  const baseCount = Object.keys(ctx.base.entities).length;
  if (ids.length > limits.maxEntitiesPerWorld && ids.length > baseCount) {
    errors.push({ code: "budgetExceeded", budget: "entities", limit: limits.maxEntitiesPerWorld, actual: ids.length });
  }

  // Entities whose world placement may have changed: created, transform/geometry-touched, and their descendants.
  const placed = new Set<string>();
  for (const id of ctx.created) if (has(state.entities, id)) placed.add(id);
  for (const [id, groups] of ctx.touched) {
    if (has(state.entities, id) && (groups.has("transform") || groups.has("geometry"))) placed.add(id);
  }
  const children = new Map<string, string[]>();
  for (const id of ids) {
    const p = state.entities[id]?.parent;
    if (p != null) children.set(p, [...(children.get(p) ?? []), id]);
  }
  const queue = [...placed];
  while (queue.length > 0) {
    const id = queue.pop() as string;
    for (const c of children.get(id) ?? []) {
      if (!placed.has(c)) {
        placed.add(c);
        queue.push(c);
      }
    }
  }

  const batches = new Set<string>();
  for (const id of [...placed].sort()) {
    const e = state.entities[id] as Entity;
    if (e.assets.instancing) batches.add(e.assets.instancing.batch);
    const depth = ancestorsOf(state, id).length + 1;
    if (depth > limits.maxHierarchyDepth) {
      errors.push({ code: "budgetExceeded", budget: "hierarchyDepth", limit: limits.maxHierarchyDepth, actual: depth, ref: id });
      continue;
    }
    const wb = worldBounds(state, id);
    if (!aabbContainsAABB(limits.worldExtent, wb)) {
      errors.push({ code: "outOfBounds", id, bounds: wb, limit: limits.worldExtent });
    }
  }
  if (batches.size > 0) {
    const counts = new Map<string, number>();
    for (const id of ids) {
      const b = state.entities[id]?.assets.instancing?.batch;
      if (b !== undefined && batches.has(b)) counts.set(b, (counts.get(b) ?? 0) + 1);
    }
    for (const [batch, n] of [...counts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (n > limits.maxInstancesPerBatch) {
        errors.push({ code: "budgetExceeded", budget: "instances", limit: limits.maxInstancesPerBatch, actual: n, ref: batch });
      }
    }
  }
  return errors;
}

/**
 * Check a proposal against the current state and limits without applying it. Reports every problem
 * found: missing references, parent cycles, out-of-extent bounds, budgets, non-whitelisted paths and
 * type mismatches. Changes are evaluated in order, so later changes may reference earlier ones.
 */
export function validateProposal(
  state: WorldState,
  proposal: Proposal | AttributedProposal,
  limits: Limits = DEFAULT_LIMITS,
  options: EngineOptions = {},
): ValidationResult {
  const actor = "actor" in proposal ? proposal.actor : VALIDATOR_ACTOR;
  const errors = staticChecks(state, proposal, limits);
  if (unexecutable(errors)) return { ok: false, errors };
  const exec = execute(state, proposal, actor, options);
  errors.push(...exec.ctx.errors, ...postChecks(exec, limits));
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------------------------
// detectConflicts
// ---------------------------------------------------------------------------------------------

interface ConflictCtx {
  base: number;
  proposal: Proposal;
  actor: Actor | null;
  options: EngineOptions;
}

/**
 * Was this stamp written after the proposal's base by someone else (another user, job or operation)?
 * Stamps written by the operations a compensating proposal undoes/redoes are never intervening: they
 * are exactly what is being reverted.
 */
function intervening(cc: ConflictCtx, stamp: EditStamp | undefined): boolean {
  if (!stamp || stamp.revision <= cc.base) return false;
  if (stamp.operationId === cc.proposal.operationId) return false;
  if (cc.proposal.compensates?.operationIds.includes(stamp.operationId)) return false;
  if (cc.actor && stamp.userId === cc.actor.userId && (stamp.jobId ?? null) === (cc.actor.jobId ?? cc.proposal.jobId ?? null)) {
    return false;
  }
  return true;
}

/**
 * Was the current value last written, after the proposal's base, by the proposer themselves (same
 * user, any seat or tab, by hand OR through any of their own agent jobs)? A person never conflicts
 * with themselves: a stale `before` caused by their own earlier, still-in-flight edit (rapid drags,
 * nudges, two tabs, their agent finishing a resize they also nudged by hand) is last-write-wins.
 * Compensating proposals (undo / redo) keep the strict check so out-of-order undo never clobbers.
 */
function ownLaterEdit(cc: ConflictCtx, stamp: EditStamp | null | undefined): boolean {
  if (!stamp || !cc.actor || cc.proposal.compensates) return false;
  if (stamp.revision <= cc.base) return false;
  return stamp.userId === cc.actor.userId;
}

/**
 * {@link intervening}, but never for the proposer's own later edits (any job-ness): the field-level
 * checks (same field modified since base, stale reads, deletes) only conflict with OTHER people.
 * Spatial reads and rebase bookkeeping keep {@link intervening}.
 */
function interveningOther(cc: ConflictCtx, stamp: EditStamp | undefined): boolean {
  if (!intervening(cc, stamp)) return false;
  return !(cc.actor && !cc.proposal.compensates && stamp && stamp.userId === cc.actor.userId);
}

function interveningGroups(cc: ConflictCtx, e: Entity): FieldGroup[] {
  return FIELD_GROUPS.filter((g) => intervening(cc, e.lastEdits[g]));
}

function rebasableOrClean(cc: ConflictCtx, e: Entity | undefined): { class: "clean" } | { class: "rebasable"; interveningGroups: FieldGroup[]; interveningAuthors: EditStamp[] } {
  if (!e) return { class: "clean" };
  const groups = interveningGroups(cc, e);
  if (groups.length === 0) return { class: "clean" };
  const authors: EditStamp[] = [];
  for (const g of groups) {
    const s = e.lastEdits[g];
    if (!authors.some((a) => a.operationId === s.operationId)) authors.push(s);
  }
  return { class: "rebasable", interveningGroups: groups, interveningAuthors: authors };
}

/** Rank plausible replacement targets for a deleted entity: same name, then same type, nearest first. */
export function retargetCandidates(state: WorldState, deleted: Entity | undefined, limit = 5): string[] {
  if (!deleted) return [];
  const name = deleted.name.toLowerCase();
  const scored: { id: string; score: number }[] = [];
  for (const id of Object.keys(state.entities)) {
    if (id === deleted.id) continue;
    const e = state.entities[id] as Entity;
    const sameName = e.name.toLowerCase() === name;
    const sameType = e.type === deleted.type;
    if (!sameName && !sameType) continue;
    const dx = e.transform.position[0] - deleted.transform.position[0];
    const dz = e.transform.position[2] - deleted.transform.position[2];
    scored.push({ id, score: (sameName ? 0 : 1e9) + (sameType ? 0 : 1e6) + Math.sqrt(dx * dx + dz * dz) });
  }
  scored.sort((a, b) => a.score - b.score || (a.id < b.id ? -1 : 1));
  return scored.slice(0, limit).map((s) => s.id);
}

function deletedAssessment(
  cc: ConflictCtx,
  view: WorldState,
  reason: "targetMissing" | "parentMissing",
  id: string,
): { class: "conflict:deleted"; reason: "targetMissing" | "parentMissing"; id: string; retargetCandidates: string[] } {
  return { class: "conflict:deleted", reason, id, retargetCandidates: retargetCandidates(view, cc.options.lookupDeleted?.(id)) };
}

function normaliseFor(schema: { safeParse(v: unknown): { success: boolean; data?: unknown } } | undefined, v: unknown): unknown {
  if (v === null || v === undefined || !schema) return v ?? null;
  const r = schema.safeParse(v);
  return r.success ? r.data : v;
}

function json(v: unknown): never {
  return (v === undefined ? null : v) as never;
}

function classifyChange(cc: ConflictCtx, i: number, c: Change, ctx: Ctx): ChangeAssessment {
  const view = draftView(ctx);
  const tag = { index: i, op: c.op };
  const proposedBy = cc.actor;
  switch (c.op) {
    case "add": {
      const id = isAddEntityChange(c) ? c.entity.id : c.id;
      const parent = isAddEntityChange(c) ? c.entity.parent : c.parent;
      const existing = ctx.entities[id];
      if (existing) {
        return { ...tag, class: "conflict:value", reason: "exists", id, field: "id", current: json(existing.name), currentAuthor: existing.lastEdits.meta, proposedBy };
      }
      if (parent === null) return { ...tag, class: "clean" };
      const p = ctx.entities[parent];
      if (!p) return { ...tag, ...deletedAssessment(cc, view, "parentMissing", parent) };
      if (!isAddEntityChange(c) && c.anchor !== undefined) {
        if (!has(p.anchors, c.anchor)) {
          const candidates = Object.keys(ctx.entities)
            .filter((k) => k !== parent && has((ctx.entities[k] as Entity).anchors, c.anchor as string))
            .sort();
          return { ...tag, class: "conflict:deleted", reason: "anchorMissing", id: `${parent}#${c.anchor}`, retargetCandidates: candidates.slice(0, 5) };
        }
        if (intervening(cc, p.lastEdits.anchors) || intervening(cc, p.lastEdits.transform)) {
          return { ...tag, ...rebasableOrClean(cc, p) };
        }
      }
      return { ...tag, class: "clean" };
    }
    case "set":
    case "move":
    case "behaviour.attach":
    case "behaviour.detach":
    case "delete": {
      const e = ctx.entities[c.id];
      if (!e) return { ...tag, ...deletedAssessment(cc, view, "targetMissing", c.id) };
      if (c.op === "set") {
        const p = resolveEntityPath(c.field);
        const group = p?.group ?? "meta";
        const current = getEntityPath(e, c.field) ?? null;
        if (c.before !== undefined) {
          if (!jsonEqual(normaliseFor(p?.schema, c.before), current) && !ownLaterEdit(cc, e.lastEdits[group])) {
            return { ...tag, class: "conflict:value", reason: "valueChanged", id: c.id, field: c.field, base: c.before, current: json(current), proposed: c.value, currentAuthor: e.lastEdits[group], proposedBy };
          }
        } else if (interveningOther(cc, e.lastEdits[group])) {
          return { ...tag, class: "conflict:value", reason: "modifiedSinceBase", id: c.id, field: c.field, current: json(current), proposed: c.value, currentAuthor: e.lastEdits[group], proposedBy };
        }
      } else if (c.op === "move") {
        if (c.parent != null && !ctx.entities[c.parent]) return { ...tag, ...deletedAssessment(cc, view, "parentMissing", c.parent) };
        const current = { parent: e.parent, transform: e.transform };
        const proposed = { parent: c.parent === undefined ? e.parent : c.parent, transform: c.transform ?? e.transform };
        if (c.before !== undefined) {
          if (!jsonEqual(c.before, current) && !ownLaterEdit(cc, e.lastEdits.transform)) {
            return { ...tag, class: "conflict:value", reason: "valueChanged", id: c.id, field: "transform", base: json(c.before), current: json(current), proposed: json(proposed), currentAuthor: e.lastEdits.transform, proposedBy };
          }
        } else if (interveningOther(cc, e.lastEdits.transform)) {
          return { ...tag, class: "conflict:value", reason: "modifiedSinceBase", id: c.id, field: "transform", current: json(current), proposed: json(proposed), currentAuthor: e.lastEdits.transform, proposedBy };
        }
      } else if (c.op === "behaviour.attach") {
        const existing = e.behaviours.find((b) => b.key === c.behaviour.key);
        if (existing) {
          return { ...tag, class: "conflict:value", reason: "exists", id: c.id, field: `behaviours.${c.behaviour.key}`, current: json(existing), proposed: json(c.behaviour), currentAuthor: e.lastEdits.behaviours, proposedBy };
        }
      } else if (c.op === "behaviour.detach") {
        const existing = e.behaviours.find((b) => b.key === c.key);
        if (!existing) {
          return { ...tag, class: "conflict:deleted", reason: "behaviourMissing", id: `${c.id}#${c.key}`, retargetCandidates: [] };
        }
        if (c.before !== undefined ? !jsonEqual(c.before, existing) && !ownLaterEdit(cc, e.lastEdits.behaviours) : interveningOther(cc, e.lastEdits.behaviours)) {
          return {
            ...tag,
            class: "conflict:value",
            reason: c.before !== undefined ? "valueChanged" : "modifiedSinceBase",
            id: c.id,
            field: `behaviours.${c.key}`,
            ...(c.before !== undefined ? { base: json(c.before) } : {}),
            current: json(existing),
            proposed: null,
            currentAuthor: e.lastEdits.behaviours,
            proposedBy,
          };
        }
      } else {
        // delete: anything others changed since base (or children they attached) would be destroyed.
        const groups = FIELD_GROUPS.filter((g) => interveningOther(cc, e.lastEdits[g]));
        const first = groups[0];
        if (first !== undefined) {
          return { ...tag, class: "conflict:value", reason: "modifiedSinceBase", id: c.id, field: first, current: json(e.version), proposed: null, currentAuthor: e.lastEdits[first], proposedBy };
        }
        const foreignChild = subtree(ctx, c.id)
          .slice(1)
          .map((k) => ctx.entities[k] as Entity)
          .find((child) => child.createdAt > cc.base && intervening(cc, child.lastEdits.meta) && !ctx.created.has(child.id));
        if (foreignChild) {
          return { ...tag, class: "conflict:value", reason: "modifiedSinceBase", id: c.id, field: "children", current: json(foreignChild.id), proposed: null, currentAuthor: foreignChild.lastEdits.meta, proposedBy };
        }
      }
      return { ...tag, ...rebasableOrClean(cc, ctx.created.has(c.id) ? undefined : e) };
    }
    case "env.set":
    case "rules.set": {
      const doc = c.op === "env.set" ? ctx.environment : ctx.rules;
      const stamps = c.op === "env.set" ? ctx.envStamps : ctx.rulesStamps;
      const paths = c.op === "env.set" ? ENVIRONMENT_PATHS : RULES_PATHS;
      const current = getPath(doc, c.field) ?? null;
      const overlapping = Object.keys(stamps)
        .filter((k) => k === c.field || k.startsWith(`${c.field}.`) || c.field.startsWith(`${k}.`))
        .map((k) => stamps[k] as EditStamp);
      const latest = overlapping.sort((a, b) => b.revision - a.revision)[0] ?? null;
      if (c.before !== undefined) {
        if (!jsonEqual(normaliseFor(paths[c.field]?.schema, c.before), current) && !ownLaterEdit(cc, latest)) {
          return { ...tag, class: "conflict:value", reason: "valueChanged", field: c.field, base: c.before, current: json(current), proposed: c.value, currentAuthor: latest, proposedBy };
        }
      } else if (overlapping.some((s) => interveningOther(cc, s))) {
        return { ...tag, class: "conflict:value", reason: "modifiedSinceBase", field: c.field, current: json(current), proposed: c.value, currentAuthor: latest, proposedBy };
      }
      return { ...tag, class: "clean" };
    }
    case "terrain.edit":
    case "terrain.revert": {
      let region: [number, number, number, number];
      let self: string | null = null;
      if (c.op === "terrain.revert") {
        const rec = ctx.edits.find((r) => r.editId === c.editId);
        if (!rec) return { ...tag, class: "conflict:deleted", reason: "terrainEditMissing", id: c.editId, retargetCandidates: [] };
        region = terrainRegionBounds(rec.edit.region);
        self = rec.editId;
      } else region = terrainRegionBounds(c.edit.region);
      const later = ctx.edits.filter((r) => r.editId !== self && rectsOverlap(region, terrainRegionBounds(r.edit.region)) && intervening(cc, terrainStamp(r)));
      if (later.length === 0) return { ...tag, class: "clean" };
      return { ...tag, class: "rebasable", interveningGroups: [], interveningAuthors: later.map(terrainStamp) };
    }
  }
}

/**
 * A decoration-layer entity (world scenery: instanced trees, rocks, flowers... tagged `decor`).
 * Decoration yields to everything else: it never makes a spatial conflict, never blocks placement,
 * and builds clear the decoration under their footprint.
 */
export function isDecorEntity(e: Pick<Entity, "tags">): boolean {
  return e.tags.includes("decor");
}

function terrainStamp(r: TerrainEditRecord): EditStamp {
  return r.author.jobId !== undefined
    ? { revision: r.revision, operationId: r.operationId, userId: r.author.userId, via: r.author.via, jobId: r.author.jobId }
    : { revision: r.revision, operationId: r.operationId, userId: r.author.userId, via: r.author.via };
}

function rectsOverlap(a: readonly number[], b: readonly number[]): boolean {
  return (a[0] as number) <= (b[2] as number) && (a[2] as number) >= (b[0] as number) && (a[1] as number) <= (b[3] as number) && (a[3] as number) >= (b[1] as number);
}

function classifyReads(cc: ConflictCtx, state: WorldState): ReadAssessment[] {
  return cc.proposal.reads.map((r, index): ReadAssessment => {
    if (isSpatialRead(r)) {
      const occupants = Object.keys(state.entities)
        .filter((id) => {
          const e = state.entities[id] as Entity;
          // Decoration layers (map-wide scenery batches) never occupy a region: builds win over
          // scenery, and the scenery under a new build is cleared instead (see isDecorEntity).
          if (isDecorEntity(e)) return false;
          const changed =
            (e.createdAt > cc.base && intervening(cc, e.lastEdits.meta)) ||
            intervening(cc, e.lastEdits.transform) ||
            intervening(cc, e.lastEdits.geometry);
          return changed && aabbIntersects(worldBounds(state, id), r.region);
        })
        .sort();
      const rect: [number, number, number, number] = [r.region.min[0], r.region.min[2], r.region.max[0], r.region.max[2]];
      const terrainEdits =
        r.terrain === false
          ? []
          : state.terrain.edits
              .filter((rec) => intervening(cc, terrainStamp(rec)) && rectsOverlap(rect, terrainRegionBounds(rec.edit.region)))
              .map((rec) => rec.editId);
      if (occupants.length === 0 && terrainEdits.length === 0) return { index, class: "clean" };
      return { index, class: "conflict:spatial", region: r.region, occupants, terrainEdits };
    }
    const e = state.entities[r.id];
    if (!e) {
      return { index, class: "conflict:deleted", reason: "targetMissing", id: r.id, retargetCandidates: retargetCandidates(state, cc.options.lookupDeleted?.(r.id)) };
    }
    const group = fieldGroupOf(r.field) ?? "meta";
    if (e.fieldVersions[group] !== r.version && interveningOther(cc, e.lastEdits[group])) {
      return {
        index,
        class: "conflict:value",
        reason: "staleRead",
        id: r.id,
        field: r.field,
        base: r.version,
        current: e.fieldVersions[group],
        currentAuthor: e.lastEdits[group],
        proposedBy: cc.actor,
      };
    }
    return { index, class: "clean" };
  });
}

function summarise(changes: readonly ChangeAssessment[], reads: readonly ReadAssessment[]): ConflictReport["status"] {
  const all = [...changes, ...reads];
  if (all.some((a) => a.class.startsWith("conflict:"))) return "conflict";
  if (all.some((a) => a.class === "rebasable")) return "rebasable";
  return "clean";
}

function conflictPass(state: WorldState, proposal: Proposal, actor: Actor | null, options: EngineOptions): { report: ConflictReport; exec: ExecResult } {
  const cc: ConflictCtx = { base: proposal.baseRevision, proposal, actor, options };
  const changes: ChangeAssessment[] = [];
  const exec = execute(state, proposal, actor ?? VALIDATOR_ACTOR, options, (i, c, ctx) => {
    changes.push(classifyChange(cc, i, c, ctx));
  });
  const reads = classifyReads(cc, state);
  return {
    report: { status: summarise(changes, reads), baseRevision: proposal.baseRevision, currentRevision: state.revision, changes, reads },
    exec,
  };
}

/**
 * Classify every change and read of a proposal against the current state:
 * `clean` (nothing relevant changed since baseRevision), `rebasable` (others changed *other* field
 * groups of the same entities; both edits survive), `conflict:value` (same field changed / `before`
 * mismatch; both values and authors are returned), `conflict:deleted` (target gone; retarget
 * candidates offered) and `conflict:spatial` (a spatial read region gained new content or terrain edits).
 * Edits by the same actor (same user and job) never count as intervening.
 */
export function detectConflicts(state: WorldState, proposal: Proposal | AttributedProposal, options: EngineOptions = {}): ConflictReport {
  return conflictPass(state, proposal, "actor" in proposal ? proposal.actor : null, options).report;
}

// ---------------------------------------------------------------------------------------------
// applyProposal
// ---------------------------------------------------------------------------------------------

export type ApplyResult =
  | { ok: true; state: WorldState; applied: AppliedOperation; report: ConflictReport }
  | { ok: false; kind: "invalid"; errors: ValidationError[] }
  | { ok: false; kind: "conflict"; report: ConflictReport };

function describe(c: Change): string {
  switch (c.op) {
    case "add":
      return isAddEntityChange(c) ? `add ${c.entity.name}` : `add ${c.prefab}`;
    case "set":
      return `set ${c.field} on ${c.id}`;
    case "delete":
    case "move":
      return `${c.op} ${c.id}`;
    case "env.set":
    case "rules.set":
      return `${c.op === "env.set" ? "environment" : "rules"} ${c.field}`;
    case "terrain.edit":
      return `terrain ${c.edit.kind}`;
    case "terrain.revert":
      return "revert terrain edit";
    case "behaviour.attach":
    case "behaviour.detach":
      return `${c.op === "behaviour.attach" ? "attach" : "detach"} behaviour on ${c.id}`;
  }
}

/** Default activity-feed label derived from the changes (max 140 chars). */
export function describeChanges(changes: readonly Change[]): string {
  const parts = changes.slice(0, 3).map(describe);
  let s = parts.join(", ");
  if (changes.length > 3) s += ` and ${changes.length - 3} more`;
  return s.length > 140 ? `${s.slice(0, 139)}…` : s;
}

/**
 * Apply an attributed proposal atomically. Validates, detects conflicts (any `conflict:*` refuses the
 * whole proposal; `rebasable` merges), then returns a new state (input untouched, unchanged entity
 * objects shared) with revision + 1 and an {@link AppliedOperation} carrying exact inverse data.
 * Idempotency by operationId is provided by the OperationLog helpers.
 */
/**
 * True when every `conflict:deleted` assessment names something known to have been deleted (via
 * `lookupDeleted`) or a vanished anchor, so the conflict report, not a validation error, is the
 * right answer. A reference to an id that never existed stays a validation error.
 */
function conflictExplainsFailure(report: ConflictReport, options: EngineOptions): boolean {
  for (const a of [...report.changes, ...report.reads]) {
    if (a.class !== "conflict:deleted") continue;
    if (a.reason === "anchorMissing") continue;
    if ((a.reason === "targetMissing" || a.reason === "parentMissing") && options.lookupDeleted?.(a.id)) continue;
    return false;
  }
  return true;
}

export function applyProposal(state: WorldState, proposal: AttributedProposal, options: EngineOptions = {}): ApplyResult {
  const limits = options.limits ?? DEFAULT_LIMITS;
  const errors = staticChecks(state, proposal, limits);
  if (unexecutable(errors)) return { ok: false, kind: "invalid", errors };
  const { report, exec } = conflictPass(state, proposal, proposal.actor, options);
  // A change aimed at an entity someone deleted after baseRevision fails execution (missing
  // reference), but the useful answer is the conflict (with retarget candidates), not "invalid".
  if (errors.length === 0 && report.status === "conflict" && conflictExplainsFailure(report, options)) return { ok: false, kind: "conflict", report };
  errors.push(...exec.ctx.errors);
  if (exec.ctx.errors.length === 0) errors.push(...postChecks(exec, limits));
  if (errors.length > 0) return { ok: false, kind: "invalid", errors };
  if (report.status === "conflict") return { ok: false, kind: "conflict", report };
  const applied: AppliedOperation = {
    schemaVersion: 1,
    operationId: proposal.operationId,
    worldId: proposal.worldId,
    branchId: proposal.branchId,
    baseRevision: proposal.baseRevision,
    revision: exec.state.revision,
    label: proposal.label ?? describeChanges(proposal.changes),
    ...(proposal.jobId !== undefined ? { jobId: proposal.jobId } : {}),
    ...(proposal.groupId !== undefined ? { groupId: proposal.groupId } : {}),
    ...(proposal.compensates !== undefined ? { compensates: proposal.compensates } : {}),
    actor: proposal.actor,
    rebased: report.status === "rebasable",
    records: exec.ctx.records,
    ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
  };
  return { ok: true, state: exec.state, applied, report };
}
