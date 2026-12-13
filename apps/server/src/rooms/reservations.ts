import type { AABB, Change, ReservationTarget } from "@buildparty/protocol";
import { terrainRegionBounds } from "@buildparty/protocol";

export interface Reservation {
  reservationId: string;
  holder: string;
  purpose: "drag" | "terrain" | "agent";
  ids: Set<string>;
  region: AABB | null;
  expiresAt: number;
}

/** Largest region one reservation may cover (m per axis): reservations are never whole-world. */
export const MAX_RESERVATION_EXTENT = 128;
export const MAX_RESERVATIONS_PER_USER = 8;

export type AcquireResult = { ok: true; reservation: Reservation } | { ok: false; reason: "conflict" | "tooLarge" | "tooMany" | "notHolder"; conflictWith?: Reservation };

function overlaps(a: AABB, b: AABB): boolean {
  return a.min[0] <= b.max[0] && a.max[0] >= b.min[0] && a.min[1] <= b.max[1] && a.max[1] >= b.min[1] && a.min[2] <= b.max[2] && a.max[2] >= b.min[2];
}

/**
 * Short, renewable, auto-expiring soft locks (drag / terrain brush / agent work area). They are
 * advisory for the holder's own client and binding for everyone else: a proposal that touches an
 * entity (or a terrain region) another user has reserved is rejected with `reserved`.
 */
export class ReservationBook {
  private readonly byId = new Map<string, Reservation>();

  all(): Reservation[] {
    return [...this.byId.values()];
  }

  get(id: string): Reservation | undefined {
    return this.byId.get(id);
  }

  acquire(holder: string, req: { reservationId: string; purpose: Reservation["purpose"]; target: ReservationTarget; ttlMs: number }, now: number): AcquireResult {
    const existing = this.byId.get(req.reservationId);
    if (existing && existing.holder !== holder) return { ok: false, reason: "notHolder", conflictWith: existing };
    if (!existing && this.all().filter((r) => r.holder === holder && r.expiresAt > now).length >= MAX_RESERVATIONS_PER_USER) return { ok: false, reason: "tooMany" };
    const ids = new Set(req.target.kind === "entities" ? req.target.ids : []);
    const region = req.target.kind === "region" ? req.target.region : null;
    if (region) {
      for (let i = 0; i < 3; i++) if ((region.max[i] as number) - (region.min[i] as number) > MAX_RESERVATION_EXTENT) return { ok: false, reason: "tooLarge" };
    }
    for (const r of this.byId.values()) {
      if (r.holder === holder || r.expiresAt <= now) continue;
      if ([...ids].some((id) => r.ids.has(id)) || (region && r.region && overlaps(region, r.region))) return { ok: false, reason: "conflict", conflictWith: r };
    }
    const reservation: Reservation = { reservationId: req.reservationId, holder, purpose: req.purpose, ids, region, expiresAt: now + req.ttlMs };
    this.byId.set(req.reservationId, reservation);
    return { ok: true, reservation };
  }

  renew(holder: string, id: string, ttlMs: number, now: number): Reservation | null {
    const r = this.byId.get(id);
    if (!r || r.holder !== holder || r.expiresAt <= now) return null;
    r.expiresAt = now + ttlMs;
    return r;
  }

  release(holder: string, id: string): Reservation | null {
    const r = this.byId.get(id);
    if (!r || r.holder !== holder) return null;
    this.byId.delete(id);
    return r;
  }

  releaseAll(holder: string): Reservation[] {
    const out = this.all().filter((r) => r.holder === holder);
    for (const r of out) this.byId.delete(r.reservationId);
    return out;
  }

  /** Remove and return reservations that expired. */
  expire(now: number): Reservation[] {
    const out = this.all().filter((r) => r.expiresAt <= now);
    for (const r of out) this.byId.delete(r.reservationId);
    return out;
  }

  /**
   * First live reservation held by someone other than `userId` that the changes touch: entity ids
   * (targets, parents of adds) or terrain edits overlapping a reserved region. `positionOf` gives
   * an entity's world position for region checks.
   */
  blocking(userId: string, changes: readonly Change[], now: number, positionOf: (id: string) => readonly number[] | null): Reservation | null {
    const live = this.all().filter((r) => r.holder !== userId && r.expiresAt > now);
    if (live.length === 0) return null;
    const ids = new Set<string>();
    const rects: [number, number, number, number][] = [];
    for (const c of changes) {
      switch (c.op) {
        case "add":
          if ("entity" in c) {
            ids.add(c.entity.id);
            if (c.entity.parent) ids.add(c.entity.parent);
          } else {
            ids.add(c.id);
            if (c.parent) ids.add(c.parent);
          }
          break;
        case "set":
        case "delete":
        case "behaviour.attach":
        case "behaviour.detach":
          ids.add(c.id);
          break;
        case "move":
          ids.add(c.id);
          if (c.parent) ids.add(c.parent);
          break;
        case "terrain.edit":
          rects.push(terrainRegionBounds(c.edit.region));
          break;
        default:
          break;
      }
    }
    for (const r of live) {
      for (const id of ids) if (r.ids.has(id)) return r;
      if (r.region) {
        const reg = r.region;
        for (const id of ids) {
          const p = positionOf(id);
          if (p && (p[0] as number) >= reg.min[0] && (p[0] as number) <= reg.max[0] && (p[1] as number) >= reg.min[1] && (p[1] as number) <= reg.max[1] && (p[2] as number) >= reg.min[2] && (p[2] as number) <= reg.max[2]) return r;
        }
        for (const [x0, z0, x1, z1] of rects) if (x0 <= reg.max[0] && x1 >= reg.min[0] && z0 <= reg.max[2] && z1 >= reg.min[2]) return r;
      }
    }
    return null;
  }
}
