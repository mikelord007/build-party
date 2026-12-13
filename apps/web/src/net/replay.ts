/**
 * Apply a committed `AppliedOperation` (from `edit.committed` / `world.resync`) to a WorldState.
 *
 * The server already validated and executed the proposal; its change records carry every resulting
 * value (created entities in full, before/after of each set/move/env/rules change, terrain edit
 * records). Replaying them reproduces the server's state exactly, including the bookkeeping the
 * protocol engine does (`touch`: per-group field versions, last-edit stamps, entity version and
 * `updatedAt`), so conflict detection on the next proposal sees the same stamps the server sees.
 * Pure: returns a new state, never mutates the input.
 */
import {
  type AppliedOperation,
  type EditStamp,
  type Entity,
  type FieldGroup,
  FLIGHT_GRANT_PATH,
  type WorldState,
  resolveEntityPath,
  setEntityPath,
  setPath,
} from "@buildparty/protocol";

export class ReplayError extends Error {}

export function applyCommitted(base: WorldState, op: AppliedOperation): WorldState {
  if (op.baseRevision > base.revision || op.revision !== base.revision + 1) {
    throw new ReplayError(`operation for revision ${op.revision} cannot follow revision ${base.revision}`);
  }
  const stamp: EditStamp = op.actor.jobId !== undefined
    ? { revision: op.revision, operationId: op.operationId, userId: op.actor.userId, via: op.actor.via, jobId: op.actor.jobId }
    : { revision: op.revision, operationId: op.operationId, userId: op.actor.userId, via: op.actor.via };
  const entities: Record<string, Entity> = { ...base.entities };
  let environment = base.environment;
  let rules = base.rules;
  let edits = base.terrain.edits;
  let envStamps = base.stamps.environment;
  let rulesStamps = base.stamps.rules;
  const touched = new Map<string, Set<FieldGroup>>();
  const created = new Set<string>();

  const touch = (id: string, group: FieldGroup) => {
    if (created.has(id)) return;
    const e = entities[id];
    if (!e) return;
    let groups = touched.get(id);
    const first = !groups;
    if (!groups) touched.set(id, (groups = new Set()));
    if (groups.has(group)) return;
    groups.add(group);
    entities[id] = {
      ...e,
      version: first ? e.version + 1 : e.version,
      updatedAt: op.revision,
      fieldVersions: { ...e.fieldVersions, [group]: e.fieldVersions[group] + 1 },
      lastEdits: { ...e.lastEdits, [group]: stamp },
    };
  };
  const need = (id: string): Entity => {
    const e = entities[id];
    if (!e) throw new ReplayError(`operation ${op.operationId} references missing entity ${id}`);
    return e;
  };

  for (const r of op.records) {
    switch (r.op) {
      case "add":
        entities[r.entity.id] = r.entity;
        created.add(r.entity.id);
        break;
      case "set": {
        const e = need(r.id);
        const p = resolveEntityPath(r.field);
        const value = r.after === null && p?.removable ? undefined : r.after;
        entities[r.id] = setEntityPath(e, r.field, value);
        touch(r.id, r.group);
        break;
      }
      case "delete":
        for (const e of r.entities) {
          delete entities[e.id];
          created.delete(e.id);
        }
        break;
      case "move": {
        const e = need(r.id);
        entities[r.id] = { ...e, parent: r.after.parent, transform: r.after.transform };
        touch(r.id, "transform");
        break;
      }
      case "env.set":
        environment = setPath(environment, r.field, r.after);
        envStamps = { ...envStamps, [r.field]: stamp };
        break;
      case "rules.set": {
        const grant = FLIGHT_GRANT_PATH.exec(r.field);
        if (grant) {
          const grants: Record<string, boolean> = { ...(rules.flightGrants ?? {}) };
          if (r.after === null) delete grants[grant[1] as string];
          else grants[grant[1] as string] = r.after as boolean;
          const next: WorldState["rules"] = { ...rules, flightGrants: grants };
          if (Object.keys(grants).length === 0) delete next.flightGrants;
          rules = next;
        } else rules = setPath(rules, r.field, r.after);
        rulesStamps = { ...rulesStamps, [r.field]: stamp };
        break;
      }
      case "terrain.edit":
        edits = [...edits, r.record].sort((a, b) => a.seq - b.seq);
        break;
      case "terrain.revert":
        edits = edits.filter((x) => x.editId !== r.record.editId);
        break;
      case "behaviour.attach": {
        const e = need(r.id);
        entities[r.id] = { ...e, behaviours: [...e.behaviours.slice(0, r.index), r.behaviour, ...e.behaviours.slice(r.index)] };
        touch(r.id, "behaviours");
        break;
      }
      case "behaviour.detach": {
        const e = need(r.id);
        entities[r.id] = { ...e, behaviours: e.behaviours.filter((_, k) => k !== r.index) };
        touch(r.id, "behaviours");
        break;
      }
    }
  }
  return {
    ...base,
    revision: op.revision,
    entities,
    environment,
    rules,
    terrain: edits === base.terrain.edits ? base.terrain : { ...base.terrain, edits },
    stamps: envStamps === base.stamps.environment && rulesStamps === base.stamps.rules ? base.stamps : { environment: envStamps, rules: rulesStamps },
  };
}

/** XZ rectangles touched by the terrain records of an operation (null = unknown: rebuild everything). */
export function terrainDirty(op: AppliedOperation): [number, number, number, number][] | null {
  const out: [number, number, number, number][] = [];
  for (const r of op.records) {
    if (r.op !== "terrain.edit" && r.op !== "terrain.revert") continue;
    const b = editBounds(r.record.edit as unknown);
    if (!b) return null;
    out.push(b);
  }
  return out;
}

/** XZ bounds of a terrain edit region (circle or polygon; falloff is inward), padded 2 m. */
function editBounds(edit: unknown): [number, number, number, number] | null {
  const region = (edit as { region?: { shape: string; centre?: [number, number]; radius?: number; points?: [number, number][] } }).region;
  if (!region) return null;
  const pad = 2;
  if (region.shape === "circle" && region.centre && typeof region.radius === "number") {
    const [x, z] = region.centre;
    const r = region.radius;
    return [x - r - pad, z - r - pad, x + r + pad, z + r + pad];
  }
  if (region.shape === "polygon" && region.points?.length) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of region.points) {
      x0 = Math.min(x0, x);
      z0 = Math.min(z0, z);
      x1 = Math.max(x1, x);
      z1 = Math.max(z1, z);
    }
    return [x0 - pad, z0 - pad, x1 + pad, z1 + pad];
  }
  return null;
}