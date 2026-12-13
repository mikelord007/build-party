/**
 * Wiring for the orchestrator's `requestAlternatives` tool: the alternatives service registered
 * for a `Workspaces` instance (one per world server), so the tool can reach it from its ExecCtx
 * without new orchestrator plumbing.
 */
import type { AlternativesService } from "./service.js";

const byWorkspaces = new WeakMap<object, AlternativesService>();

export function registerAlternatives(workspaces: object, service: AlternativesService): void {
  byWorkspaces.set(workspaces, service);
}

export function alternativesFor(workspaces: object): AlternativesService | null {
  return byWorkspaces.get(workspaces) ?? null;
}
