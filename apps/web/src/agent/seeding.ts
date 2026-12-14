/**
 * "Loading agents": the gap between opening a world created from a prompt and its first agent job
 * existing (the server plans the world with the AI after the world opens; up to ~35 s). Home marks
 * the world when the server's creation steps say the agent step is still pending; the world HUD then
 * shows "Waking up your agents…" and "Planning your world…" with an indeterminate bar until a job
 * appears (or the mark expires).
 */
import { useEffect, useState } from "react";
import type { WorldCreateStep } from "@buildparty/protocol";

const KEY = "bp.seeding.v1";
/** Give up on the status after this long: something went wrong, and the Progress tab says what. */
const MAX_MS = 120_000;
/** "Waking up your agents…" for the first seconds in the world, then "Planning your world…". */
const WAKING_MS = 4_000;

interface Mark {
  worldId: string;
  createdAt: number;
  /** The server's own words for the pending agent step, when it sent them. */
  label: string | null;
  detail: string | null;
}

/** Home: remember that this world's agents start after it opens (the server's `agent` step is pending). */
export function markSeeding(worldId: string, steps: readonly WorldCreateStep[] | undefined): void {
  const agent = steps?.find((s) => s.key === "agent");
  if (!agent || agent.status !== "pending") return;
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ worldId, createdAt: Date.now(), label: agent.label, detail: agent.detail } satisfies Mark));
  } catch {
    /* storage unavailable: no status, nothing else breaks */
  }
}

function readMark(worldId: string): Mark | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const m = JSON.parse(raw) as Mark;
    if (m.worldId !== worldId || Date.now() - m.createdAt > MAX_MS) return null;
    return m;
  } catch {
    return null;
  }
}

function clearMark(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export interface SeedingStatus {
  phase: "waking" | "planning";
  title: string;
  line: string;
}

/** The status to show while the world's first agent jobs are being planned, or null. */
export function useSeeding(worldId: string | null, hasJobs: boolean): SeedingStatus | null {
  const [mark, setMark] = useState<Mark | null>(() => (worldId ? readMark(worldId) : null));
  const [arrivedAt] = useState(() => Date.now());
  const [, tick] = useState(0);
  useEffect(() => {
    if (!mark) return;
    if (hasJobs) {
      clearMark();
      setMark(null);
      return;
    }
    const t = setInterval(() => {
      if (Date.now() - mark.createdAt > MAX_MS) {
        clearMark();
        setMark(null);
      } else tick((n) => n + 1);
    }, 1000);
    return () => clearInterval(t);
  }, [mark, hasJobs]);
  if (!mark || hasJobs) return null;
  const waking = Date.now() - arrivedAt < WAKING_MS;
  return waking
    ? { phase: "waking", title: "Waking up your agents…", line: "They'll start building in a moment." }
    : { phase: "planning", title: "Planning your world…", line: mark.detail ?? "Your agents are deciding what to build first. This can take up to half a minute." };
}
