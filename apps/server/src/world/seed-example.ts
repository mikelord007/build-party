/**
 * Seeded example world ("Dragon Keep") for `pnpm run setup` and tests.
 *
 * Built through the REAL product paths over HTTP against a running world server, exactly like a
 * player and their personal agent would:
 *   1. a guest owner creates an island world (`POST /api/worlds`, starter island = revision 1);
 *   2. agent jobs are submitted (`POST /api/worlds/:id/jobs`) and planned by the FIXTURE planner
 *      (deterministic rules, not a model), executed by the real worker tools, checked by the real
 *      checks (entranceUsable, reachability) and committed by the orchestrator through the commit
 *      service: castle on the hilltop, treasure hunt (chests + rules), a dragon circling the castle,
 *      the dragon made friendly and rideable, then a forest around the castle (with a final
 *      entrance check). The lake is part of the generated island terrain;
 *   3. a named save (`POST /api/worlds/:id/saves`) and a public release (`POST /api/worlds/:id/releases`)
 *      so the Home gallery is not empty on first run;
 *   4. a one-time owner recovery link (`POST /api/me/recovery-links`).
 *
 * Nothing is written to world tables directly. The only direct row is an `audit_log` entry
 * (`example.seeded`) recording provenance and the ids, which is how a later run recognises the seed.
 *
 * Provenance is labelled honestly everywhere it is shown: world description, save label and release
 * description say it is a seeded example built with the fixture planner, not by an AI model. They do
 * not name a storage mode (the seed runs against whatever storage is configured: local disk or Archil);
 * the audit entry records the real one.
 * The seeder refuses to run unless the server is configured with AI_PROVIDER=fixture and
 * ASSET_PROVIDER=procedural, and verifies every job reports `planner.source === "fixture"`.
 *
 * Idempotent: a live world with an `example.seeded` audit entry for this seed, or a live world whose
 * description carries {@link SEED_MARKER} and that has at least one release, counts as seeded and
 * nothing is created. A marker world WITHOUT a release is an interrupted earlier run (its owner never
 * received a recovery link); it is left untouched and a fresh seed is built.
 */
import { createId } from "@buildparty/protocol";
import type { ServerConfig } from "../config/config.js";
import type { Db } from "../db/db.js";
import { WorldView } from "../orchestrator/world-view.js";
import type { WorldServices } from "../services.js";

export const EXAMPLE_SEED_ID = "dragon-keep";
export const EXAMPLE_SEED_VERSION = 1;
export const EXAMPLE_TITLE = "Dragon Keep";
/** Stable phrase at the start of the world description (provenance label + fallback detection). */
export const SEED_MARKER = "Seeded example world";
export const EXAMPLE_DESCRIPTION =
  `${SEED_MARKER} (created by pnpm run setup): a hilltop castle with a working drawbridge, a dragon circling it that you can ride, ` +
  "a treasure hunt round, a forest and a lake. Built with the fixture planner (deterministic rules, not an AI model) " +
  "and the curated procgen prefabs, through the normal agent job and commit path.";
export const EXAMPLE_RELEASE_DESCRIPTION =
  "Example world seeded on first run. Cross the drawbridge into the hilltop castle, ride the dragon circling it, and race your friends " +
  "to the hidden treasure chests (first to three wins). Built with the fixture planner (deterministic rules, not AI) and curated prefabs.";
/**
 * Wording of earlier seeds that claimed "local mode" whatever the storage was. An existing seed with
 * exactly this text is corrected to the current wording (see {@link correctSeedWording}).
 */
const LEGACY_LOCAL_MODE = " in local mode";

export const EXAMPLE_SAVE_LABEL = "Dragon Keep (seeded example)";
export const EXAMPLE_OWNER_NAME = "Build Party Example";
/** Island seed: deterministic layout (hilltop, village, lake) also used by the castle-approach tests. */
export const EXAMPLE_TERRAIN_SEED = 7;

/** The agent prompts, in order. Each is planned by the fixture planner (see fixture-planner.ts). */
export const EXAMPLE_STEPS = [
  { key: "castle", prompt: "build a castle on that hill" },
  { key: "treasure", prompt: "hide five chests around the island, 100 coins each, first to three wins" },
  { key: "dragon", prompt: "have a dragon circle the castle" },
  { key: "mount", prompt: "make the dragon friendly so I can ride it" },
  { key: "forest", prompt: "plant a pine forest around the castle" },
] as const;

export type ExampleStepKey = (typeof EXAMPLE_STEPS)[number]["key"];

export interface SeedCheck {
  step: ExampleStepKey;
  stepId: string;
  test: string;
  pass: boolean;
}

