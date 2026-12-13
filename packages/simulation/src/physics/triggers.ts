/**
 * Trigger tracking: overlap of subjects (characters, mounts, dynamic objects) with trigger
 * (sensor) entities, reported as enter / leave events exactly once per transition, in a
 * deterministic order (all leaves, then all enters; each sorted by subject id, then trigger id).
 */
import type { V3 } from "./dmath.js";
import type { PhysicsWorld } from "./world.js";

export interface TriggerSubject {
  id: string;
  /** Feet for capsules, centre for spheres. */
  position: readonly [number, number, number] | V3;
  shape: { kind: "capsule"; radius: number; halfHeight: number } | { kind: "sphere"; radius: number };
}

export interface TriggerEvent {
  type: "enter" | "leave";
  subjectId: string;
  triggerId: string;
}

const cmp = (a: TriggerEvent, b: TriggerEvent) => (a.subjectId < b.subjectId ? -1 : a.subjectId > b.subjectId ? 1 : a.triggerId < b.triggerId ? -1 : a.triggerId > b.triggerId ? 1 : 0);

export class TriggerTracker {
  private inside = new Map<string, Set<string>>();

  /**
   * Query current overlaps for `subjects` and diff against the previous update. Subjects missing
   * from the list (despawned) and triggers that disappeared produce leave events.
   */
  update(world: PhysicsWorld, subjects: readonly TriggerSubject[]): TriggerEvent[] {
    const leaves: TriggerEvent[] = [];
    const enters: TriggerEvent[] = [];
    const present = new Set<string>();
    for (const sub of subjects) {
      present.add(sub.id);
      const p = sub.position;
      const now =
        sub.shape.kind === "capsule"
          ? world.triggersAtCapsule(p, sub.shape)
          : world.overlapShape({ kind: "sphere", radius: sub.shape.radius }, p, [0, 0, 0, 1], { onlyTriggers: true });
      const prev = this.inside.get(sub.id) ?? new Set<string>();
      const next = new Set(now);
      for (const t of prev) if (!next.has(t)) leaves.push({ type: "leave", subjectId: sub.id, triggerId: t });
      for (const t of next) if (!prev.has(t)) enters.push({ type: "enter", subjectId: sub.id, triggerId: t });
      this.inside.set(sub.id, next);
    }
    for (const [id, set] of this.inside) {
      if (present.has(id)) continue;
      for (const t of set) leaves.push({ type: "leave", subjectId: id, triggerId: t });
      this.inside.delete(id);
    }
    return [...leaves.sort(cmp), ...enters.sort(cmp)];
  }

  /** Forget a subject, returning leave events for the triggers it was inside. */
  remove(subjectId: string): TriggerEvent[] {
    const set = this.inside.get(subjectId);
    this.inside.delete(subjectId);
    return set ? [...set].sort().map((t) => ({ type: "leave" as const, subjectId, triggerId: t })) : [];
  }

  isInside(subjectId: string, triggerId: string): boolean {
    return this.inside.get(subjectId)?.has(triggerId) ?? false;
  }

  /** Triggers a subject is currently inside (sorted). */
  triggersOf(subjectId: string): string[] {
    return [...(this.inside.get(subjectId) ?? [])].sort();
  }
}
