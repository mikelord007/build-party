/**
 * The selection context a prompt is frozen with (spec 4.4). The engine captures camera, ray, pose
 * and the chips; here the transient hover is reconciled with the chips so "here" always means what
 * the user marked, never wherever the mouse happened to rest when they pressed Enter:
 *
 * - a marked spot (Mark a spot) becomes the hit point (with its surface normal);
 * - object / group / area chips without a spot: no hit, the agent uses the selection or region;
 * - no chips at all: no hit, the agent uses the avatar's position and facing (implicit "here").
 *
 * The result goes through the protocol's `freezeSelection` (validated + deep-frozen), and is what the
 * job keeps even if the user walks away or changes the selection afterwards.
 */
import { freezeSelection, type SelectionContext } from "@buildparty/protocol";
import type { Target } from "../engine/targets";
import type { Box, Vec3 } from "./types";

export function freezeForSubmit(captured: Readonly<SelectionContext>, targets: readonly Target[]): Readonly<SelectionContext> {
  const spots = targets.filter((t): t is Extract<Target, { kind: "spot" }> => t.kind === "spot");
  const spot = spots[spots.length - 1];
  const hit: SelectionContext["hit"] = spot ? { point: [...spot.point] as Vec3, normal: [...spot.normal] as Vec3, kind: "terrain", entityId: null } : null;
  const plain = JSON.parse(JSON.stringify(captured)) as SelectionContext;
  return freezeSelection({ ...plain, hit, markedGround: spot ? ([...spot.point] as Vec3) : plain.markedGround });
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function boxAround(p: readonly number[], half: number, height = 6): Box {
  return { min: [r2(p[0]! - half), r2(p[1]! - 1), r2(p[2]! - half)], max: [r2(p[0]! + half), r2(p[1]! + height), r2(p[2]! + half)] };
}

export function unionBoxes(boxes: readonly Box[]): Box | null {
  if (!boxes.length) return null;
  const min = [0, 1, 2].map((i) => Math.min(...boxes.map((b) => b.min[i]!)));
  const max = [0, 1, 2].map((i) => Math.max(...boxes.map((b) => b.max[i]!)));
  return { min, max };
}

/**
 * Where a job will work, from its frozen selection: the painted region, the marked spot, the
 * selected objects, or a few metres in front of the avatar. Used for the in-world work area until
 * the job reports real bounds (`focus` / `preview` events).
 */
/** Half footprint assumed for a build before the server reports where it goes. */
const PLACEHOLDER_HALF = 3;

export function targetArea(sel: Readonly<SelectionContext>, boundsOf: (id: string) => Box | null): Box | null {
  if (sel.paintedRegion) {
    const b = sel.paintedRegion.bounds;
    const y = sel.markedGround?.[1] ?? sel.hit?.point[1] ?? sel.player?.position[1] ?? 0;
    return { min: [b.min[0], y - 1, b.min[2]], max: [b.max[0], y + 6, b.max[2]] };
  }
  const p = sel.hit?.point ?? sel.markedGround;
  if (p) return boxAround(p, 6);
  const boxes = sel.selected.map((s) => boundsOf(s.id)).filter((b): b is Box => !!b);
  const u = unionBoxes(boxes);
  if (u) return { min: u.min.map((v, i) => (i === 1 ? v : v - 1)), max: u.max.map((v, i) => (i === 1 ? v : v + 1)) };
  if (sel.player) {
    // The server's rule for an implicit "here": the build's centre goes half its footprint + 6 m
    // along the avatar's facing. The footprint is unknown until the plan, so assume a 6 m one: the
    // placeholder then sits in front of the avatar (9 m out, 6 m wide), never on top of it.
    const yaw = (sel.player.facingYawDeg * Math.PI) / 180;
    const ahead = [sel.player.position[0] + Math.sin(yaw) * (PLACEHOLDER_HALF + 6), sel.player.position[1], sel.player.position[2] + Math.cos(yaw) * (PLACEHOLDER_HALF + 6)];
    return boxAround(ahead, PLACEHOLDER_HALF);
  }
  return null;
}

export function boxCentre(b: Box): Vec3 {
  return [(b.min[0]! + b.max[0]!) / 2, (b.min[1]! + b.max[1]!) / 2, (b.min[2]! + b.max[2]!) / 2];
}

/** A valid AABB for presence (min <= max on every axis, finite). */
export function sanitiseBox(b: Box | null): { min: Vec3; max: Vec3 } | null {
  if (!b || b.min.length < 3 || b.max.length < 3) return null;
  const min = [0, 1, 2].map((i) => Math.min(b.min[i]!, b.max[i]!)) as Vec3;
  const max = [0, 1, 2].map((i) => Math.max(b.min[i]!, b.max[i]!)) as Vec3;
  if (![...min, ...max].every(Number.isFinite)) return null;
  return { min, max };
}
