/**
 * Release scrubbing: build the PUBLIC copy of a revision.
 *
 * - Every JSON document reachable from the revision (entity chunks, environment, rules, world meta,
 *   terrain descriptor, recipes, behaviours, other JSON assets) is deep-rewritten: any string or
 *   object key equal to a private id (user ids, job ids, operation / group ids, invite ids — from
 *   the database AND structurally from `userId` / `jobId` / `operationId` / ... fields) becomes a
 *   keyed per-release pseudonym. Changed documents are re-encoded (canonical JSON) and stored as
 *   new content-addressed blobs; references to them (entity -> recipe / behaviour) follow.
 * - The manifest drops operation ids, the parent link and the operations checksum; contributor
 *   user ids become pseudonyms (display names stay: public attribution).
 * - Binary blobs (models, heights, textures, collision) are referenced unchanged.
 * - Finally EVERY exported byte is scanned for every private needle (ids and private texts such as
 *   chat, notes, agent memory and prompts); any hit refuses the publication.
 */
import { createHmac } from "node:crypto";
import { type BlobKind, type WorldDisk } from "@buildparty/archil";
import { canonicalJson, type AssetNode, type RevisionManifest } from "@buildparty/protocol";

const ID_KEYS = new Set(["userId", "jobId", "operationId", "groupId", "creatorId", "ownerId", "actorId", "authorId", "sessionId", "inviteId", "createdBy"]);
const JSON_ASSET_KINDS = new Set(["recipe", "behaviour", "snapshot", "prefab", "other"]);

export function pseudonym(key: Buffer, releaseId: string, id: string): string {
  return `anon-${createHmac("sha256", key).update(`${releaseId}:${id}`).digest("hex").slice(0, 16)}`;
}

/** Collect id-like values under well-known private keys (structural, in addition to the DB set). */
export function collectStructuralIds(v: unknown, out: Set<string>, depth = 0): void {
  if (depth > 64 || v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v) collectStructuralIds(x, out, depth + 1);
    return;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (ID_KEYS.has(k) && typeof x === "string" && x.length >= 3) out.add(x);
    if (k === "flightGrants" && x && typeof x === "object") for (const u of Object.keys(x)) out.add(u);
    collectStructuralIds(x, out, depth + 1);
  }
}

interface Replacer {
  map: Map<string, string>;
  /** Long ids embedded inside other strings (e.g. an id derived from a job id). */
  inner: RegExp | null;
}

function replaceString(s: string, R: Replacer): string {
  const exact = R.map.get(s);
  if (exact !== undefined) return exact;
  if (!R.inner) return s;
  R.inner.lastIndex = 0;
  return R.inner.test(s) ? s.replace(R.inner, (m) => R.map.get(m) ?? m) : s;
}

function deepReplace(v: unknown, R: Replacer, depth = 0): { value: unknown; changed: boolean } {
  if (depth > 128) return { value: v, changed: false };
  if (typeof v === "string") {
    const r = replaceString(v, R);
    return r !== v ? { value: r, changed: true } : { value: v, changed: false };
  }
  if (v === null || typeof v !== "object") return { value: v, changed: false };
  let changed = false;
  if (Array.isArray(v)) {
    const out = v.map((x) => {
      const r = deepReplace(x, R, depth + 1);
      changed ||= r.changed;
      return r.value;
    });
    return { value: out, changed };
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const nk = replaceString(k, R);
    if (nk !== k) changed = true;
    const r = deepReplace(x, R, depth + 1);
    changed ||= r.changed;
    out[nk] = r.value;
  }
  return { value: out, changed };
}

export interface ScrubResult {
  manifest: RevisionManifest;
  rewritten: number;
  pseudonyms: number;
  /** Every id treated as private (DB + structural). */
  privateIds: Set<string>;
}

/**
 * Produce the scrubbed manifest (blobs it needs are written to `disk`). `dbIds` are the private ids
 * known from the database (members, authors, jobs, operations, invites of the world).
 */
