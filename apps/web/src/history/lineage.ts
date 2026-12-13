/** Lineage helpers (pure): where this world came from, as the server's (redacted) tree says. */
import type { LineageNodeDto } from "@buildparty/protocol";

export interface Origin {
  kind: "fork" | "remix";
  /** Parent title, or null when the parent is private to someone else (redacted). */
  title: string | null;
  worldId: string | null;
  revision: number | null;
  releaseId: string | null;
}

function walk(node: LineageNodeDto, parent: LineageNodeDto | null, visit: (n: LineageNodeDto, p: LineageNodeDto | null) => boolean): boolean {
  if (visit(node, parent)) return true;
  for (const c of node.children) if (walk(c, node, visit)) return true;
  return false;
}

/** "Forked from …" for the node marked `current` (null for an origin world). */
export function originOf(root: LineageNodeDto): Origin | null {
  let out: Origin | null = null;
  walk(root, null, (n, p) => {
    if (!n.current) return false;
    if (p && n.kind !== "origin") {
      out = {
        kind: n.kind,
        title: p.redacted ? null : p.title,
        worldId: p.redacted ? null : p.worldId,
        revision: n.from?.revision ?? null,
        releaseId: n.from?.releaseId ?? null,
      };
    }
    return true;
  });
  return out;
}

export function countNodes(root: LineageNodeDto): number {
  let n = 0;
  walk(root, null, () => {
    n++;
    return false;
  });
  return n;
}

export function originLine(o: Origin): string {
  const verb = o.kind === "remix" ? "Remixed from" : "Forked from";
  const what = o.title ? `“${o.title}”` : "a private world";
  return `${verb} ${what}${o.revision !== null ? ` at version ${o.revision}` : ""}`;
}
