/** Compare two revisions: entity-level diff by field group plus terrain / environment / rules summary. */
import { canonicalJson, ENTITY_FIELD_GROUP, type CompareDto, type Entity, type WorldState } from "@buildparty/protocol";

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

function changedFields(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => !same(a[k], b[k])).sort();
}

export function entityGroups(a: Entity, b: Entity): string[] {
  const groups = new Set<string>();
  for (const [field, group] of Object.entries(ENTITY_FIELD_GROUP)) {
    if (!same((a as unknown as Record<string, unknown>)[field], (b as unknown as Record<string, unknown>)[field])) groups.add(group);
  }
  return [...groups].sort();
}

export function compareStates(from: { revision: number; revisionId: string; state: WorldState; heights: string }, to: { revision: number; revisionId: string; state: WorldState; heights: string }): CompareDto {
  const A = from.state.entities;
  const B = to.state.entities;
  const brief = (e: Entity) => ({ id: e.id, name: e.name, type: e.type });
  const added = Object.values(B).filter((e) => !A[e.id]).map(brief);
  const removed = Object.values(A).filter((e) => !B[e.id]).map(brief);
  const changed: CompareDto["entities"]["changed"] = [];
  let unchanged = 0;
  for (const b of Object.values(B)) {
    const a = A[b.id];
    if (!a) continue;
    const groups = entityGroups(a, b);
    if (groups.length) changed.push({ ...brief(b), groups });
    else unchanged += 1;
  }
  const sortById = <T extends { id: string }>(x: T[]) => x.sort((p, q) => (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));
  const envFields = changedFields(from.state.environment as unknown as Record<string, unknown>, to.state.environment as unknown as Record<string, unknown>);
  const ruleFields = changedFields(from.state.rules as unknown as Record<string, unknown>, to.state.rules as unknown as Record<string, unknown>);
  return {
    from: { revision: from.revision, revisionId: from.revisionId },
    to: { revision: to.revision, revisionId: to.revisionId },
    entities: {
      added: sortById(added),
      removed: sortById(removed),
      changed: sortById(changed),
      counts: { added: added.length, removed: removed.length, changed: changed.length, unchanged },
    },
    terrain: {
      descriptorChanged: !same(from.state.terrain.descriptor, to.state.terrain.descriptor),
      editsFrom: from.state.terrain.edits.length,
      editsTo: to.state.terrain.edits.length,
      heightsChanged: from.heights !== to.heights,
    },
    environment: { changed: envFields.length > 0, fields: envFields },
    rules: { changed: ruleFields.length > 0, fields: ruleFields },
  };
}
