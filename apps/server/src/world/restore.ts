import {
  type Change,
  type Entity,
  type EntityContent,
  type Environment,
  type GameRules,
  resolveDocPath,
  type WorldState,
} from "@buildparty/protocol";

const SET_FIELDS = ["name", "type", "group", "tags", "pending", "bounds", "assets", "material", "collision", "anchors"] as const;

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function contentOf(e: Entity): EntityContent {
  const c: EntityContent = {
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
  };
  if (e.pending !== undefined) c.pending = e.pending;
  return c;
}

function depth(state: WorldState, id: string): number {
  let d = 0;
  let cur = state.entities[id]?.parent ?? null;
  while (cur !== null && d < 64) {
    d += 1;
    cur = state.entities[cur]?.parent ?? null;
  }
  return d;
}

function docChanges(op: "env.set" | "rules.set", doc: "environment" | "rules", cur: Environment | GameRules, target: Environment | GameRules): Change[] {
  const out: Change[] = [];
  const c = cur as Record<string, unknown>;
  const t = target as Record<string, unknown>;
  for (const key of new Set([...Object.keys(c), ...Object.keys(t)])) {
    if (same(c[key], t[key])) continue;
    if (key === "flightGrants") {
      const cg = (c[key] ?? {}) as Record<string, boolean>;
      const tg = (t[key] ?? {}) as Record<string, boolean>;
      for (const u of new Set([...Object.keys(cg), ...Object.keys(tg)])) {
        if (cg[u] === tg[u]) continue;
        out.push({ op, field: `flightGrants.${u}`, value: tg[u] ?? null } as Change);
      }
      continue;
    }
    if (!resolveDocPath(doc, key)) continue;
    out.push({ op, field: key, value: (t[key] ?? null) as never } as Change);
  }
  return out;
}

/**
 * Changes that turn `current` into `target` (restore an old revision as a NEW revision). Adds come
 * parents-first, then per-field sets / moves / behaviour swaps, then deletes (cascading from the
 * top-most removed entity, after kept children were moved out), then environment, rules and
 * terrain-edit differences. Terrain descriptor changes are not restorable this way (reported).
 */
export function restoreChanges(current: WorldState, target: WorldState): { changes: Change[]; unsupported: string[] } {
  const changes: Change[] = [];
  const unsupported: string[] = [];
  const added = Object.keys(target.entities)
    .filter((id) => !current.entities[id])
    .sort((a, b) => depth(target, a) - depth(target, b) || (a < b ? -1 : 1));
  for (const id of added) changes.push({ op: "add", entity: contentOf(target.entities[id] as Entity) });

  for (const id of Object.keys(target.entities).sort()) {
    const cur = current.entities[id];
    const tgt = target.entities[id] as Entity;
    if (!cur) continue;
    if (cur.parent !== tgt.parent || !same(cur.transform, tgt.transform)) {
      changes.push({ op: "move", id, parent: tgt.parent, transform: tgt.transform });
    }
    for (const f of SET_FIELDS) {
      const a = (cur as Record<string, unknown>)[f];
      const b = (tgt as Record<string, unknown>)[f];
      if (same(a, b)) continue;
      changes.push({ op: "set", id, field: f, value: (b ?? null) as never });
    }
    if (!same(cur.behaviours, tgt.behaviours)) {
      for (const b of cur.behaviours) changes.push({ op: "behaviour.detach", id, key: b.key });
      tgt.behaviours.forEach((b, index) => changes.push({ op: "behaviour.attach", id, behaviour: b, index }));
    }
  }

  const removed = new Set(Object.keys(current.entities).filter((id) => !target.entities[id]));
  for (const id of [...removed].sort()) {
    // Parent as it will be after the moves above (kept entities already left removed parents).
    const parent = current.entities[id]?.parent ?? null;
    if (parent !== null && removed.has(parent)) continue;
    changes.push({ op: "delete", id, cascade: true });
  }

  changes.push(...docChanges("env.set", "environment", current.environment, target.environment));
  changes.push(...docChanges("rules.set", "rules", current.rules, target.rules));

  if (!same(current.terrain.descriptor, target.terrain.descriptor)) unsupported.push("terrain descriptor (generator settings) differs and is kept as is");
  const tIds = new Set(target.terrain.edits.map((e) => e.editId));
  const cIds = new Set(current.terrain.edits.map((e) => e.editId));
  for (const e of current.terrain.edits) if (!tIds.has(e.editId)) changes.push({ op: "terrain.revert", editId: e.editId });
  for (const e of target.terrain.edits) if (!cIds.has(e.editId)) changes.push({ op: "terrain.edit", edit: e.edit });
  return { changes, unsupported };
}