export interface SeedExampleOptions {
  /** Server origin, e.g. `http://127.0.0.1:4000` (without `/api`). */
  baseUrl: string;
  /** Browser origin the server accepts (config.appOrigin). */
  origin: string;
  config: ServerConfig;
  db: Db;
  services: WorldServices;
  log?: (line: string) => void;
  /** Per-job timeout (default 5 minutes). */
  jobTimeoutMs?: number;
}

export interface SeedExampleResult {
  status: "seeded" | "alreadySeeded";
  worldId: string;
  saveId: string | null;
  releaseId: string | null;
  ownerUserId: string | null;
  /** Fresh seed only: one-time owner recovery link. */
  recoveryLink: { url: string; expiresAt: string } | null;
  /** Fresh seed only: the owner's session (in-process callers such as tests; never print it). */
  owner: { userId: string; token: string | null; cookie: string } | null;
  jobs: Array<{ step: ExampleStepKey; jobId: string; status: string; planner: string; notes: string[] }>;
  checks: SeedCheck[];
  /** Interrupted earlier seeds that were left untouched. */
  abandoned: string[];
}

export class SeedExampleError extends Error {}

interface Existing {
  worldId: string;
  saveId: string | null;
  releaseId: string | null;
  ownerUserId: string | null;
}

/** A complete earlier seed, if any (DB is authoritative; marker files are advisory only). */
export async function findSeededExample(db: Db): Promise<{ existing: Existing | null; abandoned: string[] }> {
  const a = await db.query<{ worldId: string; details: Record<string, unknown>; ownerId: string }>(
    `SELECT a.world_id AS "worldId", a.details, w.owner_id AS "ownerId" FROM audit_log a JOIN worlds w ON w.id = a.world_id
     WHERE a.action = 'example.seeded' AND a.details->>'seed' = $1 AND w.deleted_at IS NULL ORDER BY a.at DESC LIMIT 1`,
    [EXAMPLE_SEED_ID],
  );
  const row = a.rows[0];
  if (row) {
    const d = row.details;
    return { existing: { worldId: row.worldId, saveId: typeof d.saveId === "string" ? d.saveId : null, releaseId: typeof d.releaseId === "string" ? d.releaseId : null, ownerUserId: row.ownerId }, abandoned: [] };
  }
  // Fallback (audit trail pruned): a live world labelled as the seed that got as far as a release.
  const w = await db.query<{ id: string; ownerId: string; releaseId: string | null; saveId: string | null }>(
    `SELECT w.id, w.owner_id AS "ownerId",
            (SELECT r.id FROM releases r WHERE r.world_id = w.id ORDER BY r.published_at LIMIT 1) AS "releaseId",
            (SELECT c.id FROM checkpoints c WHERE c.world_id = w.id AND c.kind = 'named_save' ORDER BY c.created_at LIMIT 1) AS "saveId"
     FROM worlds w WHERE w.deleted_at IS NULL AND w.title = $1 AND w.description LIKE $2 ORDER BY w.created_at`,
    [EXAMPLE_TITLE, `${SEED_MARKER}%`],
  );
  const done = w.rows.find((x) => x.releaseId !== null);
  if (done) return { existing: { worldId: done.id, saveId: done.saveId, releaseId: done.releaseId, ownerUserId: done.ownerId }, abandoned: [] };
  return { existing: null, abandoned: w.rows.map((x) => x.id) };
}

interface Session {
  userId: string;
  token: string | null;
  cookie: string;
}