export async function scrubRevision(disk: WorldDisk, m: RevisionManifest, o: { releaseId: string; key: Buffer; dbIds: Iterable<string> }): Promise<ScrubResult> {
  const privateIds = new Set<string>();
  for (const id of o.dbIds) if (id && id.length >= 3) privateIds.add(id);
  for (const c of m.authorship) privateIds.add(c.userId);
  for (const id of m.operationIds) privateIds.add(id);

  // Load every JSON doc once (structural id discovery needs them all before rewriting).
  const docs = new Map<string, { kind: BlobKind; json: unknown }>();
  const load = async (hash: string, kinds?: BlobKind[]) => {
    if (docs.has(hash)) return;
    const hit = await disk.statBlob(hash, kinds);
    if (!hit) throw new Error(`release source blob missing: ${hash.slice(0, 19)}`);
    const bytes = await disk.getBlob(hash, hit.kind);
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      return; // not JSON (binary asset): referenced unchanged
    }
    docs.set(hash, { kind: hit.kind, json });
  };
  const snapshotHashes = [...m.snapshots.entities.map((c) => c.hash), m.snapshots.environment, m.snapshots.rules, m.terrain.descriptor, ...(m.snapshots.meta ? [m.snapshots.meta] : [])];
  await Promise.all(snapshotHashes.map((x) => load(x, ["object"])));
  const leafAssets = m.assets.filter((a) => JSON_ASSET_KINDS.has(a.kind) && !snapshotHashes.includes(a.hash) && (a.mime.includes("json") || a.kind === "recipe" || a.kind === "behaviour"));
  await Promise.all(leafAssets.map((a) => load(a.hash)));
  for (const d of docs.values()) collectStructuralIds(d.json, privateIds);

  const map = new Map<string, string>();
  for (const id of privateIds) map.set(id, pseudonym(o.key, o.releaseId, id));

  const longIds = [...privateIds].filter((id) => id.length >= 12).sort((a, b) => b.length - a.length);
  const R: Replacer = { map, inner: longIds.length ? new RegExp(longIds.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : null };
  const remap = new Map<string, { hash: string; bytes: number }>();
  let rewritten = 0;
  const rewrite = async (hash: string) => {
    const d = docs.get(hash);
    if (!d) return;
    const r = deepReplace(d.json, R);
    if (!r.changed) return;
    const put = await disk.putBlob(d.kind, canonicalJson(r.value));
    remap.set(hash, { hash: put.hash, bytes: put.size });
    rewritten += 1;
  };
  // Leaves first; their new hashes then become part of the replacement map for the snapshots.
  for (const a of leafAssets) await rewrite(a.hash);
  for (const [oldH, n] of remap) map.set(oldH, n.hash);
  for (const x of snapshotHashes) await rewrite(x);

  const H = (x: string) => remap.get(x)?.hash ?? x;
  const assets: AssetNode[] = m.assets.map((a) => ({ ...a, hash: H(a.hash), bytes: remap.get(a.hash)?.bytes ?? a.bytes, dependsOn: a.dependsOn.map(H) }));
  const manifest: RevisionManifest = {
    ...m,
    parentRevisionId: null,
    operationIds: [],
    snapshots: {
      entities: m.snapshots.entities.map((c) => ({ hash: H(c.hash), count: c.count })),
      environment: H(m.snapshots.environment),
      rules: H(m.snapshots.rules),
      ...(m.snapshots.meta ? { meta: H(m.snapshots.meta) } : {}),
    },
    terrain: { descriptor: H(m.terrain.descriptor), heights: m.terrain.heights },
    assets,
    authorship: m.authorship.map((c) => ({ ...c, userId: map.get(c.userId) ?? pseudonym(o.key, o.releaseId, c.userId) })),
    checksums: {},
  };
  return { manifest, rewritten, pseudonyms: map.size, privateIds };
}

/** Byte-level scan: which needles appear in which exported files. */
export function scanForNeedles(files: { key: string; bytes: Uint8Array }[], needles: Iterable<string>): { key: string; needle: string }[] {
  const hits: { key: string; needle: string }[] = [];
  const list = [...new Set(needles)].filter((n) => n.length >= 4);
  for (const f of files) {
    const b = Buffer.from(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength);
    for (const n of list) if (b.indexOf(n, 0, "utf8") >= 0) hits.push({ key: f.key, needle: n });
  }
  return hits;
}
