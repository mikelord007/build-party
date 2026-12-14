/**
 * Inspector helpers: plain names and one-line descriptions for the built-in behaviours (procgen
 * `BUILTIN_BEHAVIOURS`), their key parameters as short readable pairs, and a per-object change list
 * derived from the operations this client holds (there is no per-entity history route on the server).
 */
import type { AppliedOperation, BehaviourInstance } from "@buildparty/protocol";

const BEHAVIOURS: Record<string, { name: string; description: string }> = {
  drawbridge: { name: "Drawbridge", description: "Lowers and raises when someone uses it." },
  hinge: { name: "Hinge", description: "Swings open and shut, like a door or a gate." },
  spin: { name: "Spins", description: "Turns round and round on its own." },
  swing: { name: "Swings", description: "Swings back and forth like a pendulum." },
  mover: { name: "Moves", description: "Travels back and forth along a path." },
  bob: { name: "Bobs", description: "Floats gently up and down." },
  checkpoint: { name: "Checkpoint", description: "A race gate. Racers pass the gates in order." },
  startGrid: { name: "Start grid", description: "Where racers line up when a round starts." },
  respawn: { name: "Respawn point", description: "Players who fall come back here." },
  spawnPoint: { name: "Spawn point", description: "Players appear here when they join." },
  pickup: { name: "Pickup", description: "Players can collect it." },
  chest: { name: "Treasure chest", description: "Opens when a player uses it. Counts in treasure hunts." },
  mount: { name: "Rideable", description: "Players can climb on and ride it." },
  vehicle: { name: "Vehicle", description: "Players can get in and drive it." },
  crop: { name: "Crop", description: "Grows in stages and can be harvested." },
  ride: { name: "Fairground ride", description: "Players take a seat and ride along." },
  light: { name: "Light", description: "Gives off light." },
  interact: { name: "Interactive", description: "Does something when a player uses it." },
};

/** "maxSpeed" -> "Max speed". */
export function humanise(key: string): string {
  const words = key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

function formatValue(v: unknown): string | null {
  if (typeof v === "number") return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : null;
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return v.length > 24 ? `${v.slice(0, 23)}…` : v;
  if (Array.isArray(v)) return v.every((x) => typeof x === "number") && v.length <= 3 ? v.map((x) => Math.round((x as number) * 100) / 100).join(", ") : `${v.length} items`;
  return null;
}

export interface BehaviourInfo {
  key: string;
  name: string;
  description: string;
  enabled: boolean;
  params: { label: string; value: string }[];
}

/** Readable summary of a behaviour instance (instance keys default to the builtin name: `spin`, `spin-2`). */
export function behaviourInfo(b: Pick<BehaviourInstance, "key" | "params" | "enabled">, maxParams = 4): BehaviourInfo {
  const base = b.key.replace(/[-_]?\d+$/, "");
  const known = BEHAVIOURS[b.key] ?? BEHAVIOURS[base];
  const params: { label: string; value: string }[] = [];
  for (const [k, v] of Object.entries(b.params ?? {})) {
    const value = formatValue(v);
    if (value === null) continue;
    params.push({ label: humanise(k), value });
    if (params.length >= maxParams) break;
  }
  return { key: b.key, name: known?.name ?? humanise(b.key), description: known?.description ?? "A custom behaviour.", enabled: b.enabled, params };
}

export interface EntityChange {
  operationId: string;
  revision: number;
  label: string;
  userId: string;
  via: string;
  at: number | null;
  kind: "created" | "changed" | "moved" | "deleted" | "behaviour" | "undo" | "redo";
}

/** Operations (newest first) whose records touch `entityId`. */
export function entityChanges(history: readonly AppliedOperation[], entityId: string, limit = 20): EntityChange[] {
  const out: EntityChange[] = [];
  for (let i = history.length - 1; i >= 0 && out.length < limit; i--) {
    const op = history[i]!;
    let kind: EntityChange["kind"] | null = null;
    for (const r of op.records) {
      if (r.op === "add" && r.entity.id === entityId) kind = "created";
      else if (r.op === "delete" && r.entities.some((e) => e.id === entityId)) kind = "deleted";
      else if (r.op === "move" && r.id === entityId) kind ??= "moved";
      else if (r.op === "set" && r.id === entityId) kind = kind === "created" || kind === "deleted" ? kind : "changed";
      else if ((r.op === "behaviour.attach" || r.op === "behaviour.detach") && r.id === entityId) kind ??= "behaviour";
    }
    if (!kind) continue;
    if (op.compensates) kind = op.compensates.kind === "redo" ? "redo" : "undo";
    out.push({ operationId: op.operationId, revision: op.revision, label: op.label, userId: op.actor.userId, via: op.actor.via, at: op.timestamp ?? null, kind });
  }
  return out;
}
