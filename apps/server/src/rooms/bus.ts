import type { AgentFocus, AttributedProposal, PlayerProfileUpdate, Role } from "@buildparty/protocol";
import type { CommitAsset, OpResult } from "../commit/commit-service.js";
import type { BranchHostRegistry, JobProgressPayload, JobSummary } from "../commit/registry.js";

export type WorldBusEvent =
  | { type: "membership"; worldId: string; userId: string; role: Role | null }
  | { type: "worldDeleted"; worldId: string }
  | { type: "sessionsRevoked"; userId: string; sessionIds: string[] | "all"; exceptSessionId?: string }
  /** A user changed their name / colour / avatar: every room they are in updates their player. */
  | { type: "profile"; profile: PlayerProfileUpdate }
  /** Private focus hint for the job creator's own connections (draft rooms of that world). */
  | { type: "agentFocus"; worldId: string; branchId?: string; creatorId: string; focus: AgentFocus };

/**
 * In-process bus between the HTTP API / job orchestrator and the rooms.
 * - API -> rooms: membership and role changes, world deletion and session revocation take effect
 *   immediately for connected clients (role push or kick).
 * - Orchestrator -> rooms: private `job.progress` for the requesting user, shared prompt-free job
 *   summaries, and agent proposals, which go through the SAME commit path as manual edits.
 */
export class RoomBus {
  private readonly listeners = new Set<(e: WorldBusEvent) => void>();

  constructor(private readonly registry: BranchHostRegistry) {}

  subscribe(fn: (e: WorldBusEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  publish(e: WorldBusEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch {
        /* a broken room must not break the API */
      }
    }
  }

  membershipChanged(worldId: string, userId: string, role: Role | null): void {
    this.publish({ type: "membership", worldId, userId, role });
  }

  worldDeleted(worldId: string): void {
    this.publish({ type: "worldDeleted", worldId });
  }

  sessionsRevoked(userId: string, sessionIds: string[] | "all", exceptSessionId?: string): void {
    this.publish({ type: "sessionsRevoked", userId, sessionIds, ...(exceptSessionId ? { exceptSessionId } : {}) });
  }

  /** Live profile change (name / colour / avatar): pushed to everyone in the user's rooms. */
  profileChanged(profile: PlayerProfileUpdate): void {
    this.publish({ type: "profile", profile });
  }

  /**
   * Private agent focus hint: delivered as `agent.focus` ONLY to `creatorId`'s connections in the
   * draft room(s) of `worldId` (and `branchId` when given); never broadcast.
   */
  agentFocus(a: { worldId: string; branchId?: string; creatorId: string; focus: AgentFocus }): void {
    this.publish({ type: "agentFocus", worldId: a.worldId, ...(a.branchId ? { branchId: a.branchId } : {}), creatorId: a.creatorId, focus: a.focus });
  }

  /** Private progress for the job's creator (delivered only to that user's clients). */
  jobProgress(worldId: string, branchId: string, creatorId: string, progress: JobProgressPayload): boolean {
    const host = this.registry.get(worldId, branchId);
    host?.emit({ type: "jobProgress", creatorId, progress });
    return host !== undefined;
  }

  /** Shared, prompt-free summary (null removes it). */
  jobSummary(worldId: string, branchId: string, jobId: string, summary: JobSummary | null): boolean {
    const host = this.registry.get(worldId, branchId);
    host?.emit({ type: "jobSummary", jobId, summary });
    return host !== undefined;
  }

  /**
   * Submit agent proposals (already attributed to the requesting user with `via: "agent"` and the
   * job id) through the commit service; committed operations are broadcast like manual edits.
   */
  async submitProposals(worldId: string, branchId: string, proposals: AttributedProposal[], assets?: CommitAsset[]): Promise<OpResult[]> {
    const host = await this.registry.acquire(worldId, branchId);
    try {
      return await host.commit(proposals, assets);
    } finally {
      await this.registry.release(host);
    }
  }
}
