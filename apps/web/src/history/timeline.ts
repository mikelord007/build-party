/**
 * History timeline model (spec 7.3), pure and unit-tested: merges the server's revisions with its
 * named saves, collapses runs of small changes by one author, filters and groups by day.
 */
import type { SaveDto } from "@buildparty/protocol";
import type { RevisionRow } from "../branching/api";

export type HistoryFilter = "all" | "named" | "mine" | "agents";

export interface TimelineRow {
  /** Stable key (revision number as text). */
  key: string;
  revision: number;
  revisionId: string;
  /** Named save title, or the revision's own summary. */
  title: string;
  /** Revision summary from the server (always kept, even when named). */
  summary: string;
  named: SaveDto | null;
  /** Every save pointing at this revision (a named save and its checkpoints). */
  saves: SaveDto[];
  author: { userId: string; displayName: string; colour: string | null } | null;
  viaAgent: boolean;
  at: number;
  thumbnail: string | null;
  /** Revisions folded into this row ("6 small changes"), newest first, including this one. */
  folded: TimelineRow[];
  isHead: boolean;
}

const AGENT_LABEL = /^(agent|your agent)\b|\(agent\)/i;

/**
 * Player-facing wording for server revision labels (review P1-19, P2-21): "version", never
 * "revision", and no "(generated)" note. The server labels are kept as they are for Behind the world.
 */
export function playerLabel(label: string): string {
  return label
    .replace(/\s*\(generated\)/gi, "")
    .replace(/\brevision(s?)\b/g, "version$1")
    .replace(/\bRevision(s?)\b/g, "Version$1")
    .trim();
}

/**
 * Made by an agent? The server's `via` (revision or author) when sent; older servers only label
 * agent revisions, so fall back to the label.
 */
export function viaAgentOf(r: Pick<RevisionRow, "via" | "author" | "label">): boolean {
  const via = r.via ?? r.author?.via;
  if (via) return via === "agent";
  return AGENT_LABEL.test(r.label ?? "");
}

function summaryOf(r: RevisionRow): string {
  if (r.label) return playerLabel(r.label);
  return r.revision === 1 ? "World created" : "Change";
}

/**
 * Rows newest first. `saves` may point at revisions outside `revisions` (older pages): those are
 * ignored here (they show once their page is loaded).
 */
export function buildTimeline(revisions: readonly RevisionRow[], saves: readonly SaveDto[], head: number): TimelineRow[] {
  const byRev = new Map<number, SaveDto[]>();
  for (const s of saves) {
    const list = byRev.get(s.revision) ?? [];
    list.push(s);
    byRev.set(s.revision, list);
  }
  return [...revisions]
    .sort((a, b) => b.revision - a.revision)
    .map((r) => {
      const list = (byRev.get(r.revision) ?? []).slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      const named = list.find((s) => s.kind === "named_save") ?? null;
      const summary = summaryOf(r);
      return {
        key: String(r.revision),
        revision: r.revision,
        revisionId: r.revisionId,
        title: named ? named.label : summary,
        summary,
        named,
        saves: list,
        author: r.author ? { userId: r.author.userId, displayName: r.author.displayName, colour: r.author.colour ?? null } : null,
        viaAgent: viaAgentOf(r),
        at: Date.parse(r.createdAt),
        thumbnail: r.thumbnail?.url ?? named?.thumbnail?.url ?? null,
        folded: [],
        isHead: r.revision === head,
      };
    });
}

/**
 * Spec 7.3: consecutive small revisions by the same author within 2 minutes collapse into one row
 * with a count. Named, head and first revisions never fold.
 */
export function collapseSmall(rows: readonly TimelineRow[], windowMs = 120_000): TimelineRow[] {
  const out: TimelineRow[] = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    const foldable = (x: TimelineRow) => !x.named && !x.isHead && x.revision > 1;
    if (prev && foldable(prev) && foldable(r) && prev.author?.userId === r.author?.userId && prev.viaAgent === r.viaAgent) {
      const oldest = prev.folded.length ? prev.folded[prev.folded.length - 1]! : prev;
      if (Math.abs(oldest.at - r.at) <= windowMs) {
        const group = prev.folded.length ? prev.folded : [prev];
        out[out.length - 1] = { ...prev, folded: [...group, r] };
        continue;
      }
    }
    out.push(r);
  }
  return out;
}

export function filterTimeline(rows: readonly TimelineRow[], filter: HistoryFilter, me: string): TimelineRow[] {
  switch (filter) {
    case "named":
      return rows.filter((r) => r.named);
    case "mine":
      return rows.filter((r) => r.author?.userId === me);
    case "agents":
      return rows.filter((r) => r.viaAgent);
    default:
      return [...rows];
  }
}

export function dayLabel(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return "Today";
  if (d.toDateString() === new Date(now - 86_400_000).toDateString()) return "Yesterday";
  return `${d.getDate()} ${d.toLocaleString("en-GB", { month: "short" })}`;
}

export function groupByDay(rows: readonly TimelineRow[], now: number): { day: string; rows: TimelineRow[] }[] {
  const out: { day: string; rows: TimelineRow[] }[] = [];
  for (const r of rows) {
    const day = dayLabel(r.at, now);
    const g = out[out.length - 1];
    if (g?.day === day) g.rows.push(r);
    else out.push({ day, rows: [r] });
  }
  return out;
}

/** "Maya's agent", "Maya", or "Build Party" for system revisions. */
export function authorLine(r: TimelineRow, me: string): string {
  const name = r.author ? (r.author.userId === me ? "You" : r.author.displayName) : "Build Party";
  if (r.viaAgent) return r.author?.userId === me ? "Your agent" : `${name}'s agent`;
  return name;
}

/** Default name for a named save, from recent activity (spec 7.2 "After the drawbridge"). */
export function suggestSaveName(rows: readonly TimelineRow[]): string {
  const recent = rows.find((r) => !r.named && r.revision > 1);
  if (!recent) return "First version";
  const s = recent.summary.replace(/^(Add|Build|Place|Make)(ed)?\s+/i, "").trim();
  return `After ${s.charAt(0).toLowerCase()}${s.slice(1)}`.slice(0, 80);
}
