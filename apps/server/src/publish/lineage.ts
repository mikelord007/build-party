/**
 * Lineage trees (forks and remixes) with exact versions.
 *
 * Privacy decision: a node the caller cannot see is returned as a REDACTED PLACEHOLDER
 * (`redacted: true`, `worldId: null`, title "Private world", no creator, no releases, no revision
 * id) instead of being omitted, so the tree shape stays truthful (e.g. "remixed from something
 * private") without leaking ids, titles or versions. A node is visible when the caller can open
 * the world (member, or link/public world); a world the caller cannot open but which has a live
 * public/link release is shown through that release only (no world id).
 */
import type { LineageNodeExtDto } from "@buildparty/protocol";
import type { Queryable } from "../db/db.js";
import { resolveWorldAccess } from "../worlds/authorize.js";

interface LinRow {
  child: string;
  kind: "fork" | "remix";
  source: string;
  rev: number;
  rid: string | null;
  rel: string | null;
  cp: string | null;
}

const MAX_NODES = 200;

export async function lineageTree(q: Queryable, worldId: string, userId: string): Promise<{ root: LineageNodeExtDto; nodes: number }> {
  // Walk up to the origin (bounded; lineage can never cycle, but be defensive).
  let root = worldId;
  const up = new Set<string>([worldId]);
  for (let i = 0; i < 64; i++) {
    const r = await q.query<{ s: string }>(`SELECT source_world_id AS s FROM lineage WHERE child_world_id = $1 LIMIT 1`, [root]);
    const s = r.rows[0]?.s;
    if (!s || up.has(s)) break;
    up.add(s);
    root = s;
  }
  let count = 0;
  const build = async (id: string, from: LinRow | null, parentVisible: boolean, parentShown: boolean): Promise<LineageNodeExtDto> => {
    count += 1;
    const access = await resolveWorldAccess(q, id, userId);
    const w = await q.query<{ title: string; owner: string | null; createdAt: Date }>(`SELECT w.title, u.display_name AS owner, w.created_at AS "createdAt" FROM worlds w LEFT JOIN users u ON u.id = w.owner_id WHERE w.id = $1`, [id]);
    const pubRel = await q.query<{ id: string; revision: number; title: string; remix: string }>(
      access
        ? `SELECT id, revision, title, remix FROM releases WHERE world_id = $1 AND unpublished_at IS NULL AND (visibility IN ('public', 'link') OR $2::boolean) ORDER BY published_at`
        : `SELECT id, revision, title, remix FROM releases WHERE world_id = $1 AND unpublished_at IS NULL AND visibility IN ('public', 'link') AND $2::boolean IS NOT NULL ORDER BY published_at`,
      [id, access?.membership ? true : false],
    );
    const visible = access !== null;
    const viaRelease = !visible && pubRel.rows.length > 0;
    const kids = await q.query<LinRow>(
      `SELECT child_world_id AS child, kind, source_world_id AS source, source_revision AS rev, source_revision_id AS rid, source_release_id AS rel, source_checkpoint_id AS cp
       FROM lineage l JOIN worlds w ON w.id = l.child_world_id WHERE l.source_world_id = $1 AND w.deleted_at IS NULL ORDER BY l.created_at`,
      [id],
    );
    const children: LineageNodeExtDto[] = [];
    for (const k of kids.rows) {
      if (count >= MAX_NODES) break;
      children.push(await build(k.child, k, visible, visible || viaRelease));
    }
    const fromDto = from
      ? {
          revision: from.rev,
          // The exact source revision id / checkpoint are only shown when the PARENT world is visible.
          revisionId: parentVisible ? from.rid : null,
          releaseId: parentShown ? from.rel : null,
          checkpointId: parentVisible ? from.cp : null,
        }
      : null;
    if (!visible && !viaRelease) {
      return { worldId: null, title: "Private world", redacted: true, kind: from ? from.kind : "origin", from: fromDto, releases: [], creatorName: null, current: id === worldId, createdAt: null, children };
    }
    return {
      worldId: visible ? id : null,
      title: visible ? (w.rows[0]?.title ?? "World") : (pubRel.rows[0]?.title ?? "Published game"),
      redacted: false,
      kind: from ? from.kind : "origin",
      from: fromDto,
      releases: pubRel.rows.map((r) => ({ releaseId: r.id, revision: r.revision, title: r.title, remixAllowed: r.remix !== "none" })),
      creatorName: w.rows[0]?.owner ?? null,
      current: id === worldId,
      createdAt: w.rows[0]?.createdAt ? w.rows[0].createdAt.toISOString() : null,
      children,
    };
  };
  const tree = await build(root, null, false, false);
  return { root: tree, nodes: count };
}
