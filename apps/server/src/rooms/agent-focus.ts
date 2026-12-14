import type { EventEmitter } from "node:events";
import { AgentFocus } from "@buildparty/protocol";
import type { RoomBus } from "./bus.js";

/** The orchestrator hub event shape this bridge reads (see orchestrator `HubEvent`). */
interface HubLike {
  jobId: string;
  creatorId: string;
  worldId: string;
  branchId?: string;
  kind: string;
  payload: Record<string, unknown>;
}

/**
 * Forward the orchestrator's `focus` (and early `placement`) progress events to the rooms as PRIVATE `agent.focus` hints
 * (only the job creator's connections receive them). Invalid payloads are dropped. Returns an
 * unsubscribe function.
 */
export function bridgeAgentFocus(hub: EventEmitter, bus: RoomBus, now: () => number = Date.now): () => void {
  const onEvent = (e: HubLike) => {
    if (e.kind !== "focus" && e.kind !== "placement") return;
    const p = e.payload ?? {};
    // `placement` (resolved before the worker runs): a focus hint on the placeholder box.
    const placement = e.kind === "placement" ? { position: p.position, bounds: p.bounds, estimated: p.estimated === true } : undefined;
    const b = placement?.bounds as { min?: unknown; max?: unknown } | undefined;
    const parsed = AgentFocus.safeParse({
      jobId: e.jobId,
      stepId: typeof p.stepId === "string" ? p.stepId : null,
      entityIds: Array.isArray(p.entityIds) ? p.entityIds.slice(0, 32) : [],
      bounds: placement ? (b ? { min: b.min, max: b.max } : null) : (p.bounds ?? null),
      ...(placement ? { placement } : {}),
      at: now(),
    });
    if (!parsed.success) return;
    bus.agentFocus({ worldId: e.worldId, ...(typeof e.branchId === "string" ? { branchId: e.branchId } : {}), creatorId: e.creatorId, focus: parsed.data });
  };
  hub.on("event", onEvent);
  return () => hub.off("event", onEvent);
}