function client(baseUrl: string, origin: string) {
  let session: Session | null = null;
  const call = async <T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const headers: Record<string, string> = { Origin: origin };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (session?.token) headers.Authorization = `Bearer ${session.token}`;
    if (session?.cookie) headers.Cookie = session.cookie;
    const res = await fetch(`${baseUrl}/api${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (method === "POST" && path === "/session/guest" && res.ok) {
      const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
      const b = parsed as { identity?: { userId?: string }; token?: string };
      session = { userId: b.identity?.userId ?? "", token: typeof b.token === "string" ? b.token : null, cookie };
    }
    return { status: res.status, body: parsed as T };
  };
  return { call, session: () => session };
}

function must<T>(r: { status: number; body: T }, ok: number[], what: string): T {
  if (!ok.includes(r.status)) {
    const b = r.body as { error?: { code?: string; message?: string } } | null;
    throw new SeedExampleError(`${what} failed (${r.status}${b?.error?.code ? ` ${b.error.code}` : ""}${b?.error?.message ? `: ${b.error.message}` : ""})`);
  }
  return r.body;
}

function selection(revision: number, o: { hit?: readonly number[] | null; player?: readonly number[] | null } = {}) {
  const hit = o.hit ? [o.hit[0]!, o.hit[1]!, o.hit[2]!] : null;
  return {
    revision,
    capturedAt: Date.now(),
    camera: { position: hit ? [hit[0]!, hit[1]! + 30, hit[2]! - 40] : [0, 80, -160], rotation: [0, 1, 0, 0], fovDeg: 60 },
    ray: null,
    hit: hit ? { point: hit, normal: [0, 1, 0], kind: "terrain", entityId: null } : null,
    selected: [],
    markedGround: null,
    paintedRegion: null,
    groupSelection: null,
    player: o.player ? { position: [o.player[0]!, o.player[1]!, o.player[2]!], facingYawDeg: 0 } : null,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Earlier seeds said "Built in local mode" even on Archil storage. Replace that exact legacy text in
 * the seeded world's description and its releases' descriptions (exact-match only: an owner-edited
 * description is left alone). Returns the number of rows changed.
 */
export async function correctSeedWording(db: Db, worldId: string): Promise<number> {
  const legacy = (t: string) => t.replace("Built with", `Built${LEGACY_LOCAL_MODE} with`);
  const w = await db.query(`UPDATE worlds SET description = $3 WHERE id = $1 AND description = $2`, [worldId, legacy(EXAMPLE_DESCRIPTION), EXAMPLE_DESCRIPTION]);
  const r = await db.query(`UPDATE releases SET description = $3 WHERE world_id = $1 AND description = $2`, [worldId, legacy(EXAMPLE_RELEASE_DESCRIPTION), EXAMPLE_RELEASE_DESCRIPTION]);
  return (w.rowCount ?? 0) + (r.rowCount ?? 0);
}

/** Seed "Dragon Keep" once (see the module comment). */
export async function seedExampleWorld(o: SeedExampleOptions): Promise<SeedExampleResult> {
  const log = o.log ?? (() => undefined);
  const found = await findSeededExample(o.db);
  if (found.existing) {
    const e = found.existing;
    await correctSeedWording(o.db, e.worldId).catch(() => undefined);
    return { status: "alreadySeeded", worldId: e.worldId, saveId: e.saveId, releaseId: e.releaseId, ownerUserId: e.ownerUserId, recoveryLink: null, owner: null, jobs: [], checks: [], abandoned: [] };
  }
  if (found.abandoned.length) log(`Found ${found.abandoned.length} interrupted example seed(s) without a release (${found.abandoned.join(", ")}); leaving them untouched.`);
  // Honesty: the example is labelled as built with the fixture planner, so it must be.
  if (o.config.ai.provider !== "fixture") throw new SeedExampleError(`the example world is built with the fixture planner; start the seeding server with AI_PROVIDER=fixture (got ${o.config.ai.provider})`);
  if (o.config.assets.provider !== "procedural") throw new SeedExampleError(`the example world uses curated procedural prefabs; start the seeding server with ASSET_PROVIDER=procedural (got ${o.config.assets.provider})`);

  const api = client(o.baseUrl, o.origin);
  must(await api.call("POST", "/session/guest", { displayName: EXAMPLE_OWNER_NAME }), [200, 201], "guest session");
  const me = api.session();
  if (!me?.userId || (!me.token && !me.cookie)) throw new SeedExampleError("guest session returned no credentials");

  const created = must(await api.call<{ worldId: string; revision: number }>("POST", "/worlds", { title: EXAMPLE_TITLE, description: EXAMPLE_DESCRIPTION, terrain: { kind: "island", seed: EXAMPLE_TERRAIN_SEED } }), [201], "creating the example world");
  const worldId = created.worldId;
  log(`Created world ${worldId} (starter island, terrain seed ${EXAMPLE_TERRAIN_SEED}).`);

  // Landmarks of the committed starter island (read-only view of the head state).
  const host = await o.services.registry.acquire(worldId, "main");
  let lm: WorldView["terrain"]["landmarks"];
  try {
    lm = new WorldView(host.service.state, null).terrain.landmarks;
  } finally {
    await o.services.registry.release(host);
  }
  if (!lm.hilltop) throw new SeedExampleError("the generated island has no hilltop for the castle");
  if (!lm.lakeCentre) throw new SeedExampleError("the generated island has no lake");
  const village = lm.villageSite ?? lm.spawn;

  const headRevision = async (): Promise<number> => {
    const w = must(await api.call<{ branches: Array<{ branchId: string; headRevision: number }> }>("GET", `/worlds/${worldId}`), [200], "reading the world");
    return w.branches.find((b) => b.branchId === "main")?.headRevision ?? created.revision;
  };

  const jobs: SeedExampleResult["jobs"] = [];
  const checks: SeedCheck[] = [];
  const timeout = o.jobTimeoutMs ?? 300_000;
  for (const step of EXAMPLE_STEPS) {
    const revision = await headRevision();
    const sel = step.key === "castle" ? selection(revision, { hit: lm.hilltop, player: village }) : selection(revision);
    const jobId = createId("job");
    log(`Agent job (fixture planner): "${step.prompt}"`);
    must(await api.call("POST", `/worlds/${worldId}/jobs`, { jobId, worldId, branchId: "main", baseRevision: revision, prompt: step.prompt, selection: sel }), [200, 201, 202], `submitting the ${step.key} job (are agents enabled on this server?)`);
    const t0 = Date.now();
    let job: any = null;
    for (;;) {
      job = must(await api.call<{ job: any }>("GET", `/worlds/${worldId}/jobs/${jobId}`), [200], `reading the ${step.key} job`).job;
      if (job?.status === "applied") break;
      if (job && ["failed", "cancelled", "conflict", "preview"].includes(job.status)) {
        throw new SeedExampleError(`the ${step.key} job ended ${job.status}: ${JSON.stringify(job.error ?? null).slice(0, 400)}`);
      }
      if (Date.now() - t0 > timeout) throw new SeedExampleError(`timed out waiting for the ${step.key} job (last status ${job?.status})`);
      await sleep(200);
    }
    const planner = String(job.planner?.source ?? "unknown");
    if (planner !== "fixture") throw new SeedExampleError(`the ${step.key} job was planned by "${planner}", not the fixture planner`);
    const notes = Array.isArray(job.result?.notes) ? (job.result.notes as unknown[]).map(String) : [];
    jobs.push({ step: step.key, jobId, status: job.status, planner, notes });
    const ev = must(await api.call<{ events: Array<{ kind: string; payload: any }> }>("GET", `/worlds/${worldId}/jobs/${jobId}/events`), [200], `reading the ${step.key} job events`);
    for (const e of ev.events) {
      if (e.kind === "step" && e.payload?.check) checks.push({ step: step.key, stepId: String(e.payload.stepId), test: String(e.payload.check.test), pass: e.payload.check.pass === true });
    }
  }
  // The last result per check step counts (a repaired step may report a failing attempt first).
  const last = new Map<string, SeedCheck>();
  for (const c of checks) last.set(`${c.step}/${c.stepId}`, c);
  const failed = [...last.values()].filter((c) => !c.pass);
  if (failed.length) throw new SeedExampleError(`checks failed: ${failed.map((c) => `${c.step}/${c.test}`).join(", ")}`);

  const save = must(await api.call<{ save: { saveId: string } }>("POST", `/worlds/${worldId}/saves`, { label: EXAMPLE_SAVE_LABEL }), [201], "creating the named save").save;
  log(`Named save "${EXAMPLE_SAVE_LABEL}" (${save.saveId}).`);
  const release = must(
    await api.call<{ release: { releaseId: string } }>("POST", `/worlds/${worldId}/releases`, { title: EXAMPLE_TITLE, description: EXAMPLE_RELEASE_DESCRIPTION, visibility: "public", remixAllowed: true }),
    [201],
    "publishing the example release",
  ).release;
  log(`Published public release ${release.releaseId}.`);

  // Provenance + idempotency record (ids only, never secrets).
  const details = {
    seed: EXAMPLE_SEED_ID,
    version: EXAMPLE_SEED_VERSION,
    provenance: `seeded example, ${o.config.storage.provider} storage, fixture planner (deterministic rules, not an AI model), curated procgen prefabs`,
    planner: "fixture",
    storage: o.config.storage.provider,
    saveId: save.saveId,
    releaseId: release.releaseId,
    jobs: jobs.map((j) => ({ step: j.step, jobId: j.jobId })),
  };
  await o.db.query(`INSERT INTO audit_log (actor_user_id, action, world_id, target_type, target_id, details) VALUES ($1, 'example.seeded', $2, 'world', $2, $3)`, [me.userId, worldId, JSON.stringify(details)]);

  const rl = await api.call<{ url: string; expiresAt: string }>("POST", "/me/recovery-links", {});
  const recoveryLink = rl.status === 201 || rl.status === 200 ? { url: rl.body.url, expiresAt: rl.body.expiresAt } : null;
  return { status: "seeded", worldId, saveId: save.saveId, releaseId: release.releaseId, ownerUserId: me.userId, recoveryLink, owner: { ...me }, jobs, checks, abandoned: found.abandoned };
}
