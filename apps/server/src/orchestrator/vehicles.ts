/**
 * "Anything with wheels is drivable": a deterministic plan rule applied after the planning turn.
 * When a plan builds an object whose name (composeShapes), prompt (generateModel) or prefab names a
 * vehicle (simulation `classifyVehicle`) and attaches no ride behaviour to it, the rule adds the
 * `vehicle` built-in on that step (kind from the vocabulary; the executor derives the seat from the
 * object's bounds), so it does not depend on the model remembering. A creature-style friendlyMount
 * template aimed at a built vehicle becomes the vehicle behaviour. A placed horse gets friendlyMount.
 */
import { classifyVehicle, type VehicleKind, vehiclePreset } from "@buildparty/simulation";
import { type Plan, type PlanStep, STEP_ID_RE } from "./plan.js";

/** Library prefabs that already carry the vehicle behaviour (procgen `vehicle` recipe). */
const DRIVABLE_PREFABS = new Set(["kart", "hover-kart", "boat", "spaceship", "submarine"]);
/** Library creatures the friendlyMount template rides by default. */
const RIDDEN_PREFABS: Record<string, "horse"> = { horse: "horse" };

function argsOf(s: PlanStep): Record<string, unknown> | null {
  try {
    const v = JSON.parse(s.argsJson) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What a build step makes, when it is something you ride. */
function rideOf(s: PlanStep): { kind: VehicleKind; name: string } | { creature: "horse"; name: string } | null {
  const a = argsOf(s);
  if (!a) return null;
  const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  if (s.tool === "composeShapes") {
    const kind = classifyVehicle(str("name"));
    return kind ? { kind, name: str("name") } : null;
  }
  if (s.tool === "generateModel") {
    const kind = classifyVehicle(str("prompt"));
    return kind ? { kind, name: kind.replace("-", " ") } : null;
  }
  if (s.tool === "placePrefab") {
    const prefab = str("prefab");
    const creature = RIDDEN_PREFABS[prefab];
    if (creature) return { creature, name: str("name") || prefab };
    if (DRIVABLE_PREFABS.has(prefab)) return null;
    const kind = classifyVehicle(str("name"));
    return kind ? { kind, name: str("name") } : null;
  }
  return null;
}

/** Does `target` aim at step `id` (`step:<id>` or `step:<id>#anchor`)? */
function targets(target: unknown, id: string): boolean {
  return typeof target === "string" && (target === `step:${id}` || target.startsWith(`step:${id}#`));
}

function freshId(base: string, taken: Set<string>): string {
  const root = base.replace(/[^a-z0-9-]/g, "").replace(/^[^a-z]+/, "").slice(0, 20) || "ride";
  let id = root;
  for (let i = 2; taken.has(id) || !STEP_ID_RE.test(id); i++) id = `${root.slice(0, 20)}-${i}`;
  taken.add(id);
  return id;
}

export interface VehicleRuleResult {
  plan: Plan;
  /** Step ids the rule added or rewrote. */
  added: string[];
  /** Vehicle kinds made drivable (for the reply). */
  kinds: VehicleKind[];
}

const VERB = { drive: "drive", ride: "ride", sail: "sail", fly: "fly" } as const;

/** Apply the rule; returns the plan unchanged (same object) when nothing needed adding. */
export function ensureDrivableVehicles(plan: Plan): VehicleRuleResult {
  if (plan.steps.length === 0) return { plan, added: [], kinds: [] };
  const steps = [...plan.steps];
  const taken = new Set(steps.map((s) => s.id));
  const added: string[] = [];
  const kinds: VehicleKind[] = [];
  let creatures = 0;
  for (const build of plan.steps) {
    const ride = rideOf(build);
    if (!ride) continue;
    // Existing ride behaviour on this step's object?
    const idx = steps.findIndex((s) => {
      if (s.tool !== "attachBehaviour") return false;
      const a = argsOf(s);
      if (!a || !targets(a["target"], build.id)) return false;
      if (a["template"] === "friendlyMount") return true;
      const b = a["behaviour"] as { kind?: unknown } | undefined;
      return b?.kind === "vehicle" || b?.kind === "mount";
    });
    if ("creature" in ride) {
      if (idx >= 0) continue;
      if (steps.length >= 24) break;
      const id = freshId(`ride-${build.id}`, taken);
      steps.push({ id, tool: "attachBehaviour", label: `Making the ${ride.name.toLowerCase()} rideable`.slice(0, 120), argsJson: JSON.stringify({ template: "friendlyMount", target: `step:${build.id}`, args: [{ name: "kind", valueJson: JSON.stringify(ride.creature) }] }), dependsOn: [build.id], waitFor: null });
      added.push(id);
      creatures++;
      continue;
    }
    const verb = vehiclePreset(ride.kind)?.verb ?? "drive";
    const args = JSON.stringify({ target: `step:${build.id}`, key: "vehicle", behaviour: { kind: "vehicle", params: { kind: ride.kind } } });
    const label = `Making the ${ride.name.toLowerCase() || ride.kind} ${verb === "drive" ? "drivable" : verb === "sail" ? "sailable" : verb === "fly" ? "flyable" : "rideable"}`.slice(0, 120);
    if (idx >= 0) {
      const cur = steps[idx]!;
      const a = argsOf(cur)!;
      const b = a["behaviour"] as { kind?: unknown; params?: Record<string, unknown> } | undefined;
      if (b?.kind === "vehicle") {
        // Keep the model's step; fill in the kind when it left it out.
        if (typeof b.params?.["kind"] !== "string") {
          steps[idx] = { ...cur, argsJson: JSON.stringify({ ...a, behaviour: { ...b, params: { ...(b.params ?? {}), kind: ride.kind } } }) };
          added.push(cur.id);
        }
        const given = b.params?.["kind"];
        if (typeof given === "string" && vehiclePreset(given)) {
          kinds.push(given as VehicleKind);
          continue;
        }
      } else {
        // Creature mount / friendlyMount aimed at a built vehicle: the vehicle behaviour instead.
        steps[idx] = { ...cur, label, argsJson: args, dependsOn: cur.dependsOn.includes(build.id) ? cur.dependsOn : [...cur.dependsOn, build.id] };
        added.push(cur.id);
      }
      kinds.push(ride.kind);
      continue;
    }
    if (steps.length >= 24) break;
    const id = freshId(`drive-${build.id}`, taken);
    steps.push({ id, tool: "attachBehaviour", label, argsJson: args, dependsOn: [build.id], waitFor: null });
    added.push(id);
    kinds.push(ride.kind);
  }
  // Honest reply: say how to get on (also when the model attached the behaviour but did not say so).
  let reply = plan.reply;
  if ((kinds.length || creatures) && !/\bE\b|hop on|press e/i.test(reply)) {
    const v = kinds.length ? VERB[vehiclePreset(kinds[0])?.verb ?? "drive"] : "ride";
    const tail = ` Hop on with E to ${v} it.`;
    if (reply.length + tail.length <= 400) reply = `${reply.trimEnd()}${tail}`;
  }
  if (added.length === 0 && reply === plan.reply) return { plan, added, kinds };
  return { plan: { ...plan, reply, steps }, added, kinds };
}
